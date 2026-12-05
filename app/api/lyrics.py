"""KARA: time-synced lyrics for a karaoke job (phase 1 = LRCLIB).

  GET  /api/kara/lyrics/{job_id}            cached lyrics, or auto-search LRCLIB on first call
  GET  /api/kara/lyrics/{job_id}/search?q=  candidates from LRCLIB for the user to pick
  POST /api/kara/lyrics/{job_id}            {lrclib_id} | {lrc: "<text>"} | {offset: float} | {clear: true}

Lyrics are stored per job in jobs/<id>/lyrics.json:
  {source, track, artist, lines: [{t, text}], plain, offset, auto_offset, lrclib_id}

Timing in LRC files is for the album version. YouTube MVs often open with a
skit or a long intro, so the first sung line lands later than the LRC says.
We have the isolated vocals.wav, so the first vocal onset is easy to find; the
difference to the first LRC timestamp becomes the initial `offset` (seconds to
add to every LRC time). The user can nudge it from the UI.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import urllib.parse
import urllib.request
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.core.config import JOB_ID_RE, JOBS_DIR, ydl_js_runtimes
from app.core.registry import get as registry_get

router = APIRouter(tags=["kara-lyrics"])
logger = logging.getLogger("stemdeck.kara.lyrics")

_LRCLIB = "https://lrclib.net/api"
_UA = "KARA/0.1 (karaoke desktop; +https://github.com/stemdeckapp/stemdeck)"
_INVISIBLE = re.compile("[\u200b\u200c\u200d\u2060\ufeff]")
_LRC_TS = re.compile(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]")
_NOISE = re.compile(
    r"\[.*?\]|\(.*?\)|【.*?】|「.*?」|\{.*?\}"
    r"|\b(official|mv|m/v|music video|lyrics?|lyric video|audio|hd|hq|4k|1080p|ver\.?|version"
    r"|full|teaser|live|cover|karaoke|ost\.?|feat\.?|ft\.?)\b",
    re.IGNORECASE,
)


# ----------------------------------------------------------------- helpers
def _lyrics_path(job_id: str) -> Path:
    return JOBS_DIR / job_id / "lyrics.json"


def _job_or_404(job_id: str):
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    return job


def clean_title(title: str) -> list[str]:
    """Return search queries to try, most specific first."""
    t = title or ""
    t = _INVISIBLE.sub("", t)  # zero-width spaces etc. that uploaders sprinkle into Thai titles
    t = _NOISE.sub(" ", t)
    t = re.sub(r"[|/•·~_\"'“”‘’]+", " ", t)
    t = re.sub(r"\s+", " ", t).strip(" -–—")
    queries = []
    if t:
        queries.append(t)
    # "ศิลปิน - เพลง" or "เพลง - ศิลปิน": also try each side alone
    for part in re.split(r"\s[-–—]\s", t):
        part = part.strip()
        if part and part not in queries and len(part) >= 2:
            queries.append(part)
    return queries[:4]


def parse_lrc(text: str) -> tuple[list[dict], str]:
    lines: list[dict] = []
    plain: list[str] = []
    for raw in (text or "").splitlines():
        stamps = _LRC_TS.findall(raw)
        body = _LRC_TS.sub("", raw).strip()
        if not stamps:
            if body and not body.startswith("["):
                plain.append(body)
            continue
        for mm, ss, frac in stamps:
            frac = (frac or "0").ljust(3, "0")[:3]
            t = int(mm) * 60 + int(ss) + int(frac) / 1000
            lines.append({"t": round(t, 3), "text": body})
        if body:
            plain.append(body)
    lines.sort(key=lambda x: x["t"])
    return lines, "\n".join(plain)


def _fetch_json(url: str) -> list | dict:
    req = urllib.request.Request(url, headers={"User-Agent": _UA})
    with urllib.request.urlopen(req, timeout=8) as r:
        return json.loads(r.read().decode("utf-8"))


def _tokens(s: str) -> set[str]:
    return {w for w in re.split(r"[\s\-–—|/,.!?()\[\]【】]+", _INVISIBLE.sub("", s or "").lower()) if len(w) >= 2}


def lrclib_search(q: str) -> list[dict]:
    url = f"{_LRCLIB}/search?q={urllib.parse.quote(q)}"
    try:
        res = _fetch_json(url)
    except Exception as e:
        logger.warning("lrclib search failed for %r: %s", q, e)
        return []
    out = []
    for r in res if isinstance(res, list) else []:
        out.append(
            {
                "id": r.get("id"),
                "track": r.get("trackName") or "",
                "artist": r.get("artistName") or "",
                "album": r.get("albumName") or "",
                "duration": r.get("duration"),
                "synced": bool(r.get("syncedLyrics")),
                "_synced": r.get("syncedLyrics") or "",
                "_plain": r.get("plainLyrics") or "",
            }
        )
    return out


def _score(cand: dict, title: str) -> float:
    if not cand["synced"]:
        return -1
    tt = _tokens(title)
    ct = _tokens(cand["track"] + " " + cand["artist"])
    overlap = len(tt & ct) / max(1, len(tt))
    return overlap + (0.05 if cand["album"] else 0)


def auto_pick(title: str) -> dict | None:
    """All candidate queries are fired in parallel (one LRCLIB round-trip is
    1-2 s; sequentially this was the whole reason lyrics 'arrived late')."""
    from concurrent.futures import ThreadPoolExecutor

    queries = clean_title(title)
    if not queries:
        return None
    best, best_s = None, 0.0
    with ThreadPoolExecutor(max_workers=len(queries)) as ex:
        for cands in ex.map(lrclib_search, queries):
            for c in cands:
                s = _score(c, title)
                if s > best_s:
                    best, best_s = c, s
    return best


def vocal_onset_seconds(stems_dir: Path) -> float | None:
    """First sustained vocal energy in vocals.wav, in seconds."""
    try:
        import numpy as np
        import soundfile as sf

        y, sr = sf.read(stems_dir / "vocals.wav", dtype="float32", always_2d=True)
        mono = y.mean(axis=1)
        win = int(sr * 0.05)
        n = len(mono) // win
        rms = np.sqrt(np.mean(mono[: n * win].reshape(n, win) ** 2, axis=1))
        thr = max(0.02, float(np.percentile(rms, 90)) * 0.25)
        hot = rms > thr
        # need 6 of 8 consecutive hot windows (~0.4 s) to call it singing
        for i in range(n - 8):
            if hot[i] and hot[i : i + 8].sum() >= 6:
                return round(i * win / sr, 2)
    except Exception:
        logger.warning("vocal onset detection failed for %s", stems_dir, exc_info=True)
    return None


def estimate_offset(stems_dir: Path, lines: list[dict]) -> tuple[float | None, float | None]:
    """Shift (seconds) to add to LRC times so they line up with vocals.wav.

    Builds two 100 ms activity envelopes -- where the isolated vocal has energy,
    and where the LRC says a line is being sung -- and picks the shift in
    [-5 s, +150 s] with the highest overlap. Robust to spoken intros/skits in
    the MV (which a first-onset approach mistakes for singing) because the
    whole-song pattern has to match, not just the start. Returns
    (offset, confidence 0..1)."""
    try:
        import numpy as np
        import soundfile as sf

        if len(lines) < 4:
            return None, None
        y, sr = sf.read(stems_dir / "vocals.wav", dtype="float32", always_2d=True)
        mono = y.mean(axis=1)
        hop = int(sr * 0.1)
        n = len(mono) // hop
        rms = np.sqrt(np.mean(mono[: n * hop].reshape(n, hop) ** 2, axis=1))
        thr = max(0.015, float(np.percentile(rms, 85)) * 0.2)
        env_v = (rms > thr).astype(np.float32)
        # lyric envelope: each line active from its time until the next line (cap 8 s)
        last_t = lines[-1]["t"] + 8
        m = int(last_t / 0.1) + 1
        env_l = np.zeros(m, dtype=np.float32)
        for i, ln in enumerate(lines):
            if not ln["text"].strip():
                continue
            t0 = ln["t"]
            t1 = min(lines[i + 1]["t"] if i + 1 < len(lines) else t0 + 8, t0 + 8)
            env_l[int(t0 / 0.1) : int(t1 / 0.1) + 1] = 1
        # score each candidate shift s: overlap of env_l shifted by s with env_v
        best_s, best_score, scores = 0.0, -1.0, []
        # A positive shift pushes every line later; it cannot push the last line past
        # the end of the vocal track (plus a little slack). Clips shorter than the
        # album version (TV performances, edits) therefore get a tight upper bound.
        k_max = int(max(50, min(1500, (n * 0.1 - lines[-1]["t"] + 5) / 0.1)))
        for k in range(-50, k_max + 1):  # -5 s .. +k_max in 0.1 s steps
            lo = max(0, k)
            hi = min(n, m + k)
            if hi - lo < m * 0.5:
                scores.append(0.0)
                continue
            a = env_l[lo - k : hi - k]
            b = env_v[lo:hi]
            # reward singing-where-lyrics, penalise lyrics-where-silent
            score = float(((a * b).sum() - 0.5 * (a * (1 - b)).sum()) / max(1.0, a.sum()))
            scores.append(score)
            if score > best_score:
                best_score, best_s = score, k * 0.1
        arr = np.array(scores)
        # confidence: how far the peak stands above the typical score
        spread = float(arr.std()) or 1.0
        conf = float(min(1.0, max(0.0, (best_score - float(arr.mean())) / (4 * spread))))
        return round(best_s, 1), round(conf, 2)
    except Exception:
        logger.warning("offset estimation failed for %s", stems_dir, exc_info=True)
        return None, None


_CAPTION_NOISE = re.compile(r"^\s*(\[.*?\]|\(.*?\)|♪+|\s)*$")


def youtube_captions(video_id: str) -> list[dict]:
    """Thai auto-captions from YouTube via yt-dlp (json3), as timed lines.
    Timed against the video itself, so no offset is needed. ASR quality --
    usable as a fallback when no human-written lyrics exist."""
    from yt_dlp import YoutubeDL

    opts = {
        "quiet": True, "no_warnings": True, "skip_download": True,
        "writesubtitles": True, "writeautomaticsub": True,
        "subtitleslangs": ["th", "th-orig"], "subtitlesformat": "json3",
        "socket_timeout": 15,
        "js_runtimes": ydl_js_runtimes(),
        "remote_components": ["ejs:github"],
    }
    with YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False) or {}
    tracks = {}
    for key in ("subtitles", "automatic_captions"):
        for lang, fmts in (info.get(key) or {}).items():
            if lang.startswith("th") and lang not in tracks:
                for f in fmts:
                    if f.get("ext") == "json3" and f.get("url"):
                        tracks[lang] = f["url"]
                        break
    url = tracks.get("th-orig") or tracks.get("th")
    if not url:
        return []
    data = _fetch_json(url)
    lines = []
    for ev in data.get("events") or []:
        segs = ev.get("segs") or []
        text = "".join(s.get("utf8", "") for s in segs).replace("\n", " ")
        text = re.sub(r"\[.*?\]", "", text)  # inline [เพลง] / [Music] markers
        text = re.sub(r"\s+", " ", text).strip()
        if not text or _CAPTION_NOISE.match(text):
            continue
        lines.append({"t": round(ev.get("tStartMs", 0) / 1000, 2), "text": text})
    return lines


def _video_id_of(job) -> str | None:
    url = getattr(job, "source_url", "") or ""
    return url.split("v=", 1)[1][:11] if "v=" in url else None


def _from_captions(job) -> dict | None:
    vid = _video_id_of(job)
    if not vid:
        return None
    try:
        lines = youtube_captions(vid)
    except Exception as e:
        logger.info("youtube captions unavailable for %s: %s", vid, e)
        return None
    if len(lines) < 4:
        return None
    lines, n_snap = snap_to_onsets(lines, vocal_onsets(JOBS_DIR / job.id / "stems"), tol=1.0)
    return {
        "source": "youtube", "lrclib_id": None, "track": job.title or "", "artist": "",
        "align": {"method": "captions-direct", "snapped": n_snap, "shift": 0.0},
        "lines": lines, "plain": "\n".join(l["text"] for l in lines),
        "offset": 0.0, "auto_offset": 0.0, "auto_confidence": None,
    }


# ------------------------------------------------ alignment (phase 1.5)
def _ngrams(s: str, n: int = 3) -> set[str]:
    s = re.sub(r"[\s'’,.!?\-]+", "", s).lower()
    return {s[i : i + n] for i in range(max(0, len(s) - n + 1))}


def _sim(a: str, b: str) -> float:
    A, B = _ngrams(a), _ngrams(b)
    return 2 * len(A & B) / (len(A) + len(B)) if A and B else 0.0


def caption_anchors(lines: list[dict], caps: list[dict]) -> list[tuple[float, float]]:
    """Monotonic (DTW-style) alignment of LRC lines to caption lines by text
    similarity -> [(lrc_t, video_t)]. Monotonic so a repeated chorus line
    cannot pair with the wrong occurrence. Outliers (offset far from the local
    median) are dropped."""
    import numpy as np

    L = [ln for ln in lines if len(ln["text"].strip()) >= 4]
    n, m = len(L), len(caps)
    if n < 3 or m < 3:
        return []
    S = np.array([[_sim(ln["text"], c["text"]) for c in caps] for ln in L])
    D = np.full((n + 1, m + 1), -1e9)
    D[0, 0] = 0
    B = np.zeros((n + 1, m + 1), dtype=np.int8)
    for i in range(n + 1):
        for j in range(m + 1):
            if i == 0 and j == 0:
                continue
            best, arg = -1e9, 0
            if i > 0 and j > 0 and D[i - 1, j - 1] + S[i - 1, j - 1] - 0.2 > best:
                best, arg = D[i - 1, j - 1] + S[i - 1, j - 1] - 0.2, 1
            if i > 0 and D[i - 1, j] - 0.05 > best:
                best, arg = D[i - 1, j] - 0.05, 2
            if j > 0 and D[i, j - 1] - 0.05 > best:
                best, arg = D[i, j - 1] - 0.05, 3
            D[i, j], B[i, j] = best, arg
    i, j, pairs = n, m, []
    while i > 0 or j > 0:
        b = B[i, j]
        if b == 1:
            if S[i - 1, j - 1] >= 0.45:
                pairs.append((L[i - 1]["t"], caps[j - 1]["t"]))
            i, j = i - 1, j - 1
        elif b == 2:
            i -= 1
        else:
            j -= 1
    pairs.reverse()
    if len(pairs) < 3:
        return []
    # drop anchors whose offset is far from the rolling median of neighbours
    offs = np.array([v - l for l, v in pairs])
    keep = []
    for k in range(len(pairs)):
        lo, hi = max(0, k - 3), min(len(pairs), k + 4)
        if abs(offs[k] - np.median(offs[lo:hi])) <= 3.0:
            keep.append(pairs[k])
    return keep


def mapped_times(lines: list[dict], anchors: list[tuple[float, float]]) -> list[float]:
    """Raw piecewise-linear lrc_t -> video_t through the anchors (constant shift
    before the first / after the last).

    Deliberately not clamped at 0: a map that runs negative is the clearest sign
    the anchors are wrong, so anchor_map_ok() has to see it before
    map_with_anchors() clamps the evidence away.
    """
    import numpy as np

    xs = np.array([a[0] for a in anchors])
    ys = np.array([a[1] for a in anchors])
    out = []
    for ln in lines:
        t = ln["t"]
        if t <= xs[0]:
            v = t + (ys[0] - xs[0])
        elif t >= xs[-1]:
            v = t + (ys[-1] - xs[-1])
        else:
            v = float(np.interp(t, xs, ys))
        out.append(float(v))
    return out


def map_with_anchors(lines: list[dict], anchors: list[tuple[float, float]]) -> list[dict]:
    """Piecewise-linear lrc_t -> video_t through the anchors (constant shift
    before the first / after the last)."""
    return [
        {**ln, "t": round(max(0.0, v), 2)}
        for ln, v in zip(lines, mapped_times(lines, anchors), strict=True)
    ]


# An anchor map is only as good as the evidence behind it. Three matched lines out
# of 41 once produced a -45.7 s shift, and because map_with_anchors() clamps at 0
# the first seven lines all landed on t=0 -- on screen together, the rest of the
# song 45 s early. Play-testing reported it simply as "the lyrics don't match".
# Across 38 aligned songs coverage separates cleanly: the two broken alignments
# sat at 0.07 and 0.14, every good one at 0.37 or above.
MIN_ANCHORS = 6
MIN_COVERAGE = 0.25
MAX_NEGATIVE = 1.0  # how far a mapped line may fall before 0 before we distrust the map
ENVELOPE_MIN_CONFIDENCE = 0.55  # below this the envelope shift is a guess, and flagged as one


def anchor_map_ok(lines: list[dict], anchors: list[tuple[float, float]]) -> tuple[bool, str]:
    """Whether an anchor set is trustworthy enough to re-time the lyrics with.

    Returns (ok, reason-when-not). Rejecting sends align_lines() on to the next
    strategy -- a cruder map, but an honest one.
    """
    if len(anchors) < MIN_ANCHORS:
        return False, f"anchors={len(anchors)}<{MIN_ANCHORS}"
    eligible = sum(1 for ln in lines if len((ln.get("text") or "").strip()) >= 4)
    cov = len(anchors) / max(1, eligible)
    if cov < MIN_COVERAGE:
        return False, f"coverage={cov:.2f}<{MIN_COVERAGE}"
    before_zero = sum(
        1
        for ln, v in zip(lines, mapped_times(lines, anchors), strict=True)
        if v < -MAX_NEGATIVE and (ln.get("text") or "").strip()
    )
    if before_zero:
        return False, f"{before_zero} lines map before 0"
    return True, ""


def vocal_onsets(stems_dir: Path) -> list[float]:
    """Times where the isolated vocal starts after >= 0.3 s of near-silence."""
    try:
        import numpy as np
        import soundfile as sf

        y, sr = sf.read(stems_dir / "vocals.wav", dtype="float32", always_2d=True)
        mono = y.mean(axis=1)
        hop = int(sr * 0.05)
        n = len(mono) // hop
        rms = np.sqrt(np.mean(mono[: n * hop].reshape(n, hop) ** 2, axis=1))
        thr = max(0.012, float(np.percentile(rms, 85)) * 0.18)
        low = thr * 0.3  # where the voice actually starts rising, before it is "loud"
        loud = rms > thr
        onsets, quiet = [], 0
        for i in range(n):
            if loud[i]:
                if quiet >= 6:  # >= 0.3 s below the loud threshold before this frame
                    j = i
                    while j > 0 and i - j < 8 and rms[j - 1] > low:  # back up to 0.4 s
                        j -= 1
                    onsets.append(round(j * hop / sr, 2))
                quiet = 0
            else:
                quiet += 1
        return onsets
    except Exception:
        logger.warning("onset detection failed for %s", stems_dir, exc_info=True)
        return []


LEAD = 0.15  # seconds a line is shown before the voice comes in


def snap_to_onsets(lines: list[dict], onsets: list[float], tol: float = 1.5) -> tuple[list[dict], int]:
    """Move each line start to the nearest vocal onset within +-tol seconds,
    keeping order. Lines with no onset nearby keep their mapped time."""
    import bisect

    out, snapped, prev = [], 0, -1e9
    for k, ln in enumerate(lines):
        t = ln["t"]
        nxt = lines[k + 1]["t"] if k + 1 < len(lines) else t + 10
        lo, hi = max(t - tol, prev + 0.3), min(t + tol, nxt - 0.3)
        best = None
        i = bisect.bisect_left(onsets, lo)
        while i < len(onsets) and onsets[i] <= hi:
            if best is None or abs(onsets[i] - t) < abs(best - t):
                best = onsets[i]
            i += 1
        if best is not None and ln["text"].strip():
            shown = round(max(0.0, float(best) - LEAD), 2)
            out.append({**ln, "t": shown, "t_mapped": round(float(t), 2)})
            snapped += 1
            prev = float(best)
        else:
            out.append({**ln, "t": round(float(t), 2)})
            prev = float(t)
    return out, snapped


def phrase_anchors(lines: list[dict], phrases: list[dict], min_sim: float = 0.45) -> list[tuple[float, float]]:
    """LRC line -> start time of the phrase(s) that sing it.

    ASR/caption phrases are shorter than LRC lines (one line ~ 2-3 phrases), so a
    line is matched against windows of 1..3 consecutive phrases and anchored to
    the FIRST phrase of the best window. Monotonic with a bounded look-ahead, so
    a repeated chorus line pairs with the occurrence in order, not the best
    text match anywhere in the song."""
    P = [p for p in phrases if (p.get("text") or "").strip()]
    out: list[tuple[float, float]] = []
    j = 0
    for ln in lines:
        text = ln["text"].strip()
        if len(text) < 4 or j >= len(P):
            continue
        best, best_k, best_m = 0.0, -1, 0
        for k in range(j, min(len(P), j + 8)):
            for m in range(0, 3):
                if k + m >= len(P):
                    break
                cand = "".join(P[x]["text"] for x in range(k, k + m + 1))
                s = _sim(text, cand)
                # prefer the earlier, shorter window when similarity ties (+ tiny bias)
                s -= 0.01 * (k - j) + 0.005 * m
                if s > best:
                    best, best_k, best_m = s, k, m
        if best_k >= 0 and best >= min_sim:
            out.append((float(ln["t"]), float(P[best_k]["t"])))
            j = best_k + best_m + 1
    if len(out) < 3:
        return []
    import numpy as np

    offs = np.array([v - l for l, v in out])
    keep = []
    for k in range(len(out)):
        lo, hi = max(0, k - 3), min(len(out), k + 4)
        if abs(offs[k] - np.median(offs[lo:hi])) <= 3.0:
            keep.append(out[k])
    return keep


def asr_anchors(lines: list[dict], segments: list[dict]) -> list[tuple[float, float]]:
    """LRC line -> time of the ASR phrase that sings it. Timing comes from the
    actual vocal, so no lead/lag bias."""
    return phrase_anchors(lines, [{"t": s["start"], "text": s["text"]} for s in segments if s.get("text")])


def lines_from_asr(segments: list[dict]) -> list[dict]:
    return [{"t": round(float(s["start"]), 2), "text": s["text"].strip()} for s in segments if s.get("text", "").strip()]


def _from_asr(job, asr_doc: dict) -> dict | None:
    lines = lines_from_asr(asr_doc.get("segments") or [])
    if len(lines) < 4:
        return None
    return {
        "source": "asr", "lrclib_id": None, "track": job.title or "", "artist": "",
        "lines": lines, "plain": "\n".join(l["text"] for l in lines),
        "offset": 0.0, "auto_offset": 0.0, "auto_confidence": None,
        "align": {"method": "asr-direct", "anchors": len(lines), "snapped": 0, "shift": 0.0},
        "asr": "done",
    }


def realign_with_asr(job_id: str, asr_doc: dict) -> None:
    """Called when ASR finishes in the background: re-time the stored lyrics
    from the real singing (or create lyrics from ASR if none were found)."""
    from app.core.registry import get as registry_get

    job = registry_get(job_id)
    if job is None:
        return
    doc = _load(job_id)
    if doc is None or doc.get("source") in ("manual", "cleared"):
        return
    base = doc.get("lines_lrc") or (doc.get("lines") if doc.get("source") == "lrclib" else None)
    if base:
        res = align_lines(base, job, asr_doc=asr_doc)
        doc["lines_lrc"] = base
        doc["lines"] = res["lines"]
        doc["align"] = res["info"]
        doc["offset"] = 0.0
        doc["auto_offset"] = 0.0
    elif not (doc.get("lines") or doc.get("plain")) or doc.get("source") == "youtube":
        new = _from_asr(job, asr_doc)
        if new is None:
            return
        doc = new
    doc["asr"] = "done"
    _save(job_id, doc)


def align_lines(lines: list[dict], job, asr_doc: dict | None = None) -> dict:
    """Full alignment: LRC times -> video times. Returns the new lines plus
    diagnostics. Strategy, best first:
      1. ASR anchors (piecewise) from Whisper on the isolated vocal
      2. caption anchors (piecewise) when YouTube has Thai captions
      3. otherwise one global shift from the vocal/lyric envelope correlation
    then 4. snap every line to the nearest vocal onset (+-1.5 s).

    An anchor map has to clear anchor_map_ok() to be used at all; a thin or
    impossible one is recorded in info["rejected"] and we fall through to the
    next strategy rather than shipping a confident-looking wrong map."""
    import numpy as np

    stems_dir = JOBS_DIR / job.id / "stems"
    info: dict = {"method": "none", "anchors": 0, "snapped": 0, "shift": 0.0}
    mapped = lines
    vid = _video_id_of(job)
    anchors: list = []
    # 1. the real singing (Whisper on vocals.wav) -- best timing, no bias
    from app.pipeline import asr as asr_mod

    asr_doc = asr_doc or asr_mod.load(job.id)
    if asr_doc:
        anchors = asr_anchors(lines, asr_doc.get("segments") or [])
        ok, why = anchor_map_ok(lines, anchors)
        if ok:
            mapped = map_with_anchors(lines, anchors)
            info.update(method="asr", anchors=len(anchors), shift=round(float(np.median([v - l for l, v in anchors])), 2))
        elif anchors:
            info["rejected"] = f"asr:{why}"
    # 2. YouTube captions (lead the voice by ~0.9 s, fixed by the onset snap below)
    if info["method"] == "none" and vid:
        try:
            caps = youtube_captions(vid)
            anchors = phrase_anchors(lines, caps)
        except Exception as e:
            logger.info("captions for alignment unavailable (%s): %s", vid, e)
        ok, why = anchor_map_ok(lines, anchors)
        if ok:
            mapped = map_with_anchors(lines, anchors)
            info.update(method="captions", anchors=len(anchors), shift=round(float(np.median([v - l for l, v in anchors])), 2))
        elif anchors:
            info["rejected"] = f"{info.get('rejected', '')} captions:{why}".strip()
    if info["method"] == "none":
        off, conf = estimate_offset(stems_dir, lines)
        if off is not None:
            mapped = [{**ln, "t": round(max(0.0, ln["t"] + off), 2)} for ln in lines]
            info.update(method="envelope", shift=off, confidence=conf)
            if conf is not None and conf < ENVELOPE_MIN_CONFIDENCE:
                info["low_confidence"] = True
    tol = 0.6 if info["method"] == "asr" else 1.5
    snapped_lines, n_snap = snap_to_onsets(mapped, vocal_onsets(stems_dir), tol=tol)
    info["snapped"] = n_snap
    return {"lines": snapped_lines, "info": info}


def _build(cand: dict, job_id: str, source: str = "lrclib") -> dict:
    lines, plain = parse_lrc(cand.get("_synced") or "")
    if not plain:
        plain = cand.get("_plain") or ""
    doc = {
        "source": source,
        "lrclib_id": cand.get("id"),
        "track": cand.get("track") or "",
        "artist": cand.get("artist") or "",
        "lines": lines,
        "plain": plain,
        "offset": 0.0,
        "auto_offset": None,
        "vocal_onset": None,
    }
    if lines:
        job = registry_get(job_id)
        if job is not None:
            res = align_lines(lines, job)
            doc["lines_lrc"] = lines  # original LRC times, kept for re-alignment / manual edit
            doc["lines"] = res["lines"]
            doc["align"] = res["info"]
            doc["auto_offset"] = 0.0  # alignment is baked into the line times; offset = user nudge only
            doc["auto_confidence"] = res["info"].get("confidence")
    return doc


def _save(job_id: str, doc: dict) -> None:
    _lyrics_path(job_id).write_text(json.dumps(doc, ensure_ascii=False, indent=1), encoding="utf-8")


def _load(job_id: str) -> dict | None:
    p = _lyrics_path(job_id)
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


# ---------------------------------------------------------------- routes
@router.get("/lyrics/{job_id}")
async def get_lyrics(job_id: str) -> dict:
    job = _job_or_404(job_id)
    from app.pipeline import asr as asr_mod

    doc = _load(job_id)
    if doc is not None and (doc.get("lines") or doc.get("plain") or doc.get("source") == "cleared"):
        _ensure_asr(job, doc)
        return {"lyrics": _with_asr_state(job_id, doc) if doc.get("lines") or doc.get("plain") else None, "searched": True}
    if job.status != "done":
        return {"lyrics": None, "searched": False}
    cand = await asyncio.to_thread(auto_pick, job.title or "")
    if cand is not None:
        doc = await asyncio.to_thread(_build, cand, job_id)
    else:
        doc = await asyncio.to_thread(_from_captions, job)
        if doc is None:
            cached = asr_mod.load(job_id)
            if cached:
                doc = _from_asr(job, cached)
    if doc is None:
        doc = {"source": "none", "lines": [], "plain": "", "offset": 0.0}
        _save(job_id, doc)
        _ensure_asr(job, doc)
        return {"lyrics": None, "searched": True, "asr": _asr_state(job_id)}
    _save(job_id, doc)
    _ensure_asr(job, doc)
    return {"lyrics": _with_asr_state(job_id, doc), "searched": True}


def _asr_state(job_id: str) -> str:
    from app.pipeline import asr as asr_mod

    if asr_mod.load(job_id) is not None:
        return "done"
    if asr_mod.is_running(job_id):
        return "pending"
    return "available" if asr_mod.available() else "unavailable"


def _with_asr_state(job_id: str, doc: dict) -> dict:
    return {**doc, "asr": _asr_state(job_id)}


def _ensure_asr(job, doc: dict) -> None:
    """Start background transcription once per job; re-align when it lands."""
    from app.pipeline import asr as asr_mod

    if doc.get("source") in ("manual", "cleared"):
        return
    if doc.get("align", {}).get("method") in ("asr", "asr-direct"):
        return
    asr_mod.start_background(job.id, on_done=realign_with_asr)


@router.get("/lyrics/{job_id}/search")
async def search_lyrics(job_id: str, q: str = "") -> dict:
    job = _job_or_404(job_id)
    queries = [q.strip()] if q.strip() else clean_title(job.title or "")
    seen: set = set()
    out = []
    for qq in queries[:2]:
        for c in await asyncio.to_thread(lrclib_search, qq):
            if c["id"] in seen:
                continue
            seen.add(c["id"])
            out.append({k: v for k, v in c.items() if not k.startswith("_")})
    out.sort(key=lambda c: (not c["synced"], c["track"]))
    return {"query": queries[0] if queries else "", "results": out[:25]}


class LyricsBody(BaseModel):
    lrclib_id: int | None = None
    lrc: str | None = None
    offset: float | None = None
    clear: bool = False
    youtube: bool = False


@router.post("/lyrics/{job_id}")
async def set_lyrics(job_id: str, body: LyricsBody) -> dict:
    _job_or_404(job_id)
    if body.clear:
        _save(job_id, {"source": "cleared", "lines": [], "plain": "", "offset": 0.0})
        return {"lyrics": None}
    doc = _load(job_id)
    if body.youtube:
        doc = await asyncio.to_thread(_from_captions, registry_get(job_id))
        if doc is None:
            raise HTTPException(status_code=404, detail="คลิปนี้ไม่มี caption ภาษาไทยจาก YouTube")
    elif body.lrclib_id is not None:
        try:
            r = await asyncio.to_thread(_fetch_json, f"{_LRCLIB}/get/{int(body.lrclib_id)}")
        except Exception as e:
            raise HTTPException(status_code=502, detail="ดึงเนื้อเพลงจาก LRCLIB ไม่สำเร็จ") from e
        cand = {
            "id": r.get("id"), "track": r.get("trackName") or "", "artist": r.get("artistName") or "",
            "_synced": r.get("syncedLyrics") or "", "_plain": r.get("plainLyrics") or "",
        }
        doc = await asyncio.to_thread(_build, cand, job_id)
    elif body.lrc is not None:
        # Manual edit: what the user typed is already in video time (the editor is
        # pre-filled with the aligned lines). Store it verbatim -- never re-align,
        # or every edit would be shifted/snapped again and look "reverted".
        lines, plain = parse_lrc(body.lrc)
        prev = doc or {}
        doc = {
            "source": "manual",
            "lrclib_id": None,
            "track": prev.get("track") or "",
            "artist": prev.get("artist") or "",
            "lines": lines,
            "plain": plain if lines else body.lrc.strip(),
            "offset": 0.0,
            "auto_offset": 0.0,
            "auto_confidence": None,
            "align": {"method": "manual", "anchors": 0, "snapped": 0, "shift": 0.0},
        }
    if doc is None:
        raise HTTPException(status_code=404, detail="ยังไม่มีเนื้อเพลงสำหรับเพลงนี้")
    if body.offset is not None:
        doc["offset"] = round(float(body.offset), 2)
    _save(job_id, doc)
    return {"lyrics": doc if doc.get("lines") or doc.get("plain") else None}


def prefetch_for_job(job_id: str, title: str) -> None:
    """Called by the pipeline right after a karaoke job finishes so the lyrics
    (and their offset) are already on disk when the user opens the song.
    Best-effort: any failure just leaves it to the on-demand path."""
    try:
        if _lyrics_path(job_id).is_file():
            return
        from app.pipeline import asr as asr_mod

        cand = auto_pick(title or "")
        job = registry_get(job_id)
        if cand is not None:
            doc = _build(cand, job_id)
        else:
            doc = (_from_captions(job) if job is not None else None) or {"source": "none", "lines": [], "plain": "", "offset": 0.0}
        _save(job_id, doc)
        if job is not None:
            asr_mod.start_background(job_id, on_done=realign_with_asr)
    except Exception:
        logger.warning("lyrics prefetch failed for %s", job_id, exc_info=True)
