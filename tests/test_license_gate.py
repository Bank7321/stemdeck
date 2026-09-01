"""License gate resilience.

Two eras of the same underlying problem:

  1. (2026-09-01) kara-play.com's DNS zone vanished, heartbeats could never
     renew the 48h token, and the 7-day grace ran out with 3/3 trial songs
     used -- karaoke would have hard-blocked on every installed copy.
  2. (same day, corrected) kara-play.com was never deployed in the first
     place -- there is no outage to recover from, every call to it fails by
     definition. Local dev must not depend on it at all until production is
     announced as live.

`LOCAL_DEV` (default on) covers case 2: license/trial checks are decided
purely from local state, no network call is attempted. The online-enforcement
tests below (grace period, expired plan, trial gate, non-blocking heartbeat)
cover case 1 and stay relevant for when LOCAL_DEV is eventually turned off.
"""

from __future__ import annotations

import threading
import time

import pytest

from app.core import license as lic


@pytest.fixture
def online(monkeypatch):
    """Force the real online-enforcement path (LOCAL_DEV off), as it will run
    once KARA_LICENSE_LOCAL_DEV=0 is set for the production deploy."""
    monkeypatch.setattr(lic, "LOCAL_DEV", False)


def _fake_state(monkeypatch, payload: dict, *, trial_used: int = 3) -> None:
    state = {
        "key": payload["key"],
        "token": "fake.token",
        "payload": payload,
        "last_ok": 0.0,
        "trial_used": trial_used,
    }
    monkeypatch.setattr(lic, "_load", lambda: state)
    monkeypatch.setattr(lic, "_save", lambda st: None)
    # status_dict() re-verifies the stored token; accept it and hand back the
    # stored payload (signature + machine binding are covered elsewhere).
    monkeypatch.setattr(lic, "verify_token", lambda token: payload)


def _payload(**over) -> dict:
    base = {
        "key": "KARA-TEST-TEST-TEST-TEST",
        "machine_id": "irrelevant-here",
        "plan": "life",
        "plan_label": "Lifetime",
        "expires_at": None,
        "iat": time.time() - 3 * 24 * 3600,
        "exp": time.time() - 2 * 24 * 3600,  # token leash expired 2 days ago
    }
    base.update(over)
    return base


# ------------------------------------------------------------ local-dev mode (current default)
def test_local_dev_is_on_by_default():
    assert lic.LOCAL_DEV is True


def test_local_dev_always_licensed_with_no_state_at_all(monkeypatch):
    monkeypatch.setattr(lic, "_load", lambda: {})
    s = lic.status_dict()
    assert s["licensed"] is True
    assert s["reason"] == "local_dev"


def test_local_dev_can_process_allows_without_any_key(monkeypatch):
    monkeypatch.setattr(lic, "_load", lambda: {})
    allowed, s = lic.can_process()
    assert allowed is True
    assert s["licensed"] is True


def test_local_dev_never_touches_the_network(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("local dev must not attempt a network request")

    monkeypatch.setattr(lic.urllib.request, "urlopen", boom)
    monkeypatch.setattr(lic, "_load", lambda: {"key": "KARA-X", "last_ok": 0.0})
    monkeypatch.setattr(lic, "_save", lambda st: None)

    lic.can_process()
    lic.heartbeat(force=True)
    lic.activate("KARA-TEST-TEST-TEST-TEST")
    lic._sync_trial(use=True)
    # _kick_heartbeat's background thread is also a no-op in local dev, so
    # nothing is left running that could still reach urlopen after we return.
    assert lic._hb_thread is None or not lic._hb_thread.is_alive()


def test_local_dev_consume_trial_song_is_a_noop(monkeypatch):
    state = {"key": "KARA-X", "trial_used": 0}
    monkeypatch.setattr(lic, "_load", lambda: state)
    saved = []
    monkeypatch.setattr(lic, "_save", lambda st: saved.append(dict(st)))
    lic.consume_trial_song()
    assert saved == []


# ------------------------------------------------------------ online enforcement (LOCAL_DEV=0)
def test_expired_token_within_grace_still_licensed(online, monkeypatch):
    _fake_state(monkeypatch, _payload())
    s = lic.status_dict()
    assert s["licensed"] is True
    assert s["reason"] == "grace"


def test_grace_is_long_enough_to_survive_a_server_outage():
    # 7 days proved too short (one long weekend of DNS trouble + a 48h token).
    assert lic.GRACE_SECONDS >= 30 * 24 * 3600


def test_token_past_grace_is_rejected(online, monkeypatch):
    _fake_state(monkeypatch, _payload(exp=time.time() - lic.GRACE_SECONDS - 60))
    s = lic.status_dict()
    assert s["licensed"] is False
    assert s["reason"] == "token_expired"


def test_expired_plan_blocks_even_inside_token_grace(online, monkeypatch):
    # Grace extends the heartbeat leash, never the plan itself.
    _fake_state(
        monkeypatch,
        _payload(plan="year", expires_at="2020-01-01 00:00:00", exp=time.time() + 3600),
    )
    s = lic.status_dict()
    assert s["licensed"] is False
    assert s["reason"] == "expired"


def test_can_process_does_not_block_on_heartbeat(online, monkeypatch):
    """A due heartbeat with an unreachable server must not delay the caller."""
    _fake_state(monkeypatch, _payload())  # last_ok=0 -> heartbeat is due

    started = threading.Event()

    def slow_heartbeat(force: bool = False) -> dict:
        started.set()
        time.sleep(5)  # simulates a hung DNS lookup / request timeout
        return lic.status_dict()

    monkeypatch.setattr(lic, "heartbeat", slow_heartbeat)
    monkeypatch.setattr(lic, "_hb_thread", None)

    t0 = time.monotonic()
    allowed, status = lic.can_process()
    elapsed = time.monotonic() - t0

    assert allowed is True
    assert status["licensed"] is True
    assert elapsed < 1.0, f"can_process blocked for {elapsed:.1f}s on the heartbeat"
    assert started.wait(timeout=2.0), "due heartbeat was never kicked off"


def test_can_process_skips_heartbeat_when_not_due(online, monkeypatch):
    payload = _payload(exp=time.time() + 3600)
    _fake_state(monkeypatch, payload)
    state = lic._load()
    state["last_ok"] = time.time()  # fresh -> nothing due

    calls: list[bool] = []
    monkeypatch.setattr(lic, "heartbeat", lambda force=False: calls.append(True))
    monkeypatch.setattr(lic, "_hb_thread", None)

    allowed, _ = lic.can_process()
    assert allowed is True
    time.sleep(0.1)
    assert calls == []


def test_unlicensed_with_trial_left_allows(online, monkeypatch):
    _fake_state(monkeypatch, _payload(exp=time.time() - lic.GRACE_SECONDS - 60), trial_used=1)
    monkeypatch.setattr(lic, "_sync_trial", lambda use: None)  # offline
    monkeypatch.setattr(lic, "_hb_thread", None)
    monkeypatch.setattr(lic, "heartbeat", lambda force=False: None)
    allowed, s = lic.can_process()
    assert allowed is True
    assert s["trial"]["left"] == 2


def test_unlicensed_with_trial_exhausted_blocks(online, monkeypatch):
    _fake_state(monkeypatch, _payload(exp=time.time() - lic.GRACE_SECONDS - 60), trial_used=3)
    monkeypatch.setattr(lic, "_sync_trial", lambda use: None)  # offline
    monkeypatch.setattr(lic, "_hb_thread", None)
    monkeypatch.setattr(lic, "heartbeat", lambda force=False: None)
    allowed, _ = lic.can_process()
    assert allowed is False
