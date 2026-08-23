"""KARA: speech recognition on the isolated vocal (phase 2 lyrics).

Whisper large-v3-turbo via MLX (Apple Silicon). Runs on jobs/<id>/stems/vocals.wav
-- the separated voice, no music -- which is why it transcribes singing far better
than on the mix. ~35 s per song on an M-series Mac. Output cached as
jobs/<id>/asr.json: {"segments": [{start, end, text, words: [{start, end, word}]}]}.

Used by app/api/lyrics.py to (a) time every lyric line from the actual singing,
and (b) provide lyrics when no LRC exists. Optional: without mlx_whisper
(non-Apple hardware) everything falls back to the caption/envelope methods.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from pathlib import Path

from app.core.config import JOBS_DIR

logger = logging.getLogger("stemdeck.kara.asr")

MODEL = os.environ.get("KARA_ASR_MODEL", "mlx-community/whisper-large-v3-turbo")
_running: set[str] = set()
_lock = threading.Lock()


def available() -> bool:
    try:
        import mlx_whisper  # noqa: F401

        return True
    except Exception:
        return False


def asr_path(job_id: str) -> Path:
    return JOBS_DIR / job_id / "asr.json"


def load(job_id: str) -> dict | None:
    p = asr_path(job_id)
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def is_running(job_id: str) -> bool:
    with _lock:
        return job_id in _running


def guess_language(job_id: str) -> str | None:
    """Language for Whisper from the script of the lyrics we already have
    (LRCLIB/captions); None = let Whisper auto-detect (songs in other languages,
    or no lyrics yet)."""
    try:
        p = JOBS_DIR / job_id / "lyrics.json"
        if p.is_file():
            doc = json.loads(p.read_text(encoding="utf-8"))
            text = " ".join(l.get("text", "") for l in doc.get("lines") or []) or doc.get("plain") or ""
            letters = [c for c in text if c.isalpha()]
            if len(letters) >= 40:
                thai = sum(1 for c in letters if "\u0e00" <= c <= "\u0e7f") / len(letters)
                latin = sum(1 for c in letters if c.isascii()) / len(letters)
                if thai >= 0.3:
                    return "th"
                if latin >= 0.8:
                    return "en"
                return None
    except Exception:
        pass
    # no lyrics to go by: Thai title -> th, otherwise auto-detect
    try:
        from app.core.registry import get as registry_get

        title = (registry_get(job_id).title or "")
        if any("\u0e00" <= c <= "\u0e7f" for c in title):
            return "th"
    except Exception:
        pass
    return None


def transcribe(job_id: str, language: str | None = "auto") -> dict | None:
    """Blocking. Returns the cached/new result or None when unavailable/failed."""
    cached = load(job_id)
    if cached is not None:
        return cached
    if language == "auto":
        language = guess_language(job_id)
    vocals = JOBS_DIR / job_id / "stems" / "vocals.wav"
    if not vocals.is_file() or not available():
        return None
    with _lock:
        if job_id in _running:
            return None
        _running.add(job_id)
    try:
        import mlx_whisper

        logger.info("[%s] asr language=%s", job_id, language or "auto-detect")
        res = mlx_whisper.transcribe(
            str(vocals),
            path_or_hf_repo=MODEL,
            language=language,  # None -> Whisper auto-detect
            word_timestamps=True,
            condition_on_previous_text=False,
            temperature=0.0,
        )
        segments = []
        for s in res.get("segments", []):
            text = (s.get("text") or "").strip()
            if not text:
                continue
            segments.append(
                {
                    "start": round(float(s["start"]), 2),
                    "end": round(float(s["end"]), 2),
                    "text": text,
                    "words": [
                        {"start": round(float(w["start"]), 2), "end": round(float(w["end"]), 2), "word": (w.get("word") or "").strip()}
                        for w in (s.get("words") or [])
                        if w.get("word")
                    ],
                }
            )
        doc = {"model": MODEL, "language": res.get("language", language), "segments": segments}
        asr_path(job_id).write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        logger.info("[%s] asr done: %d segments", job_id, len(segments))
        return doc
    except Exception:
        logger.warning("[%s] asr failed", job_id, exc_info=True)
        return None
    finally:
        with _lock:
            _running.discard(job_id)


def start_background(job_id: str, on_done=None) -> bool:
    """Kick off transcription in a daemon thread unless cached/running/unavailable."""
    if load(job_id) is not None or is_running(job_id) or not available():
        return False

    def _run():
        doc = transcribe(job_id)
        if doc is not None and on_done is not None:
            try:
                on_done(job_id, doc)
            except Exception:
                logger.warning("[%s] asr on_done failed", job_id, exc_info=True)

    threading.Thread(target=_run, daemon=True, name=f"asr-{job_id}").start()
    return True
