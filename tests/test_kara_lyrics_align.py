"""The anchor gate in front of the lyric re-timing.

Real play-testing reported "the lyrics don't match". The cause was not the words
but the clock: align_lines() accepted any anchor set of 3 or more, and
map_with_anchors() clamps at 0, so a wrong map quietly stacked the opening lines
on top of each other at t=0 and ran the rest of the song seconds early.
"""

from __future__ import annotations

from app.api.lyrics import MIN_ANCHORS, anchor_map_ok, map_with_anchors, mapped_times


def _lines(times, text="ยาวพอให้นับเป็นบรรทัด"):
    return [{"t": float(t), "text": text} for t in times]


def _good_anchors(lines, shift=4.0):
    """One anchor per line, all agreeing on a constant shift."""
    return [(ln["t"], ln["t"] + shift) for ln in lines]


# ------------------------------------------------------------------ accepting
def test_dense_consistent_anchors_are_accepted():
    lines = _lines(range(0, 100, 5))
    ok, why = anchor_map_ok(lines, _good_anchors(lines))
    assert ok, why
    assert why == ""


def test_coverage_is_measured_against_lines_worth_matching():
    """Short lines are skipped by phrase_anchors, so they must not count against
    coverage -- otherwise an interlude of "ooh"s would reject a good map."""
    sung = _lines(range(0, 50, 5))
    noise = [{"t": float(t), "text": "โอ้"} for t in range(100, 200, 5)]
    ok, why = anchor_map_ok(sung + noise, _good_anchors(sung))
    assert ok, why


# ------------------------------------------------------------------ rejecting
def test_too_few_anchors_is_rejected():
    lines = _lines(range(0, 200, 5))
    anchors = _good_anchors(lines)[: MIN_ANCHORS - 1]
    ok, why = anchor_map_ok(lines, anchors)
    assert not ok
    assert "anchors=" in why


def test_no_anchors_is_rejected():
    ok, why = anchor_map_ok(_lines(range(0, 50, 5)), [])
    assert not ok


def test_thin_coverage_over_a_long_song_is_rejected():
    """Eight anchors is past MIN_ANCHORS but still only a sliver of a 60-line
    song, and a piecewise map extrapolates wildly from that little."""
    lines = _lines(range(0, 300, 5))
    ok, why = anchor_map_ok(lines, _good_anchors(lines)[:8])
    assert not ok
    assert "coverage=" in why


def test_a_map_that_runs_before_zero_is_rejected():
    """The regression: a -45 s shift means the anchors cannot be describing this
    recording, however neatly they agree with each other."""
    lines = _lines(range(20, 170, 5))
    anchors = [(ln["t"], ln["t"] - 45.7) for ln in lines]
    ok, why = anchor_map_ok(lines, anchors)
    assert not ok
    assert "before 0" in why


def test_a_small_negative_excursion_is_tolerated():
    """A line landing a hair before 0 is rounding, not a broken map."""
    lines = _lines(range(1, 60, 2))
    anchors = [(ln["t"], ln["t"] - 1.4) for ln in lines]
    ok, why = anchor_map_ok(lines, anchors)
    assert ok, why


# ------------------------------------------------------- clamping vs. evidence
def test_mapped_times_keeps_negatives_that_map_with_anchors_clamps():
    """anchor_map_ok() can only see a bad map because mapped_times() does not
    hide it; map_with_anchors() is what makes the times playable."""
    lines = _lines([10.0, 20.0, 30.0])
    anchors = [(ln["t"], ln["t"] - 25.0) for ln in lines]
    raw = mapped_times(lines, anchors)
    assert raw[0] < 0 and raw[1] < 0
    clamped = [ln["t"] for ln in map_with_anchors(lines, anchors)]
    assert clamped[:2] == [0.0, 0.0]


def test_the_shipped_regression_no_longer_passes_the_gate():
    """The shape of the song that failed in testing: 41 lyric lines, 3 anchors
    and a -45.7 s shift, which clamped the opening lines on top of each other at
    0 (seven of them in the real job, once the onset snap pulled one more down)."""
    lines = _lines([19.25, 26.5, 33.6, 36.28, 39.4, 43.13, 46.63, 48.93] + list(range(55, 220, 5)))
    # All three anchors sit late in the song, so every opening line falls into
    # map_with_anchors()'s "before the first anchor" branch and takes the raw
    # -45.7 s shift on the chin.
    anchors = [(100.0, 54.3), (150.0, 104.3), (200.0, 154.3)]
    clamped = [ln["t"] for ln in map_with_anchors(lines, anchors)]
    assert clamped.count(0.0) >= 6, "precondition: the old code stacked these lines"
    ok, why = anchor_map_ok(lines, anchors)
    assert not ok, "a 3-anchor map must no longer re-time the lyrics"
