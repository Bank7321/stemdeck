"""KARA: audio device panel (macOS).

Speakers/mics -- including Bluetooth ones -- are system devices; a web view
cannot pick them per-app (WKWebView has no setSinkId), so the app switches the
*system default* output/input instead, which is what the YouTube player, the
karaoke engine and the mic all follow. Pairing itself stays in macOS Settings
(we open that pane); connecting/disconnecting already-paired devices works
from here.

Tools (Homebrew): SwitchAudioSource (switchaudio-osx), blueutil.
Mounted under /api/kara/devices.
"""

from __future__ import annotations

import asyncio
import json
import logging
import platform
import shutil
import subprocess

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

router = APIRouter(tags=["kara-devices"])
logger = logging.getLogger("stemdeck.kara.devices")

_SEARCH = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]


def _tool(name: str) -> str | None:
    p = shutil.which(name)
    if p:
        return p
    for d in _SEARCH:
        cand = f"{d}/{name}"
        if shutil.os.path.isfile(cand):
            return cand
    return None


def _run(cmd: list[str], timeout: float = 15) -> tuple[int, str, str]:
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout, r.stderr
    except Exception as e:
        return 1, "", str(e)


def _audio_devices(kind: str) -> list[dict]:
    sas = _tool("SwitchAudioSource")
    if not sas:
        return []
    rc, out, _ = _run([sas, "-a", "-t", kind, "-f", "json"])
    devices = []
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            d = json.loads(line)
            devices.append({"id": d.get("id"), "uid": d.get("uid"), "name": d.get("name")})
        except json.JSONDecodeError:
            continue
    rc, cur, _ = _run([sas, "-c", "-t", kind])
    cur = cur.strip()
    for d in devices:
        d["current"] = d["name"] == cur
    return devices


def _bluetooth() -> dict:
    bu = _tool("blueutil")
    if not bu:
        return {"available": False, "reason": "blueutil not installed", "devices": []}
    rc, out, err = _run([bu, "--paired", "--format", "json"])
    if rc != 0:
        reason = "ต้องอนุญาต Bluetooth ให้ KARA Play ใน System Settings › Privacy & Security › Bluetooth" if "access" in err.lower() or "abort" in err.lower() else err.strip()[:200]
        return {"available": False, "reason": reason, "devices": []}
    try:
        items = json.loads(out or "[]")
    except json.JSONDecodeError:
        items = []
    rc, pw, _ = _run([bu, "--power"])
    devices = []
    for d in items:
        devices.append(
            {
                "address": d.get("address"),
                "name": d.get("name") or d.get("address"),
                "connected": bool(d.get("connected")),
                "paired": bool(d.get("paired", True)),
                "audio": any(k in (d.get("name") or "").lower() for k in ("speaker", "airpods", "buds", "head", "sound", "audio", "jbl", "bose", "sony", "marshall", "harman", "mic", "ลำโพง", "หูฟัง")) or True,
            }
        )
    return {"available": True, "power": pw.strip() == "1", "devices": devices}


def snapshot() -> dict:
    if platform.system() != "Darwin":
        return {"supported": False, "reason": "รองรับเฉพาะ macOS ในตอนนี้", "outputs": [], "inputs": [], "bluetooth": {"available": False, "devices": []}}
    return {
        "supported": True,
        "tools": {"switchaudio": bool(_tool("SwitchAudioSource")), "blueutil": bool(_tool("blueutil"))},
        "outputs": _audio_devices("output"),
        "inputs": _audio_devices("input"),
        "bluetooth": _bluetooth(),
    }


@router.get("")
async def get_devices() -> dict:
    return await asyncio.to_thread(snapshot)


class UidBody(BaseModel):
    uid: str


@router.post("/output")
async def set_output(body: UidBody) -> dict:
    sas = _tool("SwitchAudioSource")
    if not sas:
        raise HTTPException(status_code=501, detail="ยังไม่ได้ติดตั้ง SwitchAudioSource (brew install switchaudio-osx)")
    rc, out, err = await asyncio.to_thread(_run, [sas, "-t", "output", "-u", body.uid])
    if rc != 0:
        raise HTTPException(status_code=500, detail=(err or out).strip()[:200] or "เปลี่ยนอุปกรณ์ไม่สำเร็จ")
    return await asyncio.to_thread(snapshot)


@router.post("/input")
async def set_input(body: UidBody) -> dict:
    sas = _tool("SwitchAudioSource")
    if not sas:
        raise HTTPException(status_code=501, detail="ยังไม่ได้ติดตั้ง SwitchAudioSource")
    rc, out, err = await asyncio.to_thread(_run, [sas, "-t", "input", "-u", body.uid])
    if rc != 0:
        raise HTTPException(status_code=500, detail=(err or out).strip()[:200] or "เปลี่ยนอุปกรณ์ไม่สำเร็จ")
    return await asyncio.to_thread(snapshot)


class AddrBody(BaseModel):
    address: str


@router.post("/bluetooth/connect")
async def bt_connect(body: AddrBody) -> dict:
    bu = _tool("blueutil")
    if not bu:
        raise HTTPException(status_code=501, detail="ยังไม่ได้ติดตั้ง blueutil (brew install blueutil)")
    rc, out, err = await asyncio.to_thread(_run, [bu, "--connect", body.address], 30)
    if rc != 0:
        raise HTTPException(status_code=500, detail=(err or out).strip()[:200] or "เชื่อมต่อไม่สำเร็จ (เปิดอุปกรณ์แล้วลองใหม่)")
    await asyncio.sleep(1.5)  # let CoreAudio register the new device
    return await asyncio.to_thread(snapshot)


@router.post("/bluetooth/disconnect")
async def bt_disconnect(body: AddrBody) -> dict:
    bu = _tool("blueutil")
    if not bu:
        raise HTTPException(status_code=501, detail="ยังไม่ได้ติดตั้ง blueutil")
    rc, out, err = await asyncio.to_thread(_run, [bu, "--disconnect", body.address], 30)
    if rc != 0:
        raise HTTPException(status_code=500, detail=(err or out).strip()[:200] or "ตัดการเชื่อมต่อไม่สำเร็จ")
    return await asyncio.to_thread(snapshot)


@router.post("/bluetooth/power")
async def bt_power(body: dict) -> dict:
    bu = _tool("blueutil")
    if not bu:
        raise HTTPException(status_code=501, detail="ยังไม่ได้ติดตั้ง blueutil")
    await asyncio.to_thread(_run, [bu, "--power", "1" if body.get("on", True) else "0"])
    return await asyncio.to_thread(snapshot)


@router.post("/open-settings")
async def open_settings() -> dict:
    # Pairing a new device is done by macOS; jump straight to that pane.
    await asyncio.to_thread(_run, ["open", "x-apple.systempreferences:com.apple.BluetoothSettings"])
    return {"ok": True}


@router.post("/open-sound-settings")
async def open_sound_settings() -> dict:
    await asyncio.to_thread(_run, ["open", "x-apple.systempreferences:com.apple.Sound-Settings.extension"])
    return {"ok": True}
