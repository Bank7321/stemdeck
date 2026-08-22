"""KARA: integrated loudness (LUFS, ITU-R BS.1770) of a karaoke job's full mix.

Measured on vocals.wav + original.wav summed (== the original song), so the
frontend can bring every song to the same perceived level (-14 LUFS target,
like streaming services) regardless of how loud the YouTube upload was.
"""

from __future__ import annotations

import logging
from pathlib import Path

logger = logging.getLogger("stemdeck.kara")


def measure_mix_lufs(stems_dir: Path) -> float | None:
    try:
        import numpy as np
        import pyloudnorm as pyln
        import soundfile as sf

        music, sr = sf.read(stems_dir / "original.wav", dtype="float32", always_2d=True)
        vpath = stems_dir / "vocals.wav"
        if vpath.exists():
            vocals, sr2 = sf.read(vpath, dtype="float32", always_2d=True)
            if sr2 == sr:
                n = min(len(music), len(vocals))
                music = music[:n] + vocals[:n]
        # Downmix to mono-ish stereo average per channel is what BS.1770 wants;
        # pyloudnorm handles the channel weighting itself.
        meter = pyln.Meter(sr)
        lufs = float(meter.integrated_loudness(music))
        if not np.isfinite(lufs):
            return None
        return round(lufs, 2)
    except Exception:
        logger.warning("loudness measurement failed for %s", stems_dir, exc_info=True)
        return None
