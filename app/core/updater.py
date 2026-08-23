"""KARA: keep yt-dlp current so YouTube changes don't strand the app.

- auto_check(): weekly, in a background thread at backend start; installs a
  newer yt-dlp into the running Python (the bundled runtime) when PyPI has one.
  The new version is used after the next app restart.
- update_now(): the manual button.
State in DATA_DIR/updater.json: {last_check, installed_version, restart_required}.
"""

from __future__ import annotations

import json
import logging
import subprocess
import sys
import threading
import time
import urllib.request

from app.core.config import DATA_DIR

logger = logging.getLogger("stemdeck.kara.updater")

CHECK_EVERY = 7 * 24 * 3600
_state_path = DATA_DIR / "updater.json"
_lock = threading.Lock()
_busy = False


def _load() -> dict:
    try:
        return json.loads(_state_path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save(st: dict) -> None:
    try:
        _state_path.parent.mkdir(parents=True, exist_ok=True)
        _state_path.write_text(json.dumps(st), encoding="utf-8")
    except OSError:
        pass


def current_version() -> str:
    try:
        from yt_dlp.version import __version__

        return __version__
    except Exception:
        return "?"


def latest_version(timeout: float = 8) -> str | None:
    try:
        with urllib.request.urlopen("https://pypi.org/pypi/yt-dlp/json", timeout=timeout) as r:
            return json.loads(r.read().decode())["info"]["version"]
    except Exception as e:
        logger.info("pypi check failed: %s", e)
        return None


def _ver_tuple(v: str) -> tuple:
    try:
        return tuple(int(x) for x in v.split("."))
    except Exception:
        return (0,)


def _pip_install(pkg: str) -> tuple[bool, str]:
    """Install with the interpreter running the backend (the bundled runtime on
    the desktop build). Tries `python -m pip`, then `uv pip` for a uv venv."""
    cmds = [
        [sys.executable, "-m", "pip", "install", "-q", "--upgrade", pkg],
        ["uv", "pip", "install", "--python", sys.executable, "--upgrade", pkg],
    ]
    last = ""
    for cmd in cmds:
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
            if r.returncode == 0:
                return True, (r.stdout + r.stderr)[-400:]
            last = (r.stderr or r.stdout)[-400:]
        except Exception as e:
            last = str(e)
    return False, last


def status() -> dict:
    st = _load()
    return {
        "ytdlp_current": current_version(),
        "ytdlp_installed": st.get("installed_version"),
        "ytdlp_latest": st.get("latest_version"),
        "last_check": st.get("last_check"),
        "restart_required": bool(st.get("installed_version") and st.get("installed_version") != current_version()),
        "busy": _busy,
        "last_result": st.get("last_result"),
    }


def update_now(force: bool = False) -> dict:
    """Check PyPI and install if newer (or always when force). Returns status()."""
    global _busy
    with _lock:
        if _busy:
            return {**status(), "message": "กำลังอัปเดตอยู่แล้ว"}
        _busy = True
    try:
        st = _load()
        latest = latest_version()
        st["last_check"] = time.time()
        st["latest_version"] = latest
        cur = current_version()
        target = st.get("installed_version") or cur
        if latest is None:
            st["last_result"] = "ติดต่อ PyPI ไม่ได้"
            _save(st)
            return {**status(), "message": st["last_result"]}
        if not force and _ver_tuple(latest) <= _ver_tuple(target):
            st["last_result"] = f"เป็นเวอร์ชันล่าสุดแล้ว ({target})"
            _save(st)
            return {**status(), "message": st["last_result"]}
        ok, out = _pip_install(f"yt-dlp=={latest}" if latest else "yt-dlp")
        if ok:
            st["installed_version"] = latest
            st["last_result"] = f"ติดตั้ง yt-dlp {latest} แล้ว — ปิดแล้วเปิดแอปใหม่เพื่อใช้งาน"
        else:
            st["last_result"] = f"อัปเดตไม่สำเร็จ: {out.strip()[-200:]}"
        _save(st)
        logger.info("yt-dlp update: %s", st["last_result"])
        return {**status(), "message": st["last_result"]}
    finally:
        _busy = False


def auto_check() -> None:
    """Weekly background check; never raises."""
    def _run():
        try:
            st = _load()
            if time.time() - float(st.get("last_check") or 0) < CHECK_EVERY:
                return
            update_now()
        except Exception:
            logger.warning("auto update check failed", exc_info=True)

    threading.Thread(target=_run, daemon=True, name="ytdlp-updater").start()
