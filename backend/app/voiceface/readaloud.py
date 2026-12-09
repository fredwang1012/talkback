"""Read any text aloud, with no book behind it: cut it into speakable pieces (offsets into the text as given), and
build what Boson is sent for one piece. The cutting rules are the reader's own (sentences.py)."""
import re

from . import emotion, tts_lang
from .delivery import apply_speed
from .sentences import pack
from .textnorm import may_change, normalize_for_tts

_PARA_BREAK = re.compile(r"\n[^\S\n]*\n")   # a blank line; a single line break is ordinary white space (PDF text wraps)
_SPACE = re.compile(r"\s+")


def _paragraphs(text: str) -> list[tuple[int, int]]:
    """(start, end) of each run of text between blank lines, without the white space around it."""
    out = []
    pos = 0
    for cut in [m.span() for m in _PARA_BREAK.finditer(text)] + [(len(text), len(text))]:
        part = text[pos:cut[0]]
        if part.strip():
            start = pos + len(part) - len(part.lstrip())
            out.append((start, pos + len(part.rstrip())))
        pos = cut[1]
    return out


def chunk_text(text: str, language: str | None = None) -> list[tuple[int, int]]:
    """`text` as (start, end) pieces to read one after another: whole sentences packed up to the chunk limit, never
    across a blank line. `language` is an ISO 639-3 code (None: English).

    A piece is bounded by its spoken length (numbers spelled out) and by its written length, whichever is longer, so
    every piece also fits the size /api/read/audio accepts."""
    english = tts_lang.is_english(language)

    def measure(s: int, e: int) -> int:
        piece = text[s:e]
        return max(e - s, len(normalize_for_tts(piece))) if english and may_change(piece) else e - s

    return [span for a, b in _paragraphs(text) for span in pack(text[a:b], a, language, measure)]


def tts_input(piece: str, language: str | None = None, speed: str | None = None) -> str:
    """What Boson reads for one piece: no control tags from the caller's text, white space collapsed, English spelled
    out as the reader does (so word timings line up), the speed tag first. "" when nothing is left to say."""
    text = _SPACE.sub(" ", emotion.strip_tags(piece)).strip()
    if not text:
        return ""
    if tts_lang.is_english(language):
        text = normalize_for_tts(text)
    return apply_speed(text, speed)
