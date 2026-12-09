"""Boson TTS proxy with a disk cache, plus alignment of word timestamps to paragraph character offsets."""
import asyncio
import base64
import hashlib
import json
import re
from pathlib import Path

from .boson import BosonClient
from ..config import settings
from .delivery import strip_tag_residue
from .. import usage
from . import tts_lang
from .textnorm import normalize_for_tts

MODEL = "higgs-tts-3"
FORMAT = "mp3"
_TAG = re.compile(r"<\|[^|]*\|>")
_locks: dict[str, asyncio.Lock] = {}


def cache_key(tts_text: str, voice: str, *, timestamps: bool = True, fmt: str = FORMAT, model: str = MODEL,
              language: str | None = None) -> str:
    """Stable across runs: any change to text, voice, format or flags yields a new audio file. English (no language,
    or 'eng') keeps the key it always had; another language adds itself and its request mode to the key."""
    parts = [model, tts_text, voice, fmt, timestamps]
    if not tts_lang.is_english(language):
        parts += [language, tts_lang.has_timestamps(language)]
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode()).hexdigest()


def _norm(word: str) -> str:
    return re.sub(r"[\W_]+", "", word.lower())


def _spoken_tokens(plain: str, inline: list[tuple[int, int, str]] = ()) -> list[tuple[str, int, int]]:
    """(normalized spoken piece, char_start, char_end) for each word of the paragraph text.
    A token such as '1888' expands to several spoken pieces that all map to the same character span; so does each
    word of an inline formula's reading (`inline`: (start, end, spoken) offsets into `plain`)."""
    out = []
    pos = 0
    for a, b, spoken in sorted(inline) + [(len(plain), len(plain), "")]:
        for m in re.finditer(r"[^\s—]+", plain[pos:a]):
            said = normalize_for_tts(m.group())
            pieces = [p for p in (_norm(x) for x in re.split(r"[\s-]+", said)) if p] or [_norm(m.group())]
            out += [(p, pos + m.start(), pos + m.end()) for p in pieces]
        out += [(p, a, b) for p in (_norm(x) for x in re.split(r"[\s-]+", normalize_for_tts(spoken))) if p]
        pos = max(pos, b)
    return out


def align_timestamps(words: list[dict] | None, plain: str,
                     inline: list[tuple[int, int, str]] = ()) -> list[dict] | None:
    """Map Boson word timestamps onto offsets in `plain` (the paragraph slice the chunk covers).

    Returns [{start, end, char_start, char_end}] (seconds, offsets into `plain`), or None when there is nothing to
    align (null/empty timestamps), in which case the frontend highlights the whole chunk. `inline` lists the inline
    formulas read out in place of their text (see ttschunks.inline_spans)."""
    if not words:
        return None
    tokens = _spoken_tokens(plain, inline)
    if not tokens:
        return None
    result, cur = [], 0
    for w in words:
        text = w.get("word", w.get("text")) or ""  # Boson now sends text/start_ms/end_ms; older replies word/start/end
        if _TAG.fullmatch(text.strip()) or not _norm(text):
            continue  # delivery tags and bare punctuation are not words
        target = _norm(strip_tag_residue(_TAG.sub("", text)))
        if not target:
            continue  # nothing but tag residue (e.g. 'stylewhispering')
        matched = None
        for j in range(cur, min(cur + 4, len(tokens))):
            joined = ""
            for n in range(j, min(j + 3, len(tokens))):  # a timestamp word may span several spoken pieces
                joined += tokens[n][0]
                if joined == target or (len(target) > 3 and (joined.startswith(target) or target.startswith(joined)) and len(joined) >= 3):
                    matched = (j, n)
                    break
            if matched:
                break
        if matched:
            j, n = matched
            cs, ce = tokens[j][1], tokens[n][2]
            cur = n + 1
        else:  # could not match: keep the previous token's span so highlighting never jumps backwards
            k = min(max(cur - 1, 0), len(tokens) - 1)
            cs, ce = tokens[k][1], tokens[k][2]
        start = float(w["start"]) if "start" in w else float(w["start_ms"]) / 1000
        end = float(w["end"]) if "end" in w else float(w["end_ms"]) / 1000
        result.append({"start": start, "end": end, "char_start": cs, "char_end": ce})
    return result or None


def _paths(key: str) -> tuple[Path, Path]:
    d = settings.data_dir / "cache" / "tts"
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{key}.{FORMAT}", d / f"{key}.json"


def is_cached(tts_text: str, voice: str, language: str | None = None) -> bool:
    audio_path, meta_path = _paths(cache_key(tts_text, voice, language=language))
    return audio_path.exists() and meta_path.exists()


