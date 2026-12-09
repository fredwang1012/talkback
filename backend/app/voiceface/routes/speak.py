"""Read any text aloud in a voice: POST /api/speak (no book involved)."""
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

from .. import deps, emotion, tts_cache, tts_lang, voices
from ..boson import BosonError


router = APIRouter()


class SpeakRequest(BaseModel):
    text: str = Field(min_length=1, max_length=400)
    voice: str
    emotion: str | None = Field(default=None, max_length=40)  # an answer sentence's feeling (#14); unknown is ignored
    language: str | None = Field(default=None, max_length=3)  # ISO 639-3 of the sentence (#135); None / 'eng' = English

    @field_validator("language")
    @classmethod
    def _documented_language(cls, v):
        if v is not None and not tts_lang.valid(v):
            raise ValueError("language must be an ISO 639-3 code of a language Higgs TTS supports")
        return v


@router.post("/api/speak", dependencies=[Depends(deps.require_access)])
async def speak(req: SpeakRequest, request: Request):
    if not voices.is_known_voice(req.voice):
        raise HTTPException(400, f"Unknown voice '{req.voice}'.")
    text = emotion.strip_tags(req.text)   # answer / recap text: it never carries its own Boson tags
    if not text:
        raise HTTPException(400, "Nothing to say.")
    tts_text = emotion.tts_input(text, emotion.valid(req.emotion))
    lang = None if tts_lang.is_english(req.language) else req.language
    if not tts_cache.is_cached(tts_text, req.voice, *([lang] if lang else [])) and not deps.tts_bucket.allow(deps.rate_key(request)):
        raise HTTPException(429, "Too many new audio requests; wait a moment.")
    try:
        out = await tts_cache.get_or_create(deps.boson, tts_text, req.voice, text, **({"language": lang} if lang else {}))
    except (BosonError, RuntimeError) as e:
        raise deps.boson_http_error(e)
    return {"voice": req.voice, **out}
