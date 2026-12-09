"""The voice and face layer as an app of its own, with no books (docs/VOICE-AND-FACE.md):

    uv run uvicorn app.voiceface.standalone:create_app --factory --port 8000

Read any text aloud with word timings, mint Realtime keys, lip-sync a face, keep voices and faces, live faces. Only
BOSON_API_KEY is needed. Talkback itself does not use this module: app.main mounts the same routers next to the book
routes. Nothing is built at import time."""
from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from .. import users
from ..config import settings
from . import deps
from .routes import avatar, clip, faces, live, read, realtime, speak, voices

# FastAPI matches in order; inside the voices router /api/voices/account already comes before /api/voices/{voice_id}.
ROUTERS = (realtime, speak, read, avatar, voices, live, faces, clip)


def create_app() -> FastAPI:
    if settings.per_user:
        # app.main serves each account only its own faces and lip-sync clips; the plain folders below would not
        raise RuntimeError("The standalone voice and face app has no per-account media: run app.main with PER_USER, "
                           "or unset PER_USER.")
    app = FastAPI(title="Talkback voice and face", dependencies=[Depends(users.bind_identity)])
    app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origin_list, allow_methods=["*"],
                       allow_headers=["*"])

    @app.get("/api/health")
    def health():
        return {"ok": True, "boson_key_set": bool(settings.boson_api_key),
                "access_required": bool(settings.access_token), "live_faces": settings.live_avatar_enabled}

    tts = settings.data_dir / "cache" / "tts"
    tts.mkdir(parents=True, exist_ok=True)
    app.mount("/media/tts", StaticFiles(directory=tts), name="media")              # audio_url of a spoken piece
    deps._lipsync_dir().mkdir(parents=True, exist_ok=True)
    app.mount("/media/avatar", StaticFiles(directory=deps._lipsync_dir()), name="lipsync")   # video_url of a clip
    app.mount("/portraits", StaticFiles(directory=settings.data_dir / "portraits", check_dir=False), name="portraits")

    for routes in ROUTERS:
        app.include_router(routes.router)
    return app