def _timed_for(plain: str, inline: list[tuple[int, int, str]] = ()) -> str:
    """Names the text a cache entry's timestamps were matched against (their offsets index that text)."""
    return hashlib.sha256(json.dumps([plain, sorted(inline)], ensure_ascii=False).encode()).hexdigest()[:16]


async def get_or_create(client: BosonClient, tts_text: str, voice: str, plain: str,
                        inline: list[tuple[int, int, str]] = (), language: str | None = None, *,
                        realign: bool = False) -> dict:
    """Return {audio_url, timestamps, cached}. Concurrent requests for the same chunk share one Boson call.

    The clip is keyed by what Boson reads (`tts_text`), but the timestamps are offsets into `plain`, and different
    texts can read the same ("1888" / "eighteen eighty-eight", other white space). So an entry records which text it
    was timed for, and a caller with another text has the stored Boson timestamps matched to its own. An entry from
    before that record is served as stored, unless the caller asks to `realign` (read-aloud, whose text is the
    caller's own).

    `language` (ISO 639-3) is for answers in another language. Boson has word timestamps for English, Chinese and
    Spanish only, and timestamps switch normalization off, so any other language is requested without timestamps and
    with normalization on (the reply is then raw audio, and the caption highlights the whole sentence)."""
    stamped = tts_lang.has_timestamps(language)
    key = cache_key(tts_text, voice, language=language)
    audio_path, meta_path = _paths(key)
    lock = _locks.setdefault(key, asyncio.Lock())
    async with lock:
        if audio_path.exists() and meta_path.exists():
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            stamps, timed_for = meta["timestamps"], meta.get("plain")
            if meta.get("raw") and timed_for != _timed_for(plain, inline) and (timed_for is not None or realign):
                stamps = align_timestamps(meta["raw"], plain, inline)
            return {"audio_url": f"/media/tts/{key}.{FORMAT}", "timestamps": stamps, "cached": True}
        extra = {} if tts_lang.is_english(language) else {"language": language}
        if not stamped:
            extra["normalize"] = True
        resp = await client.create_speech(tts_text, voice, timestamps=stamped, response_format=FORMAT, **extra)
        usage.record("boson_tts", MODEL, chars=len(tts_text))  # cache miss = real billable Boson call
        if stamped:
            data = resp.json()
            audio_path.write_bytes(base64.b64decode(data["audio"]))  # the envelope holds base64 audio, not raw bytes
            raw = data.get("timestamps")
        else:
            audio_path.write_bytes(resp.content)  # no timestamps: the body is the audio itself
            raw = None
        aligned = align_timestamps(raw, plain, inline)
        meta_path.write_text(json.dumps({"timestamps": aligned, "raw": raw, "plain": _timed_for(plain, inline)}),
                             encoding="utf-8")
    return {"audio_url": f"/media/tts/{key}.{FORMAT}", "timestamps": aligned, "cached": False}


def all_cached(tts_texts: list[str], voice: str, language: str | None = None) -> bool:
    return all(is_cached(t, voice, language) for t in tts_texts)


async def get_or_create_joined(client: BosonClient, tts_texts: list[str], voice: str, plain: str,
                               language: str | None = None) -> dict:
    """Like get_or_create for text that needed several TTS inputs (a translated piece longer than one chunk): each
    input is voiced (and cached) on its own, then the MP3s are joined into one file, cached under the inputs' keys.
    Timestamps are dropped (the caption highlights the whole piece)."""
    if len(tts_texts) == 1:
        return await get_or_create(client, tts_texts[0], voice, plain, language=language)
    from .mp3dur import join
    keys = [cache_key(t, voice, language=language) for t in tts_texts]
    key = hashlib.sha256(json.dumps(["joined", keys]).encode()).hexdigest()
    audio_path, meta_path = _paths(key)
    if audio_path.exists() and meta_path.exists():
        return {"audio_url": f"/media/tts/{key}.{FORMAT}", "timestamps": None, "cached": True}
    parts = [await get_or_create(client, t, voice, plain, language=language) for t in tts_texts]
    lock = _locks.setdefault(key, asyncio.Lock())
    async with lock:
        if not audio_path.exists():
            audio = join([_paths(k)[0].read_bytes() for k in keys])
            tmp = audio_path.with_suffix(".tmp")
            tmp.write_bytes(audio)
            tmp.replace(audio_path)
            meta_path.write_text(json.dumps({"timestamps": None, "raw": None, "parts": keys}), encoding="utf-8")
    return {"audio_url": f"/media/tts/{key}.{FORMAT}", "timestamps": None,
            "cached": all(p["cached"] for p in parts)}
