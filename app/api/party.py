"""KARA Play party mode: a shared song queue that phones on the same Wi-Fi can
feed through /remote (no app install — a web page).

The host (the Mac running the app) owns playback; guests add songs, remove
their own, and see who is next. State lives here (server-side, persisted to
DATA_DIR/party.json) so every device sees the same list; the host UI mirrors it
into its own queue while party mode is on.

Mounted under /api/kara/party. Host-only actions are decided from the client
address (loopback / this machine's own IPs), same rule as the settings API.
"""

from __future__ import annotations

import asyncio
import json
import logging
import socket
import threading
import time
import uuid

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from app.core.config import DATA_DIR
from app.core.netinfo import best_lan_ip, lan_candidates
from app.core.settings import get_allow_network, set_allow_network

router = APIRouter(tags=["kara-party"])
logger = logging.getLogger("stemdeck.kara.party")

_path = DATA_DIR / "party.json"
_lock = threading.Lock()
_state: dict = {"on": False, "version": 0, "now": None, "queue": [], "host_name": "เจ้าบ้าน", "started_at": None, "skip_seq": 0, "skip_by": None}


def _load() -> None:
    global _state
    try:
        saved = json.loads(_path.read_text(encoding="utf-8"))
        if isinstance(saved, dict):
            _state.update(saved)
    except Exception:
        pass


