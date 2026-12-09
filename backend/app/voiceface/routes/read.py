"""Read any text aloud, with no book: POST /api/read/chunks cuts it into pieces (free), POST /api/read/audio voices one
piece. The caller fetches audio piece by piece, so it pays only for what is played and can skip or seek."""
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

from .. import deps, readaloud, tts_cache, tts_lang, voices
from ..boson import BosonError


router = APIRouter()

MAX_TEXT = 50_000    # characters per /api/read/chunks call
MAX_PIECE = 400      # characters per /api/read/audio call (a chunk is at most 280; same cap as /api/speak)


def _documented_language(v: str | None) -> str | None:
    if v is not None and not tts_lang.valid(v):
        raise ValueError("language must be an ISO 639-3 code of a language Higgs TTS supports")
    return v


class ReadChunksRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT)
    language: str | None = Field(default=None, max_length=3)  # ISO 639-3; None / 'eng' = English

    _lang = field_validator("language")(classmethod(lambda cls, v: _documented_language(v)))


class ReadAudioRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_PIECE)
    voice: str
    language: str | None = Field(default=None, max_length=3)
    speed: Literal["very_slow", "slow", "fast", "very_fast"] | None = None  # Boson speed tag; its own cache entry

    _lang = field_validator("language")(classmethod(lambda cls, v: _documented_language(v)))


@router.post("/api/read/chunks", dependencies=[Depends(deps.require_access)])
def read_chunks(req: ReadChunksRequest, request: Request):
    """The text as pieces to read one after another: `start` / `end` are offsets into the text sent, `text` is that
    slice. No Boson call. (A plain `def`: the cutting runs in the thread pool, off the event loop.)"""
    if not deps.read_bucket.allow(deps.rate_key(request)):
        raise HTTPException(429, "Too many texts at once; wait a moment.")
    spans = readaloud.chunk_text(req.text, req.language)
    return {"language": req.language or "eng",
            "chunks": [{"index": i, "start": s, "end": e, "text": req.text[s:e]} for i, (s, e) in enumerate(spans)]}


@router.post("/api/read/audio", dependencies=[Depends(deps.require_access)])
async def read_audio(req: ReadAudioRequest, request: Request):
    """Audio for one piece, with word timings as offsets into the text sent (None for a language without them: the
    caller highlights the whole piece). Cached pieces are free; a miss counts against the TTS limit."""
    if not voices.is_known_voice(req.voice):
        raise HTTPException(400, f"Unknown voice '{req.voice}'.")
    lang = None if tts_lang.is_english(req.language) else req.language
    tts_text = readaloud.tts_input(req.text, lang, req.speed)
    if not tts_text:
        raise HTTPException(400, "Nothing to say.")
    extra = {"language": lang} if lang else {}
    if not tts_cache.is_cached(tts_text, req.voice, **extra) and not deps.tts_bucket.allow(deps.rate_key(request)):
        raise HTTPException(429, "Too many new audio requests; wait a moment.")
    try:
        # timed against the text as sent (tags blanked in place), whichever caller's text first made the clip
        out = await tts_cache.get_or_create(deps.boson, tts_text, req.voice, readaloud.timing_text(req.text),
                                            realign=True, **extra)
    except (BosonError, RuntimeError) as e:
        raise deps.boson_http_error(e)
    return {"voice": req.voice, **out}
