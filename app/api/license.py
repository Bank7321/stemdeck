"""KARA license endpoints (mounted under /api/kara/license)."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.core import license as lic

router = APIRouter(tags=["kara-license"])


@router.get("")
async def get_status() -> dict:
    return await asyncio.to_thread(lic.heartbeat)


@router.post("/refresh")
async def refresh() -> dict:
    return await asyncio.to_thread(lic.heartbeat, True)


class ActivateBody(BaseModel):
    key: str


@router.post("/activate")
async def activate(body: ActivateBody) -> dict:
    key = body.key.strip()
    if len(key) < 16:
        raise HTTPException(status_code=422, detail="กรอกคีย์ให้ครบ (KARA-XXXX-XXXX-XXXX-XXXX)")
    return await asyncio.to_thread(lic.activate, key)


@router.post("/release")
async def release() -> dict:
    return await asyncio.to_thread(lic.release)


# ---- maintenance: yt-dlp updater (YouTube changes often; this keeps the downloader current)
from app.core import updater as _upd  # noqa: E402


@router.get("/maintenance")
async def maintenance() -> dict:
    return _upd.status()


@router.post("/maintenance/update")
async def maintenance_update() -> dict:
    return await asyncio.to_thread(_upd.update_now, False)
