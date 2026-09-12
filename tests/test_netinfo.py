"""Picking the address a guest's phone should open.

Regression tests for the party-QR bug: the address was whatever came first out
of a frozenset (party) or an alphabetical sort (settings). On a laptop with a
wired dock *and* Wi-Fi -- both handed 192.168.1.x by two different routers --
that reliably offered the network the phone was not on, and the QR just failed.
"""

from __future__ import annotations

import pytest

from app.core import netinfo


@pytest.mark.parametrize(
    "ip, ok",
    [
        ("192.168.1.132", True),
        ("10.0.0.5", True),
        ("172.16.4.2", True),
        ("172.31.255.254", True),
        ("172.32.0.1", False),  # outside the private 172.16/12 block
        ("127.0.0.1", False),  # loopback: only the host itself
        ("169.254.9.9", False),  # link-local auto-config
        ("100.111.150.112", False),  # Tailscale CGNAT -- not reachable in the room
        ("100.63.0.1", False),  # below the CGNAT block, but still public space
        ("8.8.8.8", False),  # not a private LAN address
        ("192.168.1", False),
        ("192.168.1.999", False),
        ("not.an.ip.here", False),
    ],
)
def test_is_lan_ipv4(ip, ok):
    assert netinfo.is_lan_ipv4(ip) is ok


def _fake_net(monkeypatch, pairs, wifi=None, primary=None):
    monkeypatch.setattr(netinfo, "iface_ipv4s", lambda: pairs)
    monkeypatch.setattr(netinfo, "wifi_iface", lambda: wifi)
    monkeypatch.setattr(netinfo, "default_route_ip", lambda: primary)


def test_wifi_wins_over_the_default_route(monkeypatch):
    """The exact shape of the reported bug: a wired dock holds the default
    route, but the guest is on a phone, so Wi-Fi is the address to show."""
    _fake_net(
        monkeypatch,
        [("lo0", "127.0.0.1"), ("en0", "192.168.1.132"), ("utun0", "100.111.150.112"), ("en7", "192.168.1.117")],
        wifi="en0",
        primary="192.168.1.117",
    )
    cands = netinfo.lan_candidates(8000)
    assert [c["ip"] for c in cands] == ["192.168.1.132", "192.168.1.117"]
    assert cands[0]["wifi"] is True and cands[0]["url"] == "http://192.168.1.132:8000"
    assert cands[1]["primary"] is True
    assert netinfo.best_lan_ip(8000) == "192.168.1.132"


def test_vpn_and_loopback_never_offered(monkeypatch):
    _fake_net(
        monkeypatch,
        [("lo0", "127.0.0.1"), ("utun3", "192.168.90.2"), ("tun0", "10.8.0.6"), ("en0", "192.168.1.5")],
        wifi="en0",
    )
    # utun/tun are dropped by interface name even though their IPs look private.
    assert [c["ip"] for c in netinfo.lan_candidates(80)] == ["192.168.1.5"]


def test_default_route_wins_when_wifi_is_unknown(monkeypatch):
    _fake_net(monkeypatch, [("eth1", "10.0.0.9"), ("eth0", "192.168.4.4")], wifi=None, primary="10.0.0.9")
    assert [c["ip"] for c in netinfo.lan_candidates(80)] == ["10.0.0.9", "192.168.4.4"]


def test_order_is_stable_without_any_hints(monkeypatch):
    """No Wi-Fi, no default route: still deterministic, unlike the old frozenset."""
    _fake_net(monkeypatch, [("e2", "192.168.9.9"), ("e1", "192.168.1.2")], wifi=None, primary=None)
    once = [c["ip"] for c in netinfo.lan_candidates(80)]
    assert once == ["192.168.1.2", "192.168.9.9"] == [c["ip"] for c in netinfo.lan_candidates(80)]


def test_duplicate_addresses_collapse(monkeypatch):
    _fake_net(monkeypatch, [("en0", "192.168.1.5"), ("bridge0", "192.168.1.5")], wifi="en0")
    assert len(netinfo.lan_candidates(80)) == 1


def test_falls_back_to_the_probe_when_enumeration_fails(monkeypatch):
    """Locked-down environments where ifconfig/ip aren't available."""
    _fake_net(monkeypatch, [], wifi=None, primary="192.168.7.7")
    assert [c["ip"] for c in netinfo.lan_candidates(8000)] == ["192.168.7.7"]


def test_no_usable_address_is_empty_not_an_error(monkeypatch):
    _fake_net(monkeypatch, [("lo0", "127.0.0.1")], wifi=None, primary="127.0.0.1")
    assert netinfo.lan_candidates(8000) == []
    assert netinfo.best_lan_ip(8000) is None
