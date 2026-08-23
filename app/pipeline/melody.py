"""KARA: melody (f0) track of the original singer, from vocals.wav.

pYIN (librosa) on the isolated vocal, 10 ms hop. Saved as jobs/<id>/melody.json:
  {"hop": 0.01, "f0": [Hz or 0 for unvoiced, ...], "conf": [0..1, ...]}
Drives the note strip, the singing score and the live pitch-correction target
(the user's voice is pulled toward what the original singer sings *now*).
~5-20 s per song; computed in a background thread after separation.
"""

from __future__ import annotations

import json
import logging
import threading
from pathlib import Path

from app.core.config import JOBS_DIR

logger = logging.getLogger("stemdeck.kara.melody")

HOP_SEC = 0.01
_running: set[str] = set()
_lock = threading.Lock()


def melody_path(job_id: str) -> Path:
    return JOBS_DIR / job_id / "melody.json"


def load(job_id: str) -> dict | None:
    p = melody_path(job_id)
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def is_running(job_id: str) -> bool:
    with _lock:
        return job_id in _running


def extract(job_id: str) -> dict | None:
    cached = load(job_id)
    if cached is not None:
        return cached
    vocals = JOBS_DIR / job_id / "stems" / "vocals.wav"
    if not vocals.is_file():
        return None
    with _lock:
        if job_id in _running:
            return None
        _running.add(job_id)
    try:
        import librosa
        import numpy as np
        import soundfile as sf

        y, sr_in = sf.read(vocals, dtype="float32", always_2d=True)
        y = y.mean(axis=1)
        sr = 22050
        if sr_in != sr:
            y = librosa.resample(y, orig_sr=sr_in, target_sr=sr)
        hop = int(sr * HOP_SEC)
        f0, voiced, prob = librosa.pyin(
            y, fmin=70.0, fmax=1100.0, sr=sr, frame_length=2048, hop_length=hop, fill_na=0.0
        )
        f0 = np.nan_to_num(f0, nan=0.0)
        f0 = np.where(voiced, f0, 0.0)
        # drop isolated 1-2 frame blips (pyin octave jitter) by median filtering in the log domain
        midi = np.where(f0 > 0, 69 + 12 * np.log2(np.maximum(f0, 1e-6) / 440.0), np.nan)
        k = 5
        sm = midi.copy()
        for i in range(len(midi)):
            w = midi[max(0, i - k // 2) : i + k // 2 + 1]
            w = w[~np.isnan(w)]
            if len(w) >= 3 and not np.isnan(midi[i]):
                sm[i] = float(np.median(w))
        f0s = np.where(np.isnan(sm), 0.0, 440.0 * 2 ** ((sm - 69) / 12))
        doc = {
            "hop": HOP_SEC,
            "f0": [round(float(v), 1) for v in f0s],
            "conf": [round(float(p), 2) for p in np.nan_to_num(prob, nan=0.0)],
        }
        melody_path(job_id).write_text(json.dumps(doc), encoding="utf-8")
        logger.info("[%s] melody done: %d frames, %.0f%% voiced", job_id, len(f0s), 100 * float((f0s > 0).mean()))
        return doc
    except Exception:
        logger.warning("[%s] melody extraction failed", job_id, exc_info=True)
        return None
    finally:
        with _lock:
            _running.discard(job_id)


def start_background(job_id: str) -> bool:
    if load(job_id) is not None or is_running(job_id):
        return False
    threading.Thread(target=extract, args=(job_id,), daemon=True, name=f"melody-{job_id}").start()
    return True
