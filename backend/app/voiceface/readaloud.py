"""Read any text aloud, with no book behind it: cut it into speakable pieces (offsets into the text as given), and
build what Boson is sent for one piece. The cutting rules are the reader's own (sentences.py).

Offsets count characters the way Python does (Unicode code points). A caller whose strings count UTF-16 units
(JavaScript) should slice by code point, e.g. Array.from(text), when the text may hold emoji or other astral characters."""
import re

from . import emotion, tts_lang
from .delivery import apply_speed
from .sentences import pack
from .textnorm import may_change, normalize_for_tts

# A blank line (two line breaks of any kind with at most spaces between them) or a paragraph separator ends a
# paragraph. One line break is ordinary white space: text copied out of a PDF wraps in mid-sentence.
_PARA_BREAK = re.compile(r"(?>\r\n|\r|\n)[^\S\r\n]*+(?>\r\n|\r|\n)| ")
_ANY_SPACE = re.compile(r"\s")
_SPACE = re.compile(r"\s+")
_TAG = re.compile(r"<\|[^|]*\|>")   # a Boson control tag
_TAG_PASSES = 4                     # as emotion.strip_tags: removing a tag can join a new one


def _paragraphs(text: str) -> list[tuple[int, int]]:
    """(start, end) of each run of text between paragraph breaks, without the white space around it."""
    out = []
    pos = 0
    for cut in [m.span() for m in _PARA_BREAK.finditer(text)] + [(len(text), len(text))]:
        part = text[pos:cut[0]]
        if part.strip():
            start = pos + len(part) - len(part.lstrip())
            out.append((start, pos + len(part.rstrip())))
        pos = cut[1]
    return out


def _sayable(piece: str) -> str:
    """`piece` with no control tags and its white space collapsed: "" when there is nothing in it to say."""
    return _SPACE.sub(" ", emotion.strip_tags(piece)).strip()


def chunk_text(text: str, language: str | None = None) -> list[tuple[int, int]]:
    """`text` as (start, end) pieces to read one after another: whole sentences packed up to the chunk limit, never
    across a paragraph break. `language` is an ISO 639-3 code (None: English). Linear in len(text).

    A piece is bounded by its spoken length (numbers spelled out) and by its written length, whichever is longer, so
    every piece also fits the size /api/read/audio accepts. No piece starts or ends in white space, and a piece with
    nothing to say (only a control tag) is left out."""
    english = tts_lang.is_english(language)
    flat = _ANY_SPACE.sub(" ", text)   # same length: the cutting rules know only the plain space as a word gap
    spoken: dict[tuple[int, int], int] = {}

    def measure(s: int, e: int) -> int:
        n = spoken.get((s, e))
        if n is None:
            piece = flat[s:e]
            n = spoken[s, e] = max(e - s, len(normalize_for_tts(piece))) if english and may_change(piece) else e - s
        return n

    out = []
    for a, b in _paragraphs(text):
        for s, e in pack(flat[a:b], a, language, measure, additive=True):
            piece = text[s:e]
            s, e = s + len(piece) - len(piece.lstrip()), s + len(piece.rstrip())
            if s < e and _sayable(text[s:e]):
                out.append((s, e))
    return out


def tts_input(piece: str, language: str | None = None, speed: str | None = None) -> str:
    """What Boson reads for one piece: no control tags from the caller's text, white space collapsed, English spelled
    out as the reader does (so word timings line up), the speed tag first. "" when nothing is left to say."""
    text = _sayable(piece)
    if not text:
        return ""
    if tts_lang.is_english(language):
        text = normalize_for_tts(text)
    return apply_speed(text, speed)


def timing_text(piece: str) -> str:
    """`piece` with every control tag blanked out, character for character: the text word timings are matched
    against. Same length as `piece`, so the timings index the text the caller sent, and a tag glued to a word
    ("<|sfx:laughter|>It") is not taken for part of it."""
    for _ in range(_TAG_PASSES):
        blanked = _TAG.sub(lambda m: " " * len(m.group()), piece)
        if blanked == piece:
            break
        piece = blanked
    return piece
