"""KARA licensing — client side.

One license key = one active seat. The server issues a short-lived activation
token (Ed25519-signed JSON) for the machine that holds the seat; the app
renews it via heartbeat. Verification is offline against the embedded public
key, so the app keeps working without network until the token expires (+ a
grace period). Enforcement point: can_process() in the karaoke API.

State file: DATA_DIR/license.json
  {key, token, payload, last_ok, trial_used}
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import platform
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from app.core.config import DATA_DIR
from app.core.ed25519 import verify as ed25519_verify

logger = logging.getLogger("stemdeck.kara.license")

# Public half of the server keypair (KARA-web/config.php 'sign_public_key').
PUBLIC_KEY_B64 = os.environ.get("KARA_LICENSE_PUBKEY", "s2AL+Dh0brbUnZRPB11oedAQtYaW4icF5KGD8fVUOT4=")
LICENSE_SERVER = os.environ.get("KARA_LICENSE_URL", "https://kara-play.com").rstrip("/")
GRACE_SECONDS = 7 * 24 * 3600  # keep working this long past token expiry when offline
HEARTBEAT_EVERY = 12 * 3600
TRIAL_SONGS = 3
_SALT = b"kara-machine-v1"

_state_path = DATA_DIR / "license.json"
_lock = threading.Lock()
_cache: dict | None = None
_cache_mtime: float = -1.0
_last_error: str | None = None


# ------------------------------------------------------------ machine id
def _raw_machine_uuid() -> str:
    try:
        sysname = platform.system()
        if sysname == "Darwin":
            out = subprocess.run(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], capture_output=True, text=True, timeout=5).stdout
            for line in out.splitlines():
                if "IOPlatformUUID" in line:
                    return line.split('"')[-2]
        elif sysname == "Windows":
            out = subprocess.run(
                ["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_ComputerSystemProduct).UUID"],
                capture_output=True, text=True, timeout=10,
            ).stdout.strip()
            if out:
                return out
        else:
            for p in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
                if Path(p).is_file():
                    return Path(p).read_text().strip()
    except Exception:
        logger.warning("machine uuid lookup failed", exc_info=True)
    # Fallback: stable per install (random id persisted next to the license file).
    p = DATA_DIR / "machine-fallback.id"
    if not p.is_file():
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(base64.b64encode(os.urandom(24)).decode())
    return "fallback:" + p.read_text().strip()


def machine_id() -> str:
    return hashlib.sha256(_SALT + _raw_machine_uuid().encode()).hexdigest()


def machine_name() -> str:
    try:
        return (platform.node() or "").split(".")[0][:60] or platform.system()
    except Exception:
        return platform.system()


# ------------------------------------------------------------ state
def _load() -> dict:
    """Cached state, re-read whenever the file on disk changed (mtime)."""
    global _cache, _cache_mtime
    try:
        mtime = _state_path.stat().st_mtime
    except OSError:
        mtime = 0.0
    if _cache is None or mtime != _cache_mtime:
        try:
            _cache = json.loads(_state_path.read_text(encoding="utf-8"))
        except Exception:
            _cache = {}
        _cache_mtime = mtime
    return _cache


def _save(state: dict) -> None:
    global _cache, _cache_mtime
    _cache = state
    try:
        _state_path.parent.mkdir(parents=True, exist_ok=True)
        _state_path.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
        _cache_mtime = _state_path.stat().st_mtime
    except OSError:
        logger.warning("could not write license state", exc_info=True)


# ------------------------------------------------------------ token
def _b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def verify_token(token: str) -> dict | None:
    """Payload if the signature is valid and the token is for this machine."""
    try:
        p64, s64 = token.split(".", 1)
        payload_bytes = _b64url_decode(p64)
        sig = _b64url_decode(s64)
        if not ed25519_verify(base64.b64decode(PUBLIC_KEY_B64), payload_bytes, sig):
            return None
        payload = json.loads(payload_bytes)
        if payload.get("machine_id") != machine_id():
            return None
        return payload
    except Exception:
        return None


def _plan_expired(payload: dict) -> bool:
    exp = payload.get("expires_at")
    if not exp:
        return False
    try:
        return time.mktime(time.strptime(exp, "%Y-%m-%d %H:%M:%S")) < time.time()
    except Exception:
        return False


# ------------------------------------------------------------ server calls
def _post(path: str, body: dict, timeout: float = 10) -> tuple[int, dict]:
    req = urllib.request.Request(
        f"{LICENSE_SERVER}/api/{path}",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "User-Agent": "KARA Play"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8") or "{}")
        except Exception:
            return e.code, {"ok": False, "code": "http", "message": f"HTTP {e.code}"}
    except Exception as e:
        return 0, {"ok": False, "code": "offline", "message": f"ติดต่อเซิร์ฟเวอร์ไลเซนส์ไม่ได้: {e}"}


def _app_version() -> str:
    try:
        from app.main import app_version

        return app_version()
    except Exception:
        return "dev"


def activate(key: str) -> dict:
    """Bind this machine to the key (takes the seat). Returns status()."""
    global _last_error
    status, res = _post("activate.php", {"key": key.strip(), "machine_id": machine_id(), "machine_name": machine_name(), "app_version": _app_version()})
    if not res.get("ok"):
        _last_error = res.get("message") or "activate failed"
        return {**status_dict(), "error": _last_error, "error_code": res.get("code")}
    payload = verify_token(res["token"])
    if payload is None:
        _last_error = "โทเคนจากเซิร์ฟเวอร์ตรวจสอบไม่ผ่าน"
        return {**status_dict(), "error": _last_error, "error_code": "bad_token"}
    with _lock:
        st = _load()
        st.update({"key": payload["key"], "token": res["token"], "payload": payload, "last_ok": time.time(), "last_code": "ok", "transfers_left": res.get("transfers_left")})
        _save(st)
    _last_error = None
    return status_dict()


def heartbeat(force: bool = False) -> dict:
    """Renew the token if due. Safe to call often; network only when needed."""
    global _last_error
    st = _load()
    if not st.get("key"):
        return status_dict()
    if not force and time.time() - float(st.get("last_ok") or 0) < HEARTBEAT_EVERY:
        return status_dict()
    status, res = _post("heartbeat.php", {"key": st["key"], "machine_id": machine_id(), "app_version": _app_version()}, timeout=8)
    with _lock:
        st = _load()
        if res.get("ok"):
            payload = verify_token(res["token"])
            if payload:
                st.update({"token": res["token"], "payload": payload, "last_ok": time.time(), "last_code": "ok", "transfers_left": res.get("transfers_left")})
                _last_error = None
        elif res.get("code") in ("moved", "revoked", "expired", "invalid_key"):
            # Authoritative denial: drop the token now, keep the key so the UI can explain / re-activate.
            st["token"] = None
            st["payload"] = None
            st["last_code"] = res.get("code")
            st["last_message"] = res.get("message")
            _last_error = res.get("message")
        else:
            st["last_code"] = "offline"
            _last_error = res.get("message")
        _save(st)
    return status_dict()


def release() -> dict:
    st = _load()
    if st.get("key"):
        _post("release.php", {"key": st["key"], "machine_id": machine_id()}, timeout=8)
    _save({})
    return status_dict()


# ------------------------------------------------------------ trial
def trial_used() -> int:
    return int(_load().get("trial_used") or 0)


def _sync_trial(use: bool) -> int | None:
    status, res = _post("trial.php", {"machine_id": machine_id(), "use": use}, timeout=6)
    if res.get("ok"):
        return int(res.get("songs_used", 0))
    return None


def consume_trial_song() -> None:
    with _lock:
        st = _load()
        st["trial_used"] = trial_used() + 1
        _save(st)
    # Server is authoritative when reachable (survives reinstall); local count is the floor.
    server = _sync_trial(use=True)
    if server is not None and server > trial_used():
        with _lock:
            st = _load()
            st["trial_used"] = server
            _save(st)


# ------------------------------------------------------------ status / gate
def status_dict() -> dict:
    st = _load()
    payload = st.get("payload")
    token = st.get("token")
    valid = False
    reason = None
    if token and payload and verify_token(token):
        if _plan_expired(payload):
            reason = "expired"
        elif payload["exp"] > time.time():
            valid = True
        elif time.time() - payload["exp"] < GRACE_SECONDS:
            valid = True
            reason = "grace"
        else:
            reason = "token_expired"
    elif st.get("key"):
        reason = st.get("last_code") or "inactive"
    used = trial_used()
    return {
        "licensed": valid,
        "key": st.get("key"),
        "key_masked": (st["key"][:9] + "••••-••••-" + st["key"][-4:]) if st.get("key") else None,
        "plan": payload.get("plan") if payload else None,
        "plan_label": payload.get("plan_label") if payload else None,
        "expires_at": payload.get("expires_at") if payload else None,
        "token_exp": payload.get("exp") if payload else None,
        "reason": reason,
        "message": st.get("last_message") or _last_error,
        "transfers_left": st.get("transfers_left"),
        "machine_name": machine_name(),
        "trial": {"used": used, "limit": TRIAL_SONGS, "left": max(0, TRIAL_SONGS - used)},
        "server": LICENSE_SERVER,
    }


def can_process() -> tuple[bool, dict]:
    """(allowed, status). Allowed when licensed, or trial songs remain."""
    s = heartbeat()  # cheap unless due
    if s["licensed"]:
        return True, s
    # Unlicensed: the server's trial count is authoritative (a reinstall wipes the
    # local file but not the machine's record). Best effort when offline.
    server = _sync_trial(use=False)
    if server is not None and server > trial_used():
        with _lock:
            st = _load()
            st["trial_used"] = server
            _save(st)
        s = status_dict()
    return s["trial"]["left"] > 0, s
