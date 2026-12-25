"""Custom voice registration. Boson requires the user to own the right to clone the voice, so consent is mandatory."""
import io
import json
import wave

from .. import users
from ..config import settings

PRESET_VOICES = frozenset({"default", "chloe", "eleanor", "jake", "marcus", "nora", "oliver"})
MAX_BYTES = 10 * 1024 * 1024
MIN_SECONDS = 3.0


class VoiceInputError(ValueError):
    pass


def wav_seconds(audio: bytes) -> float | None:
    """Duration of a WAV clip, or None for other containers (those are validated by Boson itself)."""
    try:
        with wave.open(io.BytesIO(audio)) as w:
            return w.getnframes() / float(w.getframerate())
    except (wave.Error, EOFError):
        return None


def validate_clone_request(audio: bytes, transcript: str, name: str, consent: str) -> None:
    if consent.strip().lower() != "true":
        raise VoiceInputError("Consent is required: confirm this is your voice or you have permission to clone it.")
    if not transcript.strip():
        raise VoiceInputError("A transcript of the recording is required.")
    if not name.strip():
        raise VoiceInputError("Give the voice a name.")
    if len(audio) > MAX_BYTES:
        raise VoiceInputError("The recording is larger than 10 MB.")
    seconds = wav_seconds(audio)
    if seconds is not None and seconds < MIN_SECONDS:
        raise VoiceInputError(f"The recording is {seconds:.1f} s long; it must be at least {MIN_SECONDS:.0f} s.")


def _store():
    return users.voices_json()


def load_voices() -> dict[str, str]:
    p = _store()
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}


def save_voice(name: str, voice_id: str) -> None:
    voices = load_voices()
    voices[name] = voice_id
    _store().parent.mkdir(parents=True, exist_ok=True)
    _store().write_text(json.dumps(voices, indent=1), encoding="utf-8")


def free_name(name: str, voice_id: str) -> str:
    """`name`, or "name (2)", "name (3)"... when another voice already has it: the list is name -> voice id, so saving
    under a taken name would drop the other voice, which then could be neither used nor deleted at Boson."""
    voices, out, n = load_voices(), name, 1
    while voices.get(out, voice_id) != voice_id:
        n += 1
        out = f"{name} ({n})"
    return out


def is_cloned_voice(voice_id: str) -> bool:
    return voice_id in load_voices().values()


def remove_voice(voice_id: str) -> bool:
    """Drop every saved name that points at this voice id (atomic write). False when it was not saved."""
    voices = load_voices()
    kept = {n: v for n, v in voices.items() if v != voice_id}
    if len(kept) == len(voices):
        return False
    p = _store()
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps(kept, indent=1), encoding="utf-8")
    tmp.replace(p)
    return True


def is_known_voice(voice: str) -> bool:
    """Presets or voices this server registered. Anything else would let a caller mint unlimited cache entries."""
    return voice in PRESET_VOICES or voice in load_voices().values()


PREVIEW_TEXT = "Hello! This is how I sound reading your book. Does this voice feel right?"


def can_see_account_voices(ident: users.Identity | None = None) -> bool:
    """The Boson account behind this server is shared by every visitor of a PER_USER deploy: only the owner (or a
    local run, where there is one user) may list or import its voices."""
    ident = ident or users.current()
    return not ident.ns or ident.is_owner
