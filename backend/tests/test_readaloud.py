"""voiceface.readaloud: any text cut into speakable pieces, with offsets into the text as it was given."""
import re
import time

from app.voiceface import readaloud
from app.voiceface.textnorm import normalize_for_tts


def pieces(text, language=None):
    return [text[s:e] for s, e in readaloud.chunk_text(text, language)]


def squash(text):
    return re.sub(r"\s+", "", text)


def test_short_text_is_one_chunk_with_exact_offsets():
    text = "Hello there. How are you?"
    assert readaloud.chunk_text(text) == [(0, len(text))]


def test_nothing_to_say_gives_no_chunks():
    assert readaloud.chunk_text("") == []
    assert readaloud.chunk_text("  \n\n \t\r\n  ") == []


def test_chunks_are_ordered_do_not_overlap_and_cover_every_word():
    text = "  " + " ".join(f"Sentence number {i} is here, and it goes on a little." for i in range(40)) + "\n"
    spans = readaloud.chunk_text(text)
    assert len(spans) > 3
    assert all(a < b for a, b in spans) and all(spans[i][1] <= spans[i + 1][0] for i in range(len(spans) - 1))
    assert squash("".join(text[s:e] for s, e in spans)) == squash(text)
    assert all(text[s:e] == text[s:e].strip() for s, e in spans)   # no chunk starts or ends in white space


def test_sentences_are_kept_whole_and_packed_up_to_the_limit():
    text = " ".join(["This sentence is exactly forty chars long."] * 20)
    out = pieces(text)
    assert all(len(c) <= 280 for c in out)
    assert all(c.endswith("long.") for c in out)          # cut only between sentences
    assert all(len(c) > 200 for c in out[:-1])            # greedy: each is as full as whole sentences allow


def test_the_limit_bounds_the_spoken_text_not_the_written_one():
    text = " ".join(["In 1888 there were 777,777 of them and 123,456 more."] * 12)
    out = pieces(text)
    assert len(out) > 1
    assert all(len(normalize_for_tts(c)) <= 280 for c in out)


def test_the_written_text_is_bounded_too():
    """A piece goes back to /api/read/audio, which takes at most 400 characters: when the spoken form is shorter
    than the written one, the written length still counts."""
    text = "x" * 2000 + " " + "∑∫∏∂∇ " * 300
    out = pieces(text)
    assert out and all(len(c) <= 280 for c in out)


def test_an_over_long_sentence_is_cut_at_a_clause():
    text = "It was a long road, " + "and it went on, " * 30 + "until the end."
    out = pieces(text)
    assert len(out) > 1 and all(len(c) <= 280 for c in out)
    assert all(c.endswith(",") for c in out[:-1])


def test_a_blank_line_ends_a_chunk_and_a_single_line_break_does_not():
    text = "A Heading\n\nFirst line of a paragraph\nthat wraps in the middle. Second sentence.\r\n\r\n   Last one."
    assert pieces(text) == ["A Heading", "First line of a paragraph\nthat wraps in the middle. Second sentence.", "Last one."]
    spans = readaloud.chunk_text(text)
    assert text[spans[2][0]:spans[2][1]] == "Last one." and spans[2][1] == len(text)


def test_abbreviations_do_not_end_a_sentence():
    """If "Dr." ended a sentence here, the first chunk would stop right after it (the next sentence would not fit)."""
    text = "walking " * 33 + "with Dr. Smith went home."
    out = pieces(text)
    assert len(out) == 2 and not out[0].endswith("Dr.")


def test_chinese_uses_its_own_sentence_ends_and_the_smaller_limit():
    text = "今天天气很好。" * 60
    out = pieces(text, "zho")
    assert len(out) > 2 and all(len(c) <= 120 for c in out) and all(c.endswith("。") for c in out)
    assert "".join(out) == text


def test_a_long_text_without_sentence_ends_or_spaces_stays_fast():
    for text in ("word " * 10_000, "x" * 50_000, "1,234 " * 8_000):
        t = time.perf_counter()
        out = pieces(text)
        assert time.perf_counter() - t < 5
        assert out and all(len(c) <= 280 for c in out)
        assert squash("".join(out)) == squash(text)


def test_line_breaks_tabs_and_other_spaces_are_word_gaps():
    """A long run with no sentence end is cut between words whatever white space separates them (text copied from a
    PDF or a table), never inside a word."""
    words = ["apple", "banana", "cherry", "dragonfruit", "elderberry"]
    for gap in ("\n", "\t", " ", "\r\n", " \n"):
        text = gap.join(words * 24)
        out = pieces(text)
        assert len(out) > 1 and all(len(c) <= 280 for c in out)
        assert all(set(c.split()) <= set(words) for c in out), gap
        assert all(c == c.strip() for c in out), gap
        assert squash("".join(out)) == squash(text)


def test_no_chunk_is_only_white_space_or_edged_with_it():
    assert pieces("word" + "\t" * 700 + "word.") == ["word", "word."]
    assert pieces("word" + " " * 700 + "word.") == ["word", "word."]
    out = pieces("word  " * 200)
    assert len(out) > 1 and all(c == c.strip() for c in out)


def test_a_piece_with_nothing_to_say_is_left_out():
    text = "Hello there.\n\n<|sfx:laughter|>\n\nBye."
    assert pieces(text) == ["Hello there.", "Bye."]


def test_old_mac_line_ends_and_paragraph_separators_break_paragraphs_too():
    assert pieces("One\r\rTwo") == ["One", "Two"]
    assert pieces("One Two") == ["One", "Two"]
    assert pieces("One\r\nTwo") == ["One\r\nTwo"]          # one line break of any kind is still a space
    assert pieces("One\rTwo") == ["One\rTwo"]


def test_the_work_is_linear_in_the_text_whatever_it_holds(monkeypatch):
    """Thousands of tiny sentences with a number in each used to spell out the same growing chunk again for every
    sentence added to it (about 45 times the text in all). Counted, not timed, so it does not depend on the machine."""
    spelled = []
    real = readaloud.normalize_for_tts
    monkeypatch.setattr(readaloud, "normalize_for_tts", lambda t: (spelled.append(len(t)), real(t))[1])
    for text in ("1! " * 16_666, ("1! " + "! " * 138) * 180, "^! " * 16_666, "≥≥≥≥≥≥≥≥≥≥≥≥ and " * 2_900):
        spelled.clear()
        out = pieces(text)
        assert sum(spelled) <= 6 * len(text), (text[:12], sum(spelled) / len(text))
        assert out and all(len(c) <= 280 for c in out) and squash("".join(out)) == squash(text)


def test_tts_input_spells_out_english_and_leaves_other_languages_as_written():
    assert readaloud.tts_input("He had 3 cats\nin 1888.") == "He had three cats in eighteen eighty-eight."
    assert readaloud.tts_input("Il a 3 chats.", "fra") == "Il a 3 chats."


def test_tts_input_drops_boson_tags_and_adds_the_speed_tag_first():
    assert readaloud.tts_input("Hi <|sfx:laughter|>there.") == "Hi there."
    assert readaloud.tts_input("Hi there.", None, "slow") == "<|prosody:speed_slow|>Hi there."
    assert readaloud.tts_input("<|x|>  ") == ""
