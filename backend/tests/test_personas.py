import pytest

from app.personas import (CHARACTER_TEMPLATE, MAX_INSTRUCTIONS_CHARS, TOOL_RULE, WEB_SEARCH_RULE, build_answer_prompt,
                          build_instructions, realtime_instructions)
from app.schema import Book, Character, Paragraph, Section


def make_book(kind="novel"):
    return Book(
        id="b", title="The Lantern Road", author="ACD", kind=kind, license="PD",
        sections=[Section(id="s1", title="I.", start_para=0)],
        paragraphs=[Paragraph(idx=0, section_id="s1", text="x")],
        characters=[Character(id="harry", name="Harry Quill", first_para=0, voice="oliver",
                              persona="Cool, precise, fond of deduction.")],
    )


PASSAGES = [{"para_start": 2, "para_end": 4, "text": "He stood before the fire."}]


def test_character_prompt_has_persona_story_and_passages():
    out = build_instructions(make_book(), "harry", "Pell visits Harry.", PASSAGES)
    assert out.startswith('You are Harry Quill from "The Lantern Road"')
    assert "Cool, precise" in out and "Pell visits Harry." in out
    assert "[¶3-5] He stood before the fire." in out
    assert "language the reader used" in out
    assert "cannot know yet" in out  # spoiler behaviour is in the prompt


def test_narrator_option_for_novels_is_spoiler_aware():
    out = build_instructions(make_book(), "narrator", "", PASSAGES)
    assert "narrator" in out and "cannot tell it yet" in out
    assert "the story has only just begun" in out


def test_textbook_always_uses_tutor_template_and_has_no_story_so_far():
    out = build_instructions(make_book("textbook"), "narrator", "ignored", PASSAGES)
    assert "nature documentary" in out and "Story so far" not in out and "ignored" not in out


def test_empty_passages_are_explicit():
    assert "(nothing relevant)" in build_instructions(make_book(), "harry", "s", [])


def test_unknown_speaker_raises():
    with pytest.raises(KeyError):
        build_instructions(make_book(), "nobody", "s", PASSAGES)


def test_length_is_capped():
    big = [{"para_start": 0, "para_end": 1, "text": "word " * 5000}]
    assert len(build_instructions(make_book(), "harry", "s", big)) <= MAX_INSTRUCTIONS_CHARS


# ---- over the length cap: the rules stay whole, and what is furthest from the reader is cut first ----

RULES = [line for line in CHARACTER_TEMPLATE.split("### Story so far")[0].splitlines() if line and "{" not in line]


def crowded(n=6, size=800):
    """Passages in book order, the last one where the reader is; each is recognisable by its first and last word."""
    return [{"para_start": i * 10, "para_end": i * 10 + 2, "text": f"start{i} " + "word " * (size // 5) + f"end{i}"} for i in range(n)]


FULL_HISTORY = [{"role": "user" if i % 2 == 0 else "character", "text": f"turn{i} " + "x" * 480} for i in range(8)]
STORY = "Oldest event. " + "Then something happened. " * 250 + "Newest event."


@pytest.mark.parametrize("web", [False, True])
@pytest.mark.parametrize("text_answer", [False, True])
@pytest.mark.parametrize("history", [None, FULL_HISTORY])
def test_realtime_keeps_the_rules_and_the_most_recent_passage(history, text_answer, web):
    out = realtime_instructions(make_book(), "harry", STORY, crowded(), "Who is he?", history=history,
                                text_answer=text_answer, web_search=web)
    assert len(out) <= MAX_INSTRUCTIONS_CHARS
    assert all(rule in out for rule in RULES)
    assert "Cool, precise, fond of deduction." in out and TOOL_RULE in out and (WEB_SEARCH_RULE in out) is web
    assert "end5" in out and "start0" not in out   # where the reader is, not where the book began
    assert "Newest event." in out and "Oldest event." not in out
    if history:
        assert "turn7" in out and "turn0" not in out   # the last thing said, not the first


def test_nothing_is_cut_when_everything_fits():
    out = realtime_instructions(make_book(), "harry", "Pell visits Harry.", PASSAGES, "Who?", history=FULL_HISTORY[:2])
    assert "Pell visits Harry." in out and "[¶3-5] He stood before the fire." in out and "turn0" in out and "turn1" in out
    assert "... " not in out.split("### Story so far")[1].split("The conversation so far")[0]


def test_the_history_uses_space_the_passages_do_not_need():
    out = realtime_instructions(make_book(), "harry", "", PASSAGES, "Who?", history=FULL_HISTORY[:7])
    assert "turn0" in out and "[¶3-5] He stood before the fire." in out


def test_a_textbook_keeps_the_passage_where_the_reader_is_not_the_last_one():
    out = build_instructions(make_book("textbook"), "narrator", "", crowded(), 2500, reader_para=22)
    assert "start2" in out and "end2" in out and "start0" not in out and "start5" not in out


def test_an_earlier_book_goes_before_this_one():
    passages = [{**crowded()[0], "book": "Volume One"}, *crowded()[1:3]]
    limit = len(build_instructions(make_book(), "harry", "", passages)) - 100
    out = build_instructions(make_book(), "harry", "", passages, limit)
    assert "Volume One" not in out and "start1" in out and "start2" in out


def test_one_passage_that_is_too_long_keeps_its_end():
    out = build_instructions(make_book(), "harry", "s", crowded(1, 9000))
    assert len(out) <= MAX_INSTRUCTIONS_CHARS and "end0" in out and "start0" not in out and "[¶1-3] ... word" in out


def test_the_written_answer_prompt_keeps_the_recent_passage_too():
    system, _ = build_answer_prompt(make_book(), "harry", "Old. " * 3000, crowded(12, 1000), "Who?")
    assert "end11" in system and all(rule in system for rule in RULES)
