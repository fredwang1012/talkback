"""A book that is processed again while someone reads it. The dialogue split (and a chunk-rule upgrade) rebuilds the
TTS chunks, and their ids (p<paragraph>c<n>) are reused for other text. A reader page opened before that asks for a
chunk by the id it knows: the routes must not answer with the audio of another piece of the paragraph."""
import json

from app.config import settings
from app.schema import Book, Paragraph, Section, TtsChunk
from tests.test_api import env  # noqa: F401  (fixture)

TEXT = '"Stop!" said Ann. Bob ran on and did not look back.'


def _book(chunks: list[tuple[int, int]]) -> Book:
    return Book(
        id="demo", title="Demo", author="A", kind="novel", license="PD",
        sections=[Section(id="s1", title="I.", start_para=0)],
        paragraphs=[Paragraph(idx=0, section_id="s1", text=TEXT, tts_chunks=[
            TtsChunk(id=f"p0c{n}", speaker="narrator", voice="marcus", tts_text=TEXT[s:e], char_start=s, char_end=e)
            for n, (s, e) in enumerate(chunks)])],
    )


def _save(book: Book) -> None:
    (settings.data_dir / "books" / "demo" / "book.json").write_text(book.model_dump_json(), encoding="utf-8")


def test_a_chunk_that_now_holds_other_text_is_refused(env):
    client, calls = env
    _save(_book([(0, 17), (18, len(TEXT))]))          # after the dialogue split: p0c0 is only the first sentence
    # the page still shows the whole paragraph as p0c0
    r = client.post("/api/tts", json={"book_id": "demo", "chunk_id": "p0c0", "char_start": 0, "char_end": len(TEXT)})
    assert r.status_code == 409, r.text
    assert r.json()["detail"]["code"] == "book_changed"
    assert calls["n"] == 0, "no speech is paid for"


def test_a_chunk_that_no_longer_exists_is_a_changed_book_not_a_missing_one(env):
    client, _ = env
    _save(_book([(0, len(TEXT))]))                    # the page had two chunks; the book now has one
    r = client.post("/api/tts", json={"book_id": "demo", "chunk_id": "p0c1", "char_start": 18, "char_end": len(TEXT)})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "book_changed"
    # a request that does not say what it shows keeps the old answer
    assert client.post("/api/tts", json={"book_id": "demo", "chunk_id": "p0c1"}).status_code == 404


def test_the_same_text_is_read_as_before(env):
    client, _ = env
    _save(_book([(0, 17), (18, len(TEXT))]))
    r = client.post("/api/tts", json={"book_id": "demo", "chunk_id": "p0c1", "char_start": 18, "char_end": len(TEXT)})
    assert r.status_code == 200, r.text
    assert client.post("/api/tts", json={"book_id": "demo", "chunk_id": "p0c0"}).status_code == 200  # older pages


def test_a_translated_chunk_is_checked_too(env, monkeypatch):
    client, _ = env
    _save(_book([(0, 17), (18, len(TEXT))]))
    r = client.post("/api/tts/translated", json={"book_id": "demo", "chunk_id": "p0c0", "language": "spa",
                                                 "char_start": 0, "char_end": len(TEXT)})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "book_changed"
    assert json.dumps(r.json())  # the detail is plain JSON
