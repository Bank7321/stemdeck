"""POST /api/kara/party/skip -- a guest asking for the next song.

Every other playback route in party.py is host-only, decided from the client
address. This one is deliberately not, so the asserts here are as much about
what it must NOT check as what it does: a phone on the Wi-Fi has to get a 200.

What the route does not do is move the player. It raises `skip_seq`, bumps the
version so the host's long-poll returns, and stops there -- the host's own
player is what skips. These tests pin the counter and the refusals; the host
side of the handshake lives in static/kara/kara.js.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.api import party
from app.pipeline import jobqueue


class _NoopTask:
    def add_done_callback(self, _cb):
        pass

    def cancel(self):
        pass


@pytest.fixture
def client(tmp_path, monkeypatch):
    """Isolate the party state AND the file it persists to.

    party._state is a module global and party._path points into the real
    DATA_DIR, so without both of these a test run would overwrite the party
    queue of whoever is running the suite.
    """
    monkeypatch.setattr(party, "_path", tmp_path / "party.json")
    monkeypatch.setattr(
        party,
        "_state",
        {
            "on": True,
            "version": 7,
            "now": {"video_id": "aaa", "title": "เพลงที่กำลังร้อง", "by": "แบงค์"},
            "queue": [{"id": "q1", "video_id": "bbb", "title": "เพลงถัดไป", "by": "แบงค์"}],
            "host_name": "เจ้าบ้าน",
            "started_at": None,
            "skip_seq": 0,
            "skip_by": None,
        },
    )
    monkeypatch.setattr(jobqueue, "start_worker", _NoopTask)
    from app.main import app

    with TestClient(app) as c:
        yield c


SKIP = "/api/kara/party/skip"


# ─── the ask goes through ───

def test_a_guest_may_ask_for_the_next_song(client):
    """TestClient is not a local address, so this is the guest path -- the one
    /shift, /now and /move all answer with 403."""
    r = client.post(SKIP, json={"by": "แบงค์"})
    assert r.status_code == 200, r.text
    assert r.json()["skip_seq"] == 1


def test_asking_bumps_the_version_so_the_host_long_poll_returns(client):
    before = client.get("/api/kara/party/state").json()["version"]
    client.post(SKIP, json={"by": "แบงค์"})
    assert client.get("/api/kara/party/state").json()["version"] > before


def test_the_asker_is_recorded_for_the_host_toast(client):
    client.post(SKIP, json={"by": "ตั้ม"})
    assert client.get("/api/kara/party/state").json()["skip_by"] == "ตั้ม"


def test_a_long_name_is_trimmed_like_everywhere_else(client):
    client.post(SKIP, json={"by": "ก" * 80})
    assert len(client.get("/api/kara/party/state").json()["skip_by"]) == 40


def test_an_anonymous_ask_is_allowed_and_leaves_no_name(client):
    r = client.post(SKIP, json={})
    assert r.status_code == 200
    assert r.json()["skip_by"] is None


def test_two_asks_count_separately(client):
    """The host collapses a burst into one skip; the counter still has to move
    each time, or a second ask after the host acted would be swallowed."""
    client.post(SKIP, json={"by": "a"})
    r = client.post(SKIP, json={"by": "b"})
    assert r.json()["skip_seq"] == 2


# ─── refusals, so the phone can say why ───

def test_refused_when_there_is_nothing_to_move_on_to(client):
    party._state["queue"] = []
    r = client.post(SKIP, json={"by": "แบงค์"})
    assert r.status_code == 409
    assert "คิว" in r.json()["detail"]
    assert party._state["skip_seq"] == 0, "a refused ask must not raise the counter"


def test_refused_when_the_party_is_not_on(client):
    party._state["on"] = False
    r = client.post(SKIP, json={"by": "แบงค์"})
    assert r.status_code == 409
    assert party._state["skip_seq"] == 0
