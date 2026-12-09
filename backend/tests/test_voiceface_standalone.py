"""app.voiceface.standalone: the voice and face routes as an app of their own, with no books (docs/VOICE-AND-FACE.md).
What that page tells a host app is pinned here."""
import base64

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.ratelimit import TokenBucket
from app.voiceface import deps as vdeps
from app.voiceface import standalone
from app.voiceface.boson import BosonClient

LAYER = {"/api/health", "/api/realtime/token", "/api/speak", "/api/read/chunks", "/api/read/audio", "/api/avatar/talk",
         "/api/avatar/stream", "/api/voices", "/api/voices/clone", "/api/voices/preview", "/api/faces",
         "/api/live-avatar", "/api/live-avatar/sessions", "/api/clip/answer"}
BOOK_SIDE = ("/api/books", "/api/tts", "/api/answer", "/api/retrieve", "/api/avatars", "/api/me")


@pytest.fixture
def alone(tmp_path, monkeypatch):
    """The standalone app on an empty data folder, with Boson faked."""
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(settings, "boson_api_key", "bai-test")
    monkeypatch.setattr(settings, "access_token", "")
    monkeypatch.setattr(settings, "per_user", False)
    for name in ("tts_bucket", "read_bucket", "token_bucket"):
        monkeypatch.setattr(vdeps, name, TokenBucket(1000, 60))
    sent = []

    def handler(req: httpx.Request):
        sent.append(req.url.path)
        if req.url.path == "/v1/realtime/client_secrets":
            return httpx.Response(200, json={"value": "bai-eph-1", "expires_at": 1, "session": {"id": "s"}})
        return httpx.Response(200, json={"audio": base64.b64encode(b"MP3DATA").decode(), "timestamps": [
            {"word": "It", "start": 0.0, "end": 0.2}, {"word": "was", "start": 0.2, "end": 0.4}]})

    monkeypatch.setattr(vdeps, "boson", BosonClient(transport=httpx.MockTransport(handler)))
    return TestClient(standalone.create_app()), sent


def test_it_serves_the_voice_and_face_routes_and_nothing_about_books(alone):
    client, _ = alone
    paths = set(client.get("/openapi.json").json()["paths"])
    assert LAYER <= paths, sorted(LAYER - paths)
    assert not [p for p in paths if p.startswith(BOOK_SIDE)]


def test_any_text_is_split_voiced_and_served_with_no_book(alone):
    client, sent = alone
    text = "It was in March, 1888. He smiled.\n\nAnd he walked on."
    chunks = client.post("/api/read/chunks", json={"text": text}).json()["chunks"]
    assert [text[c["start"]:c["end"]] for c in chunks] == [c["text"] for c in chunks] and len(chunks) == 2
    assert sent == []                                    # the split is free
    out = client.post("/api/read/audio", json={"text": chunks[0]["text"], "voice": "marcus"}).json()
    assert out["cached"] is False and out["timestamps"]
    assert client.get(out["audio_url"]).content == b"MP3DATA"   # the app serves the clip it made
    assert client.post("/api/read/audio", json={"text": chunks[0]["text"], "voice": "marcus"}).json()["cached"] is True
    assert sent == ["/v1/audio/speech"]


def test_a_browser_gets_a_short_lived_realtime_key_never_the_real_one(alone):
    client, _ = alone
    out = client.post("/api/realtime/token").json()
    assert out == {"value": "bai-eph-1", "expires_at": 1}


def test_health_says_what_is_set_up_without_any_secret(alone, monkeypatch):
    client, _ = alone
    assert client.get("/api/health").json() == {"ok": True, "boson_key_set": True, "access_required": False,
                                                "live_faces": False}
    monkeypatch.setattr(settings, "access_token", "s3cret")
    monkeypatch.setattr(settings, "boson_api_key", "")
    body = client.get("/api/health")
    assert body.json() == {"ok": True, "boson_key_set": False, "access_required": True, "live_faces": False}
    assert "s3cret" not in body.text


def test_without_a_boson_key_a_voice_call_says_which_setting_is_missing(alone, monkeypatch):
    client, _ = alone
    monkeypatch.setattr(settings, "boson_api_key", "")
    monkeypatch.setattr(vdeps, "boson", BosonClient())
    res = client.post("/api/read/audio", json={"text": "It was late.", "voice": "marcus"})
    assert res.status_code == 503 and "BOSON_API_KEY" in res.json()["detail"]
    assert client.post("/api/read/chunks", json={"text": "It was late."}).status_code == 200   # needs no key


def test_the_access_token_gates_every_voice_route_but_not_health(alone, monkeypatch):
    client, _ = alone
    monkeypatch.setattr(settings, "access_token", "s3cret")
    assert client.post("/api/read/chunks", json={"text": "Hello."}).status_code == 401
    assert client.post("/api/realtime/token").status_code == 401
    ok = client.post("/api/read/chunks", json={"text": "Hello."}, headers={"X-Talkback-Token": "s3cret"})
    assert ok.status_code == 200
    assert client.get("/api/health").status_code == 200


def test_another_origin_is_allowed_only_when_cors_origins_names_it(alone, monkeypatch):
    monkeypatch.setattr(settings, "cors_origins", "https://reader.example")
    client = TestClient(standalone.create_app())
    yes = client.options("/api/read/chunks", headers={"Origin": "https://reader.example",
                                                      "Access-Control-Request-Method": "POST"})
    no = client.options("/api/read/chunks", headers={"Origin": "https://other.example",
                                                     "Access-Control-Request-Method": "POST"})
    assert yes.headers.get("access-control-allow-origin") == "https://reader.example"
    assert "access-control-allow-origin" not in no.headers


def test_it_refuses_to_start_with_per_user_accounts(alone, monkeypatch):
    # with PER_USER the main app serves each account its own faces and clips; these plain folders would not
    monkeypatch.setattr(settings, "per_user", True)
    with pytest.raises(RuntimeError, match="PER_USER"):
        standalone.create_app()


def test_importing_it_builds_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "data_dir", tmp_path / "data")
    import importlib
    importlib.reload(standalone)
    assert not (tmp_path / "data").exists()
