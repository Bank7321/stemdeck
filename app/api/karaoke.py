"""KARA: karaoke-mode API on top of the StemDeck pipeline.

Endpoints (mounted under /api/kara):
  GET  /search?q=...        YouTube search via yt-dlp (no API key / quota)
  GET  /home                Curated starter rows for the landing page
  POST /prepare {video_id}  Start (or reuse) a karaoke job for a video
  GET  /library             Done karaoke jobs, newest first
  GET  /lookup/{video_id}   Job state for a video, if any

How karaoke output is produced without touching the separation code: a job
submitted with selected_stems=["vocals"] makes the existing pipeline build
stems/original.wav as the sum of every *unselected* stem -- which is exactly
the instrumental (no-vocals) track. vocals.wav is the isolated voice. The
frontend mixes the two with independent gains so the user can dial the
singer from 0 % to 100 %.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from yt_dlp import YoutubeDL

from app.core.config import JOBS_DIR, MAX_PENDING_URL_JOBS, ydl_js_runtimes
from app.core.models import Job
from app.core.registry import all_jobs as registry_all_jobs
from app.core.registry import persist as registry_persist
from app.core.registry import register_if_capacity as registry_register_if_capacity
from app.core.settings import get_max_duration_sec
from app.pipeline import jobqueue

router = APIRouter(tags=["kara"])
logger = logging.getLogger("stemdeck.kara")

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_SEARCH_LIMIT = 20
_SEARCH_CACHE_TTL = 600  # seconds
_search_cache: dict[str, tuple[float, list[dict]]] = {}

# Starter rows on the landing page. Searched lazily on first request and
# cached like any other query.
_HOME_ROWS: list[tuple[str, str]] = [
    ("เพลงฮิตคาราโอเกะ", "เพลงไทยฮิต 2025"),
    ("ลูกทุ่งยอดนิยม", "ลูกทุ่ง เพลงดัง"),
    ("เพลงสากลร้องง่าย", "best karaoke songs english"),
    ("เพลงเก่าในตำนาน", "เพลงเก่า ฟังสบาย"),
]


def _watch_url(video_id: str) -> str:
    return f"https://www.youtube.com/watch?v={video_id}"


def _video_id_of(job: Job) -> str | None:
    url = job.source_url or ""
    if url.startswith("https://www.youtube.com/watch?v="):
        vid = url.split("v=", 1)[1][:11]
        if _VIDEO_ID_RE.match(vid):
            return vid
    return None


def _flat_entry_to_card(e: dict) -> dict | None:
    vid = e.get("id")
    if not vid or not _VIDEO_ID_RE.match(str(vid)):
        return None
    thumbs = e.get("thumbnails") or []
    thumb = None
    if thumbs:
        # Prefer a mid-size thumbnail; the last entry is usually the largest.
        thumb = (thumbs[-1] or {}).get("url")
    if not thumb:
        thumb = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
    return {
        "video_id": vid,
        "title": e.get("title") or "",
        "channel": e.get("channel") or e.get("uploader") or "",
        "duration": e.get("duration"),
        "views": e.get("view_count"),
        "thumbnail": thumb,
    }


def _yt_search_blocking(query: str, limit: int) -> list[dict]:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": True,
        "skip_download": True,
        "noplaylist": True,
        "socket_timeout": 15,
        "js_runtimes": ydl_js_runtimes(),
        "remote_components": ["ejs:github"],
    }
    with YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"ytsearch{limit}:{query}", download=False) or {}
    cards = []
    for e in info.get("entries") or []:
        card = _flat_entry_to_card(e)
        if card:
            cards.append(card)
    return cards


async def _search(query: str) -> list[dict]:
    key = query.strip().lower()
    now = time.monotonic()
    hit = _search_cache.get(key)
    if hit and now - hit[0] < _SEARCH_CACHE_TTL:
        return hit[1]
    try:
        cards = await asyncio.to_thread(_yt_search_blocking, query, _SEARCH_LIMIT)
    except Exception as e:
        logger.warning("search failed for %r: %s", query, e)
        raise HTTPException(status_code=502, detail="ค้นหา YouTube ไม่สำเร็จ ลองใหม่อีกครั้ง") from e
    _search_cache[key] = (now, cards)
    return cards


def _job_brief(job: Job) -> dict:
    return {
        "job_id": job.id,
        "video_id": _video_id_of(job),
        "status": job.status,
        "progress": job.progress,
        "stage": job.stage_message,
        "title": job.title,
        "thumbnail": job.thumbnail,
        "duration": job.duration_sec,
        "bpm": job.bpm,
        "key": job.key,
        "scale": job.scale,
        "error": job.error,
        "error_detail": job.error_detail,
        "lufs": job.lufs,
        "created_at": job.created_at,
        "vocals_url": f"/api/jobs/{job.id}/stems/vocals.wav" if job.status == "done" else None,
        "music_url": f"/api/jobs/{job.id}/stems/original.wav" if job.status == "done" else None,
    }


def _karaoke_jobs() -> dict[str, Job]:
    """video_id -> best job. Prefer a done job, then an in-flight one."""
    rank = {"done": 0, "separating": 1, "processing": 1, "analyzing": 2, "downloading": 3, "queued": 4, "error": 9}
    best: dict[str, Job] = {}
    for job in registry_all_jobs().values():
        if not getattr(job, "karaoke", False):
            continue
        vid = _video_id_of(job)
        if not vid or job.status not in rank:
            continue
        cur = best.get(vid)
        if cur is None or rank[job.status] < rank[cur.status]:
            best[vid] = job
    return best


def _decorate(cards: list[dict]) -> list[dict]:
    known = _karaoke_jobs()
    out = []
    for c in cards:
        job = known.get(c["video_id"])
        c = dict(c)
        c["job"] = _job_brief(job) if job else None
        out.append(c)
    return out


@router.get("/search")
async def search(q: str = "") -> dict:
    q = q.strip()
    if len(q) < 1:
        return {"query": q, "results": []}
    if len(q) > 200:
        raise HTTPException(status_code=422, detail="คำค้นยาวเกินไป")
    return {"query": q, "results": _decorate(await _search(q)), "max_duration_sec": get_max_duration_sec()}


@router.get("/home")
async def home() -> dict:
    rows = []
    for title, query in _HOME_ROWS:
        try:
            cards = await _search(query)
        except HTTPException:
            cards = []
        songs = [c for c in cards if c.get("duration") and c["duration"] <= 12 * 60]
        rows.append({"title": title, "query": query, "results": _decorate(songs[:12])})
    return {"rows": rows, "max_duration_sec": get_max_duration_sec()}


class PrepareBody(BaseModel):
    video_id: str
    title: str | None = None
    thumbnail: str | None = None
    duration: float | None = None


@router.post("/prepare")
async def prepare(body: PrepareBody) -> dict:
    vid = body.video_id.strip()
    if not _VIDEO_ID_RE.match(vid):
        raise HTTPException(status_code=422, detail="video_id ไม่ถูกต้อง")

    existing = _karaoke_jobs().get(vid)
    if existing is not None and existing.status != "error":
        return {"job": _job_brief(existing), "reused": True}
    max_sec = get_max_duration_sec()
    if body.duration is not None and body.duration > max_sec:
        raise HTTPException(
            status_code=422,
            detail=f"คลิปยาว {int(body.duration // 60)} นาที เกินกำหนด {max_sec // 60} นาที — เลือกคลิปเพลงเดี่ยวแทน",
        )

    # License gate (the only paid action is making a karaoke track).
    from app.core import license as lic

    allowed, lstat = await asyncio.to_thread(lic.can_process)
    if not allowed:
        raise HTTPException(
            status_code=402,
            detail={
                "code": "license_required",
                "message": "ทดลองใช้ครบ %d เพลงแล้ว — ใส่ไลเซนส์คีย์เพื่อทำคาราโอเกะต่อ" % lstat["trial"]["limit"]
                if not lstat.get("key")
                else (lstat.get("message") or "ไลเซนส์ไม่พร้อมใช้งาน"),
                "license": lstat,
            },
        )

    job = Job(id=uuid.uuid4().hex[:12], selected_stems=["vocals"], source_url=_watch_url(vid))
    job.karaoke = True
    if not lstat["licensed"]:
        await asyncio.to_thread(lic.consume_trial_song)
    # Seed title/thumbnail from the search card so the library shows something
    # before the download stage fills in the real metadata.
    if body.title:
        job.title = body.title[:200]
    if body.thumbnail:
        job.thumbnail = body.thumbnail[:500]
    if not registry_register_if_capacity(job, MAX_PENDING_URL_JOBS):
        raise HTTPException(status_code=503, detail="คิวเต็ม รอสักครู่แล้วลองใหม่")
    jobqueue.enqueue(job.id)
    registry_persist(JOBS_DIR)
    logger.info("[%s] karaoke prepare for %s", job.id, vid)
    return {"job": _job_brief(job), "reused": False}


@router.get("/lookup/{video_id}")
async def lookup(video_id: str) -> dict:
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=422, detail="video_id ไม่ถูกต้อง")
    job = _karaoke_jobs().get(video_id)
    return {"job": _job_brief(job) if job else None}


@router.get("/library")
async def library() -> dict:
    jobs = sorted(_karaoke_jobs().values(), key=lambda j: j.created_at, reverse=True)
    return {"items": [_job_brief(j) for j in jobs]}


@router.get("/loudness/{job_id}")
async def loudness(job_id: str) -> dict:
    """LUFS of a done job; measured on demand (and persisted) for jobs made
    before loudness measurement existed."""
    from app.core.config import JOB_ID_RE
    from app.core.registry import get as registry_get
    from app.pipeline.loudness import measure_mix_lufs

    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None or job.status != "done":
        raise HTTPException(status_code=404, detail="job not found")
    if job.lufs is None:
        job.lufs = await asyncio.to_thread(measure_mix_lufs, JOBS_DIR / job.id / "stems")
        if job.lufs is not None:
            registry_persist(JOBS_DIR)
    return {"job_id": job.id, "lufs": job.lufs}


@router.get("/melody/{job_id}")
async def melody(job_id: str) -> dict:
    """Original singer's pitch track (for the note strip / score / pitch assist).
    Computed in the background on first request."""
    from app.core.config import JOB_ID_RE
    from app.core.registry import get as registry_get
    from app.pipeline import melody as melody_mod

    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None or job.status != "done":
        raise HTTPException(status_code=404, detail="job not found")
    doc = melody_mod.load(job_id)
    if doc is None:
        melody_mod.start_background(job_id)
        return {"status": "pending" if melody_mod.is_running(job_id) else "unavailable"}
    return {"status": "done", **doc}
