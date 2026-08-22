"""Pure-Python Ed25519 signature *verification* (RFC 8032).

Used to check license activation tokens signed by the KARA license server.
Only verification lives in the app; the private key never leaves the server.
Slow (~10 ms per verify) but dependency-free, which matters for the bundled
runtime. Adapted from the public-domain reference implementation.
"""

from __future__ import annotations

import hashlib

_Q = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493


def _inv(x: int) -> int:
    return pow(x, _Q - 2, _Q)


_D = (-121665 * _inv(121666)) % _Q
_I = pow(2, (_Q - 1) // 4, _Q)


def _xrecover(y: int) -> int:
    xx = (y * y - 1) * _inv(_D * y * y + 1)
    x = pow(xx, (_Q + 3) // 8, _Q)
    if (x * x - xx) % _Q != 0:
        x = (x * _I) % _Q
    if x % 2 != 0:
        x = _Q - x
    return x


_BY = (4 * _inv(5)) % _Q
_BX = _xrecover(_BY)
_B = (_BX, _BY, 1, (_BX * _BY) % _Q)


def _edwards_add(p, q):
    x1, y1, z1, t1 = p
    x2, y2, z2, t2 = q
    a = ((y1 - x1) * (y2 - x2)) % _Q
    b = ((y1 + x1) * (y2 + x2)) % _Q
    c = (t1 * 2 * _D * t2) % _Q
    dd = (z1 * 2 * z2) % _Q
    e, f, g, h = b - a, dd - c, dd + c, b + a
    return ((e * f) % _Q, (g * h) % _Q, (f * g) % _Q, (e * h) % _Q)


def _edwards_double(p):
    x1, y1, z1, _ = p
    a = (x1 * x1) % _Q
    b = (y1 * y1) % _Q
    c = (2 * z1 * z1) % _Q
    e = ((x1 + y1) * (x1 + y1) - a - b) % _Q
    g = -a + b
    f = g - c
    h = -a - b
    return ((e * f) % _Q, (g * h) % _Q, (f * g) % _Q, (e * h) % _Q)


def _scalarmult(p, e: int):
    if e == 0:
        return (0, 1, 1, 0)
    q = _scalarmult(p, e // 2)
    q = _edwards_double(q)
    if e & 1:
        q = _edwards_add(q, p)
    return q


def _decodepoint(s: bytes):
    y = int.from_bytes(s, "little") & ((1 << 255) - 1)
    x = _xrecover(y)
    if x & 1 != (s[31] >> 7):
        x = _Q - x
    p = (x, y, 1, (x * y) % _Q)
    if not _isoncurve(p):
        raise ValueError("point not on curve")
    return p


def _isoncurve(p) -> bool:
    x, y, z, t = p
    return (
        z % _Q != 0
        and (x * y) % _Q == (z * t) % _Q
        and (y * y - x * x - z * z - _D * t * t) % _Q == 0
    )


def _encodepoint(p) -> bytes:
    x, y, z, _ = p
    zi = _inv(z)
    x = (x * zi) % _Q
    y = (y * zi) % _Q
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _hint(m: bytes) -> int:
    return int.from_bytes(hashlib.sha512(m).digest(), "little")


def verify(public_key: bytes, message: bytes, signature: bytes) -> bool:
    """True iff `signature` (64 bytes) is a valid Ed25519 signature of `message`
    under `public_key` (32 bytes). Never raises on bad input."""
    try:
        if len(signature) != 64 or len(public_key) != 32:
            return False
        r = _decodepoint(signature[:32])
        a = _decodepoint(public_key)
        s = int.from_bytes(signature[32:], "little")
        if s >= _L:
            return False
        h = _hint(signature[:32] + public_key + message) % _L
        left = _scalarmult(_B, s)
        right = _edwards_add(r, _scalarmult(a, h))
        return _encodepoint(left) == _encodepoint(right)
    except Exception:
        return False
