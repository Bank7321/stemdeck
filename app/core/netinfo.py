"""Which address should a guest's phone actually type in?

The party QR used to be whatever address happened to come first out of a
`frozenset` (party) or an alphabetical sort (settings) -- no detection at all.
On a machine with more than one network that picks the wrong one about as
often as not: a USB ethernet dock and Wi-Fi are frequently *both* 192.168.1.x
(two routers, same default subnet), so the alphabetically-first address can be
on a network the phone cannot reach.

There is no way to be certain which network a guest is on, so this module does
two things instead: rank the candidates by how likely they are to be the right
one, and hand the UI the whole list so the host can switch when the first pick
does not work.

Ranking, best first:
  1. Wi-Fi  -- guests are on phones, phones are on Wi-Fi.
  2. The interface holding the default route (the router this machine uses).
  3. Everything else, stable-sorted by address.
VPN/tunnel interfaces and Tailscale's CGNAT range are dropped entirely: they
are routable only for the VPN's own members, never for a guest in the room.
"""

from __future__ import annotations

import logging
import re
import socket
import subprocess
import sys

_log = logging.getLogger("stemdeck.netinfo")

# Interfaces that are never the LAN a guest in the room is on.
_VPN_IFACE_RE = re.compile(r"^(utun|tun|tap|ppp|wg|ipsec|gpd|zt|ham)\d*", re.I)


def _is_cgnat(ip: str) -> bool:
    """100.64.0.0/10 -- carrier-grade NAT, which Tailscale hands out."""
    try:
        a, b = (int(x) for x in ip.split(".")[:2])
    except ValueError:
        return False
    return a == 100 and 64 <= b <= 127


def is_lan_ipv4(ip: str) -> bool:
    """A private IPv4 another device on the same network could reach."""
    parts = ip.split(".")
    if len(parts) != 4 or not all(p.isdigit() and 0 <= int(p) <= 255 for p in parts):
        return False
    a, b = int(parts[0]), int(parts[1])
    if a == 127 or (a == 169 and b == 254) or _is_cgnat(ip):
        return False
    return a == 10 or (a == 192 and b == 168) or (a == 172 and 16 <= b <= 31)


def _run(cmd: list[str], timeout: float = 4) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        _log.debug("command failed: %s", " ".join(cmd), exc_info=True)
        return ""


def iface_ipv4s() -> list[tuple[str, str]]:
    """[(interface, ipv4)] for every interface this machine has."""
    out: list[tuple[str, str]] = []
    if sys.platform == "win32":
        # `ipconfig` groups addresses under an adapter heading.
        iface = ""
        for line in _run(["ipconfig"]).splitlines():
            if line.strip() and not line.startswith(" "):
                iface = line.strip().rstrip(":")
            m = re.search(r"IPv4 Address[^:]*:\s*([0-9.]+)", line)
            if m:
                out.append((iface, m.group(1)))
        return out
    # Linux first (iproute2 is the modern default), then macOS/BSD ifconfig.
    for line in _run(["ip", "-4", "-o", "addr", "show"]).splitlines():
        m = re.match(r"\d+:\s+(\S+)\s+inet\s+([0-9.]+)", line)
        if m:
            out.append((m.group(1), m.group(2)))
    if out:
        return out
    iface = ""
    for line in _run(["ifconfig", "-a"]).splitlines():
        if line and not line[0].isspace():
            iface = line.split(":", 1)[0]
        m = re.search(r"^\s+inet\s+([0-9.]+)", line)
        if m:
            out.append((iface, m.group(1)))
    return out


def default_route_ip() -> str | None:
    """The address of the interface carrying the default route.

    Opening a UDP socket to a public address sends nothing, but it makes the
    kernel pick a source address the same way real traffic would.
    """
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
        finally:
            s.close()
    except Exception:
        _log.debug("default route probe failed", exc_info=True)
        return None


def wifi_iface() -> str | None:
    """The Wi-Fi interface name, where the OS will tell us."""
    if sys.platform == "darwin":
        # networksetup prints "(Hardware Port: Wi-Fi, Device: en0)".
        m = re.search(r"Hardware Port:\s*Wi-?Fi,\s*Device:\s*(\S+?)\)", _run(["networksetup", "-listnetworkserviceorder"]))
        return m.group(1) if m else None
    if sys.platform.startswith("linux"):
        for line in _run(["ip", "-o", "link", "show"]).splitlines():
            m = re.match(r"\d+:\s+(wl\S*?):", line)  # wlan0, wlp3s0, ...
            if m:
                return m.group(1)
    return None


def lan_candidates(port: int) -> list[dict]:
    """Addresses a guest could use, best guess first.

    Each entry: {ip, iface, url, wifi, primary}. `wifi`/`primary` are what the
    ranking was based on, so the UI can say *why* it suggests one.
    """
    pairs = [(i, ip) for i, ip in iface_ipv4s() if is_lan_ipv4(ip) and not _VPN_IFACE_RE.match(i)]
    if not pairs:  # enumeration unavailable (locked-down container, odd OS)
        probe = default_route_ip()
        pairs = [("", probe)] if probe and is_lan_ipv4(probe) else []
    wifi, primary = wifi_iface(), default_route_ip()
    seen: set[str] = set()
    cands: list[dict] = []
    for iface, ip in pairs:
        if ip in seen:
            continue
        seen.add(ip)
        cands.append({
            "ip": ip,
            "iface": iface,
            "url": f"http://{ip}:{port}",
            "wifi": bool(wifi and iface == wifi),
            "primary": ip == primary,
        })
    # Wi-Fi beats the default route, which beats anything else; ties by address
    # so the order never changes between calls for no reason.
    cands.sort(key=lambda c: (not c["wifi"], not c["primary"], c["ip"]))
    return cands


def best_lan_ip(port: int = 0) -> str | None:
    c = lan_candidates(port or 80)
    return c[0]["ip"] if c else None
