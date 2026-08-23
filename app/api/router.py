from __future__ import annotations

from fastapi import APIRouter

from app.api.config import router as config_router
from app.api.events import router as events_router
from app.api.jobs import router as jobs_router
from app.api.devices import router as devices_router
from app.api.karaoke import router as kara_router
from app.api.license import router as license_router
from app.api.lyrics import router as lyrics_router
from app.api.party import router as party_router
from app.api.playlist import router as playlist_router
from app.api.qr import router as qr_router
from app.api.queue import router as queue_router
from app.api.stems import router as stems_router

router = APIRouter()
router.include_router(config_router, tags=["config"])
router.include_router(jobs_router, prefix="/jobs", tags=["jobs"])
router.include_router(events_router, tags=["events"])
router.include_router(stems_router, tags=["stems"])
router.include_router(qr_router, tags=["qr"])
router.include_router(queue_router, prefix="/queue", tags=["queue"])
router.include_router(playlist_router, prefix="/playlist", tags=["playlist"])
router.include_router(kara_router, prefix="/kara", tags=["kara"])
router.include_router(lyrics_router, prefix="/kara", tags=["kara-lyrics"])
router.include_router(license_router, prefix="/kara/license", tags=["kara-license"])
router.include_router(devices_router, prefix="/kara/devices", tags=["kara-devices"])
router.include_router(party_router, prefix="/kara/party", tags=["kara-party"])
