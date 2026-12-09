"""Where spoken text is cut: sentence ends (abbreviations, other languages, Chinese / Japanese), over-long sentences,
and whole sentences packed into TTS chunks of at most MAX_CHARS. Pure text rules with no book in them: the book
chunker (app/ttschunks.py) and the generic read-aloud (readaloud.py) both cut through these."""
import re
from typing import Callable

from . import tts_lang

MAX_CHARS = 280
CJK_MAX_CHARS = 120   # Chinese / Japanese say far more per character: a chunk of the same length would run ~4x as long
# Honorifics and common abbreviations: a period after one never ends a sentence ("Mr. Darling", "e.g. Wendy").
ABBREVIATIONS = {"mr", "mrs", "ms", "dr", "st", "messrs", "capt", "col", "prof", "no", "vs", "etc", "sr", "jr", "gen", "lt",
                 "e.g", "i.e"}

_SENT_END = re.compile(r"""(?<![.!?])[.!?]++["')\]]*+(?=\s)""")  # lookbehind + possessive: linear on punctuation runs


_WS = re.compile(r"\s*")
_NONWS = re.compile(r"\S")
_LAST_WORD = re.compile(r"[A-Za-z]+\.?$")
_INITIAL = re.compile(r"(?:^|\s)[A-Z]\.$")
_TAIL = 40  # abbreviation / initial checks only need the last few characters before the period
_OPENERS = "\"'([{“‘"
# Books in other languages (#117, Book.language): their own abbreviations, closing quotes after the sentence end
# (French sets a space before "!" and "»"), a dash before a lowercase word continuing the sentence (Spanish
# "—¿Vienes? —preguntó él."), and full-width sentence ends in Chinese / Japanese (no space follows them).
FOREIGN_ABBREVIATIONS = {
    "spa": {"sr", "sra", "srta", "dr", "dra", "ud", "uds", "etc", "pág", "núm", "av", "lic", "ing", "prof"},
    "fra": {"m", "mme", "mlle", "mm", "dr", "etc", "p", "cf", "st", "ste", "prof"},
    "deu": {"hr", "fr", "dr", "nr", "bzw", "usw", "z.b", "d.h", "ca", "prof", "st"},
    "ita": {"sig", "sig.ra", "dott", "prof", "ecc", "pag"},
    "por": {"sr", "sra", "dr", "dra", "etc", "pág", "prof"},
    "nld": {"dhr", "mevr", "dr", "bijv", "enz", "prof", "st"},
}
_SENT_END_FOREIGN = re.compile(r"""(?<![.!?…])[.!?…]++(?:\s?[»"'”’)\]])*+(?=\s)""")
_SENT_END_CJK = re.compile(r"[。！？!?…]+[」』”’\"'）)]*")
_DASH_LETTER = re.compile(r"[—―–]\s*([^\W\d_])")
_CLAUSE_CJK = ("，", "；", "：", "、")   # Chinese / Japanese clause marks (no space after them)


def ends_with_abbreviation(before: str) -> bool:
    """True when `before` (text up to and including a period) ends with an honorific or common abbreviation
    ("Mr.", "(Dr.", "e.g."), so that period does not end the sentence."""
    if not before.endswith("."):
        return False
    last_word = _LAST_WORD.search(before)
    if last_word and last_word.group().rstrip(".").lower() in ABBREVIATIONS:
        return True
    token = before.split()[-1].lstrip(_OPENERS).rstrip(".").lower() if before.strip() else ""
    return token in ABBREVIATIONS


def sentence_spans(text: str, language: str | None = None) -> list[tuple[int, int]]:
    """Return (start, end) offsets of sentences; spans cover all non-whitespace text. Linear in len(text).
    `language` (ISO 639-3; a book passes Book.language): None or "eng" keeps the English rules."""
    if not tts_lang.is_english(language):
        return _foreign_sentence_spans(text, language)
    spans: list[tuple[int, int]] = []
    start = 0
    for m in _SENT_END.finditer(text):
        if m.start() < start:
            continue
        end = m.end()
        before = text[max(start, m.start() + 1 - _TAIL):m.start() + 1]
        nxt = _WS.match(text, end).end()
        if m.group().rstrip("\"')]") == ".":  # a lone period, not "?!" or an ellipsis
            if ends_with_abbreviation(before) or _INITIAL.search(before):
                continue  # "Mr.", initials such as "J. Smith"
        if text[nxt:nxt + 1].islower():
            continue  # ellipsis, dialogue tag ('"Well?" said he.'), or other lowercase continuation
        spans.append((start, end))
        start = nxt
    first = _NONWS.search(text, start)
    if first:
        spans.append((start, len(text.rstrip())))
    return spans