def _save() -> None:
    try:
        _path.parent.mkdir(parents=True, exist_ok=True)
        _path.write_text(json.dumps(_state, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


def _bump() -> None:
    _state["version"] = int(_state.get("version") or 0) + 1
    _save()


_load()


# ------------------------------------------------------------- helpers
def _local_ips() -> set[str]:
    ips = {"127.0.0.1", "::1"}
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None):
            ips.add(info[4][0])
    except Exception:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ips.add(s.getsockname()[0])
        s.close()
    except Exception:
        pass
    return ips


def _is_host(request: Request) -> bool:
    host = request.client.host if request.client else ""
    return host in _local_ips()


def _lan_ip(port: int | None = None) -> str | None:
    """Best guess at the address a guest's phone should open.

    This used to return the first match out of a frozenset -- an arbitrary
    choice that silently changed between runs, and on a machine with a wired
    dock *and* Wi-Fi it regularly handed out the address on the network the
    phone was not on. netinfo ranks them (Wi-Fi first) and _public() also sends
    the full list so the host can switch."""
    return best_lan_ip(port or 80)


def _public(request: Request | None = None) -> dict:
    port = None
    if request is not None:
        try:
            port = request.url.port or (443 if request.url.scheme == "https" else 80)
        except Exception:
            port = None
    cands = lan_candidates(port) if port else []
    ip = cands[0]["ip"] if cands else None
    return {
        "on": bool(_state["on"]),
        "version": _state["version"],
        "now": _state["now"],
        "queue": _state["queue"],
        "host_name": _state.get("host_name") or "เจ้าบ้าน",
        "lan_url": f"http://{ip}:{port}/remote/" if (ip and port) else None,
        # Every address a guest could try, best guess first -- the host can flip
        # to another when the phone is on a different network than the top pick.
        "lan_urls": [{**c, "url": f"{c['url']}/remote/"} for c in cands],
        "network_allowed": get_allow_network(),
        "guests": sorted({q.get("by") for q in _state["queue"] if q.get("by")}),
        # A counter, not a command: /skip raises it and the host's player reacts.
        # The host seeds from whatever it reads here, so a guest who tapped while
        # the host was elsewhere does not get a skip the moment it comes back.
        "skip_seq": int(_state.get("skip_seq") or 0),
        "skip_by": _state.get("skip_by"),
    }


# ------------------------------------------------------------- routes
@router.get("/state")
async def state(request: Request, since: int = -1) -> dict:
    # cheap long-poll: wait up to 15 s for a change when the client is up to date
    if since >= 0 and since == _state["version"]:
        for _ in range(30):
            await asyncio.sleep(0.5)
            if _state["version"] != since:
                break
    return _public(request)


class OnBody(BaseModel):
    on: bool
    host_name: str | None = None


@router.post("/on")
async def set_on(body: OnBody, request: Request) -> dict:
    if not _is_host(request):
        raise HTTPException(status_code=403, detail="host only")
    with _lock:
        _state["on"] = body.on
        if body.host_name:
            _state["host_name"] = body.host_name.strip()[:40]
        if body.on:
            _state["started_at"] = time.time()
            if not get_allow_network():
                set_allow_network(True)  # phones must be able to reach this server
        _bump()
    return _public(request)


class AddBody(BaseModel):
    video_id: str
    title: str = ""
    thumbnail: str | None = None
    duration: float | None = None
    channel: str | None = None
    by: str = ""


@router.post("/add")
async def add(body: AddBody, request: Request) -> dict:
    if not _state["on"] and not _is_host(request):
        raise HTTPException(status_code=409, detail="ปาร์ตี้ยังไม่เปิด")
    by = (body.by or ("เจ้าบ้าน" if _is_host(request) else "เพื่อน")).strip()[:40]
    with _lock:
        if any(q["video_id"] == body.video_id for q in _state["queue"]):
            return {**_public(request), "message": "เพลงนี้อยู่ในคิวแล้ว"}
        _state["queue"].append(
            {
                "id": uuid.uuid4().hex[:8],
                "video_id": body.video_id,
                "title": body.title[:200],
                "thumbnail": body.thumbnail,
                "duration": body.duration,
                "channel": (body.channel or "")[:80],
                "by": by,
                "added_at": time.time(),
            }
        )
        _bump()
    # pre-process so it's ready by its turn (same as the host's queue does)
    try:
        from app.api.karaoke import PrepareBody, prepare

        await prepare(PrepareBody(video_id=body.video_id, title=body.title, thumbnail=body.thumbnail, duration=body.duration))
    except HTTPException as e:
        logger.info("party add: prepare refused: %s", e.detail)
        with _lock:
            _state["queue"] = [q for q in _state["queue"] if q["video_id"] != body.video_id]
            _bump()
        detail = e.detail.get("message") if isinstance(e.detail, dict) else str(e.detail)
        raise HTTPException(status_code=e.status_code, detail=detail)
    except Exception:
        logger.warning("party add: prepare failed", exc_info=True)
    return _public(request)


class IdBody(BaseModel):
    id: str
    by: str = ""
    dir: int = 0
    # Drop position for a dragged song. `dir` still moves it one step (the ↑ ↓
    # buttons); `to` places it anywhere, which a drag needs and repeated swaps
    # would only fake -- badly, since every intermediate order would be
    # published to the guests' phones on the way.
    to: int | None = None


@router.post("/remove")
async def remove(body: IdBody, request: Request) -> dict:
    with _lock:
        item = next((q for q in _state["queue"] if q["id"] == body.id), None)
        if item is None:
            return _public(request)
        if not _is_host(request) and item.get("by") != body.by.strip()[:40]:
            raise HTTPException(status_code=403, detail="ลบได้เฉพาะเพลงที่คุณเพิ่มเอง")
        _state["queue"] = [q for q in _state["queue"] if q["id"] != body.id]
        _bump()
    return _public(request)


@router.post("/move")
async def move(body: IdBody, request: Request) -> dict:
    if not _is_host(request):
        raise HTTPException(status_code=403, detail="host only")
    with _lock:
        q = _state["queue"]
        i = next((k for k, x in enumerate(q) if x["id"] == body.id), -1)
        if i < 0:
            return _public(request)
        if body.to is not None:
            j = max(0, min(int(body.to), len(q) - 1))
            if j != i:
                q.insert(j, q.pop(i))
                _bump()
        else:
            j = i + (body.dir or 0)
            if 0 <= j < len(q):
                q[i], q[j] = q[j], q[i]
                _bump()
    return _public(request)


@router.post("/clear")
async def clear(request: Request) -> dict:
    if not _is_host(request):
        raise HTTPException(status_code=403, detail="host only")
    with _lock:
        _state["queue"] = []
        _bump()
    return _public(request)


class NowBody(BaseModel):
    video_id: str | None = None
    title: str | None = None


@router.post("/now")
async def set_now(body: NowBody, request: Request) -> dict:
    """Host reports what is playing; that song leaves the waiting list."""
    if not _is_host(request):
        raise HTTPException(status_code=403, detail="host only")
    with _lock:
        if body.video_id:
            item = next((q for q in _state["queue"] if q["video_id"] == body.video_id), None)
            _state["now"] = {"video_id": body.video_id, "title": body.title or (item or {}).get("title") or "", "by": (item or {}).get("by"), "since": time.time()}
            _state["queue"] = [q for q in _state["queue"] if q["video_id"] != body.video_id]
        else:
            _state["now"] = None
        _bump()
    return _public(request)


# ---- playback position for guests' lyrics (not versioned: changes every second)
_pos: dict = {"t": 0.0, "playing": False, "at": 0.0, "video_id": None}


class PosBody(BaseModel):
    t: float
    playing: bool = False
    video_id: str | None = None


@router.post("/pos")
async def set_pos(body: PosBody, request: Request) -> dict:
    if not _is_host(request):
        raise HTTPException(status_code=403, detail="host only")
    _pos.update({"t": float(body.t), "playing": bool(body.playing), "at": time.time(), "video_id": body.video_id})
    return {"ok": True}


@router.get("/pos")
async def get_pos() -> dict:
    """Guests poll this ~1/s and extrapolate between polls."""
    age = time.time() - _pos["at"] if _pos["at"] else 999
    t = _pos["t"] + (age if _pos["playing"] and age < 10 else 0)
    return {"t": round(t, 2), "playing": bool(_pos["playing"]) and age < 10, "video_id": _pos["video_id"], "now": _state["now"]}


class SkipBody(BaseModel):
    by: str = ""


@router.post("/skip")
async def skip(body: SkipBody, request: Request) -> dict:
    """A guest asks for the next song.

    The only playback-adjacent thing a phone may do, and it still does not drive
    the player: it raises a counter that the host is already long-polling for,
    and the host's own player is what moves. Any guest may ask -- the party is
    one room, everyone can see the screen, and the alternative is walking to the
    Mac mid-song. Refused when there is nothing to move on to, so the phone can
    say so instead of reporting a skip that never happens.
    """
    with _lock:
        if not _state["on"]:
            raise HTTPException(status_code=409, detail="ปาร์ตี้ยังไม่เปิด")
        if not _state["queue"]:
            raise HTTPException(status_code=409, detail="ไม่มีเพลงถัดไปในคิว")
        who = (body.by or "").strip()[:40] or None
        _state["skip_seq"] = int(_state.get("skip_seq") or 0) + 1
        _state["skip_by"] = who
        _bump()
    logger.info("skip to next requested by %s", who or "?")
    return _public(request)


@router.post("/shift")
async def shift(request: Request) -> dict:
    """Host takes the next song off the list."""
    if not _is_host(request):
        raise HTTPException(status_code=403, detail="host only")
    with _lock:
        nxt = _state["queue"].pop(0) if _state["queue"] else None
        if nxt:
            _bump()
    return {"next": nxt, **_public(request)}
