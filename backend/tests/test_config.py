from app.config import Settings


def test_cors_origins_default_and_comma_separated(monkeypatch):
    monkeypatch.delenv("CORS_ORIGINS", raising=False)
    assert Settings(_env_file=None).cors_origin_list == ["http://localhost:5173"]
    monkeypatch.setenv("CORS_ORIGINS", "http://localhost:5173, https://talkback.example.com ,")
    assert Settings(_env_file=None).cors_origin_list == ["http://localhost:5173", "https://talkback.example.com"]


def test_access_token_read_from_talkback_prefixed_env(monkeypatch):
    monkeypatch.delenv("ACCESS_TOKEN", raising=False)
    monkeypatch.setenv("TALKBACK_ACCESS_TOKEN", "abc123")
    assert Settings(_env_file=None).access_token == "abc123"


def test_upload_llm_defaults_to_gemini():
    """No Claude key is configured anywhere; the Claude path stays for anyone who sets UPLOAD_LLM=claude."""
    from app.config import Settings
    assert Settings.model_fields["upload_llm"].default == "gemini"


def test_preprocess_provider_defaults_to_gemini(monkeypatch):
    import sys
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "preprocess"))
    import llm as pre_llm
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    assert pre_llm.provider() == "gemini"


def test_no_default_names_a_gemini_model_that_vertex_retired():
    """Vertex AI retired the Gemini 2.5 models on 2026-10-20 (calls return 404), so neither a default nor a deploy
    script may name one. Translation and the deployed book processing follow GEMINI_MODEL."""
    from pathlib import Path
    assert Settings.model_fields["translate_model"].default == ""
    assert Settings.model_fields["enrich_gemini_model"].default == ""
    assert not Settings.model_fields["gemini_model"].default.startswith("gemini-2.5")
    scripts = Path(__file__).resolve().parents[2] / "scripts"
    for name in ("deploy_cloudrun.sh", "deploy_public_api.sh"):
        assert "gemini-2.5" not in (scripts / name).read_text(encoding="utf-8"), name