def _foreign_sentence_spans(text: str, language: str | None) -> list[tuple[int, int]]:
    """sentence_spans for a book that is not in English: CJK sentence ends need no space after them; elsewhere a
    lowercase word, or a dash before one, continues the sentence, and the language's own abbreviations apply."""
    cjk = tts_lang.is_cjk(language)
    abbreviations = FOREIGN_ABBREVIATIONS.get(language or "", set())
    spans: list[tuple[int, int]] = []
    start = 0
    for m in (_SENT_END_CJK if cjk else _SENT_END_FOREIGN).finditer(text):
        if m.start() < start:
            continue
        end = m.end()
        nxt = _WS.match(text, end).end()
        if not cjk:
            if m.group().rstrip("\"'”’)]» ") == ".":  # a lone period, not "?!" or an ellipsis
                before = text[max(start, m.start() + 1 - _TAIL):m.start() + 1]
                word = before.split()[-1].lstrip(_OPENERS + "«¿¡—").rstrip(".").lower() if before.strip() else ""
                if word in abbreviations or _INITIAL.search(before):
                    continue
            dash = _DASH_LETTER.match(text, nxt)
            if text[nxt:nxt + 1].islower() or (dash and dash.group(1).islower()):
                continue
        spans.append((start, end))
        start = nxt
    first = _NONWS.search(text, start)
    if first:
        spans.append((start, len(text.rstrip())))
    return spans


def max_chars(language: str | None = None) -> int:
    """Longest spoken text of one TTS chunk for text in `language`."""
    return CJK_MAX_CHARS if tts_lang.is_cjk(language) else MAX_CHARS


def split_long(text: str, base: int, limit: int = MAX_CHARS) -> list[tuple[int, int]]:
    """Split an over-long sentence at the last comma/semicolon/colon/dash (else space) before `limit`. Chinese and
    Japanese clause marks count too (they have no space after them)."""
    out: list[tuple[int, int]] = []
    pos = 0
    n = len(text)
    while n - pos > limit:
        window = text[pos:pos + limit]
        cut = max(window.rfind(", "), window.rfind("; "), window.rfind(": "), window.rfind("—"),
                  *(window.rfind(c) for c in _CLAUSE_CJK))
        cut = cut + 1 if cut > limit // 3 else window.rfind(" ")
        if cut <= 0:
            cut = limit
        out.append((base + pos, base + pos + cut))
        pos += cut
        while pos < n and text[pos] == " ":
            pos += 1
    if pos < n:
        out.append((base + pos, base + n))
    return out


_MIN_SPLIT = 12   # never cut a piece into raw windows shorter than this (one long spelled-out number still fits)


def _fit(text: str, base: int, s: int, e: int, limit: int, measure: Callable[[int, int], int]) -> list[tuple[int, int]]:
    """Split [s, e) (at clause, else word boundaries) until each piece's spoken length fits in `limit`. The raw
    window shrinks in proportion to how much the text grows when spoken ("777,777" -> 41 chars)."""
    n = measure(s, e)
    if n <= limit or e - s <= _MIN_SPLIT:
        return [(s, e)]
    window = max(_MIN_SPLIT, min(e - s - 1, (e - s) * limit // n))
    pieces = split_long(text[s - base:e - base], s, window)
    if len(pieces) <= 1:
        return [(s, e)]
    return [q for a, b in pieces for q in _fit(text, base, a, b, limit, measure)]


def pack(text: str, base: int, language: str | None, measure: Callable[[int, int], int], *,
         additive: bool = False) -> list[tuple[int, int]]:
    """Whole sentences of `text` packed greedily up to max_chars(language) (over-long sentences split first), as
    offsets shifted by `base` (where `text` starts in the caller's own text).

    `measure(s, e)` is the length of what is actually read for that span, in the same shifted offsets: the limit
    bounds the spoken text, which can be longer than the written one (numbers and simple math spelled out).

    By default a chunk is measured whole each time a sentence joins it, which is exact and what books are cut with,
    but costs up to a chunk's length per sentence. `additive` takes a chunk's length as the sum of its sentences plus
    the gaps between them instead: each sentence is measured once, so the work stays linear for any caller's text
    (thousands of two-character sentences with a number in each)."""
    limit = max_chars(language)
    pieces: list[tuple[int, int]] = []
    for s, e in sentence_spans(text, language):
        if e - s > limit:
            pieces += split_long(text[s:e], base + s, limit)
        else:
            pieces.append((base + s, base + e))
    pieces = [q for s, e in pieces for q in _fit(text, base, s, e, limit, measure)]
    groups: list[tuple[int, int]] = []
    size = 0   # additive only: the length of the last group
    for s, e in pieces:
        if additive:
            n = measure(s, e)
            joined = size + (s - groups[-1][1]) + n if groups else 0
            if groups and joined <= limit:
                groups[-1] = (groups[-1][0], e)
                size = joined
            else:
                groups.append((s, e))
                size = n
        elif groups and measure(groups[-1][0], e) <= limit:
            groups[-1] = (groups[-1][0], e)
        else:
            groups.append((s, e))
    return groups
