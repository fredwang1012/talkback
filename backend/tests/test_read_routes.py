"""POST /api/read/chunks and /api/read/audio: read any text aloud with no book behind it."""
import base64
import json

import httpx
import pytest

from app.config import settings
from app.ratelimit import TokenBucket
from app.voiceface import deps as vdeps
from app.voiceface.boson import BosonClient

from .test_api import env  # noqa: F401  (env fixture)

TEXT = "A Heading\n\nIt was in March, 1888. He smiled.\n\n" + "And he walked on and on. " * 20


@pytest.fixture
def boson(env, monkeypatch):  # noqa: F811
    """The client, and the bodies Boson was sent (its reply times the first two words)."""
    client, _ = env
    bodies = []

    def handler(req: httpx.Request):
        body = json.loads(req.content)
        bodies.append(body)
        if body.get("timestamps"):
            return httpx.Response(200, json={"audio": base64.b64encode(b"MP3").decode(), "timestamps": [
                {"word": "It", "start": 0.0, "end": 0.2}, {"word": "was", "start": 0.2, "end": 0.4}]})
        return httpx.Response(200, content=b"RAWMP3", headers={"content-type": "audio/mpeg"})

    monkeypatch.setattr(vdeps, "boson", BosonClient(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(vdeps, "read_bucket", TokenBucket(1000, 60))
    return client, bodies


# ---------- /api/read/chunks ----------

def test_chunks_have_offsets_into_the_text_sent_and_call_no_boson(boson):
    client, bodies = boson
    r = client.post("/api/read/chunks", json={"text": TEXT})
    assert r.status_code == 200
    out = r.json()
    assert out["language"] == "eng"
    chunks = out["chunks"]
    assert [c["index"] for c in chunks] == list(range(len(chunks))) and len(chunks) >= 4
    assert all(TEXT[c["start"]:c["end"]] == c["text"] for c in chunks)
    assert chunks[0]["text"] == "A Heading" and chunks[1]["text"] == "It was in March, 1888. He smiled."
    assert all(len(c["text"]) <= 280 for c in chunks)
    assert bodies == []


def test_chunks_of_blank_text_are_empty(boson):
    client, _ = boson
    r = client.post("/api/read/chunks", json={"text": " \n\n  \n"})
    assert r.status_code == 200 and r.json()["chunks"] == []


def test_chunks_take_a_language(boson):
    client, _ = boson
    r = client.post("/api/read/chunks", json={"text": "今天天气很好。" * 40, "language": "zho"})
    out = r.json()
    assert r.status_code == 200 and out["language"] == "zho"
    assert len(out["chunks"]) > 1 and all(len(c["text"]) <= 120 for c in out["chunks"])


def test_chunks_reject_bad_input(boson):
    client, _ = boson
    assert client.post("/api/read/chunks", json={"text": ""}).status_code == 422
    assert client.post("/api/read/chunks", json={"text": "x" * 50_001}).status_code == 422
    assert client.post("/api/read/chunks", json={"text": "Hi.", "language": "fr"}).status_code == 422
    assert client.post("/api/read/chunks", json={"text": "x " * 25_000}).status_code == 200   # exactly the limit


def test_chunks_need_the_access_token_and_are_rate_limited(boson, monkeypatch):
    client, _ = boson
    monkeypatch.setattr(vdeps, "read_bucket", TokenBucket(1, 60))
    assert client.post("/api/read/chunks", json={"text": "One."}).status_code == 200
    r = client.post("/api/read/chunks", json={"text": "Two."})
    assert r.status_code == 429 and "wait" in r.json()["detail"]
    monkeypatch.setattr(settings, "access_token", "letmein")
    assert client.post("/api/read/chunks", json={"text": "Hi."}).status_code == 401


# ---------- /api/read/audio ----------

def test_audio_returns_the_tts_shape_with_timings_into_the_text_sent(boson):
    client, bodies = boson
    text = "It was in March, 1888."
    r = client.post("/api/read/audio", json={"text": text, "voice": "marcus"})
    assert r.status_code == 200
    out = r.json()
    assert set(out) == {"voice", "audio_url", "timestamps", "cached"}
    assert out["voice"] == "marcus" and out["cached"] is False and out["audio_url"].startswith("/media/tts/")
    words = [(text[w["char_start"]:w["char_end"]]) for w in out["timestamps"]]
    assert words[:2] == ["It", "was"]
    assert len(bodies) == 1 and bodies[0]["input"] == "It was in March, eighteen eighty-eight."   # spelled out for speech
    assert bodies[0]["timestamps"] and "language" not in bodies[0]


def test_audio_is_cached_and_a_cached_piece_skips_the_rate_limit(boson, monkeypatch):
    client, bodies = boson
    body = {"text": "Hello there.", "voice": "marcus"}
    assert client.post("/api/read/audio", json=body).json()["cached"] is False
    monkeypatch.setattr(vdeps, "tts_bucket", type("B", (), {"allow": lambda s, k: pytest.fail("bucket used")})())
    again = client.post("/api/read/audio", json=body)
    assert again.status_code == 200 and again.json()["cached"] is True and len(bodies) == 1


def test_audio_is_rate_limited_on_misses(boson, monkeypatch):
    client, _ = boson
    monkeypatch.setattr(vdeps, "tts_bucket", TokenBucket(1, 60))
    assert client.post("/api/read/audio", json={"text": "One.", "voice": "marcus"}).status_code == 200
    assert client.post("/api/read/audio", json={"text": "Two.", "voice": "marcus"}).status_code == 429


def test_audio_rejects_bad_input(boson):
    client, bodies = boson
    post = lambda **kw: client.post("/api/read/audio", json={"text": "Hi.", "voice": "marcus", **kw}).status_code  # noqa: E731
    assert post(voice="nobody") == 400
    assert post(text="") == 422 and post(text="x" * 401) == 422
    assert post(language="fr") == 422 and post(speed="warp") == 422
    assert post(text="<|sfx:laughter|>  ") == 400      # nothing left to say once the tags are gone
    assert bodies == []


def words_of(text, out):
    return [(w["char_start"], text[w["char_start"]:w["char_end"]]) for w in out["timestamps"]]


def test_audio_strips_caller_tags_but_times_the_text_as_sent(boson):
    client, bodies = boson
    text = "<|sfx:laughter|>It was fine."
    out = client.post("/api/read/audio", json={"text": text, "voice": "marcus"}).json()
    assert bodies[0]["input"] == "It was fine."
    assert words_of(text, out)[:2] == [(16, "It"), (19, "was")]     # the words themselves, not the tag glued to them


def test_a_cached_piece_is_timed_for_the_text_this_caller_sent(boson):
    """Different texts can come to the same spoken text (tags, white space, numbers written out), so they share one
    cached clip. The timings must still index the text of the call that asked."""
    client, bodies = boson
    first = "<|sfx:laughter|>It  was fine."
    a = client.post("/api/read/audio", json={"text": first, "voice": "marcus"}).json()
    b = client.post("/api/read/audio", json={"text": "It was fine.", "voice": "marcus"}).json()
    assert len(bodies) == 1 and b["cached"] is True and a["audio_url"] == b["audio_url"]
    assert words_of(first, a)[:2] == [(16, "It"), (20, "was")]
    assert words_of("It was fine.", b)[:2] == [(0, "It"), (3, "was")]


def test_a_read_aloud_call_does_not_leave_its_timings_for_the_book_reader(boson):
    """The clip cache is shared with /api/tts and /api/speak: a later caller with another text for the same clip gets
    timings for its own text, not the ones this route stored."""
    import asyncio
    from app.voiceface import tts_cache
    client, _ = boson
    client.post("/api/read/audio", json={"text": "<|sfx:laughter|>It was fine.", "voice": "marcus"})
    out = asyncio.run(tts_cache.get_or_create(vdeps.boson, "It was fine.", "marcus", "It was fine."))
    assert out["cached"] is True and words_of("It was fine.", out)[:2] == [(0, "It"), (3, "was")]


def test_an_older_cache_entry_keeps_its_stored_timings_except_for_read_aloud(boson):
    """Entries written before the cache recorded which text they were timed for: the book reader gets them exactly as
    stored (no change for existing books); read-aloud times them again for its own text."""
    import asyncio
    from app.voiceface import tts_cache
    client, _ = boson
    client.post("/api/read/audio", json={"text": "It was fine.", "voice": "marcus"})
    meta = next((settings.data_dir / "cache" / "tts").glob("*.json"))
    old = json.loads(meta.read_text(encoding="utf-8"))
    stored = [{"start": 0.0, "end": 0.2, "char_start": 7, "char_end": 9}]
    meta.write_text(json.dumps({"timestamps": stored, "raw": old["raw"]}), encoding="utf-8")   # the old format
    book = asyncio.run(tts_cache.get_or_create(vdeps.boson, "It was fine.", "marcus", "It was fine."))
    assert book["timestamps"] == stored
    read = client.post("/api/read/audio", json={"text": "It was fine.", "voice": "marcus"}).json()
    assert words_of("It was fine.", read)[:2] == [(0, "It"), (3, "was")]


def test_audio_speed_is_a_tag_and_its_own_cache_entry(boson):
    client, bodies = boson
    a = client.post("/api/read/audio", json={"text": "Hello there.", "voice": "marcus"}).json()
    b = client.post("/api/read/audio", json={"text": "Hello there.", "voice": "marcus", "speed": "slow"}).json()
    assert bodies[1]["input"] == "<|prosody:speed_slow|>Hello there."
    assert a["audio_url"] != b["audio_url"] and b["cached"] is False


def test_audio_in_another_language_has_no_timings_and_is_sent_as_written(boson):
    client, bodies = boson
    r = client.post("/api/read/audio", json={"text": "Il a 3 chats.", "voice": "marcus", "language": "fra"})
    assert r.status_code == 200 and r.json()["timestamps"] is None
    assert bodies[0]["input"] == "Il a 3 chats." and bodies[0]["language"] == "fra" and not bodies[0].get("timestamps")


def test_audio_needs_the_access_token(boson, monkeypatch):
    client, _ = boson
    monkeypatch.setattr(settings, "access_token", "letmein")
    assert client.post("/api/read/audio", json={"text": "Hi.", "voice": "marcus"}).status_code == 401


def test_a_chunk_from_the_split_is_always_accepted_by_audio(boson):
    """The two calls fit together: every piece /api/read/chunks returns is within what /api/read/audio takes, and has
    something to say."""
    client, _ = boson
    text = ("x" * 900 + " " + "∑∫∏∂∇ " * 120 + "\n\n" + "In 1888 there were 777,777 of them. " * 10
            + "\n\n<|sfx:laughter|>\n\nword" + "\t" * 700 + "word.\n\n" + "apple\nbanana\ncherry\n" * 60)
    chunks = client.post("/api/read/chunks", json={"text": text}).json()["chunks"]
    assert len(chunks) > 10
    for c in chunks:
        assert client.post("/api/read/audio", json={"text": c["text"], "voice": "marcus"}).status_code == 200
