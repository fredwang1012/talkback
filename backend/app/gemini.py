"""Which Gemini endpoint the app talks to (#137), and its google-genai client.

- "vertex": Vertex AI with Application Default Credentials (GCP_PROJECT). The Cloud Run deploy, unchanged.
- "ai_studio": a Google AI Studio API key (GEMINI_API_KEY), same SDK and model ids, for a host with no Google Cloud
  project or credits. Used only when Vertex is not usable: no GCP_PROJECT, or ADC that do not load.
- None: neither; Gemini features fall back as before (the public processing service, Realtime answers, no translation).

GCP_PROJECT without GEMINI_API_KEY stays "vertex" without probing ADC (today's behaviour). The key is never logged
or returned (Settings.gemini_api_key has repr=False; health reports only the mode).
"""
import asyncio
import functools
from typing import Literal

from .config import settings

Mode = Literal["vertex", "ai_studio"]


@functools.lru_cache(maxsize=1)
def gcp_credentials_usable() -> bool:
    """A GCP project is configured and Application Default Credentials load (checked once)."""
    if not settings.gcp_project:
        return False
    try:
        import google.auth
        google.auth.default()
        return True
    except Exception:
        return False


async def resolve() -> None:
    """Settle the ADC probe off the event loop at startup. Only GCP_PROJECT together with GEMINI_API_KEY probes: on a
    host without Google credentials google.auth.default() can wait seconds on the metadata server, which must never
    stall a request. GCP_PROJECT alone (the Cloud Run deploy) does not probe at all."""
    if settings.gcp_project and settings.gemini_api_key:
        await asyncio.to_thread(gcp_credentials_usable)


def mode() -> Mode | None:
    if settings.gcp_project and (not settings.gemini_api_key or gcp_credentials_usable()):
        return "vertex"
    if settings.gemini_api_key:
        return "ai_studio"
    return None


def available() -> bool:
    return mode() is not None


def thinking_off(model: str) -> dict:
    """GenerateContentConfig keywords that switch hidden thinking off, for a model that has such a switch.

    Gemini 2.5 takes thinking_budget=0. Gemini 3 and later are set with thinking_level, cannot switch thinking off and
    may reject a budget, so nothing is sent and the model's own default applies ("minimal" on 3.5 Flash-Lite). An
    empty result means the reply can hold hidden thoughts: leave room for them in max_output_tokens."""
    if not model.rsplit("/", 1)[-1].lower().startswith("gemini-2.5"):
        return {}
    from google.genai import types
    return {"thinking_config": types.ThinkingConfig(thinking_budget=0)}


ANSWER_TOKENS = 700    # the most one spoken answer needs
THINKING_ROOM = 2048   # added to max_output_tokens for a model whose hidden thoughts count against it


def room(model: str) -> int:
    """Tokens to add to max_output_tokens for `model`'s hidden thoughts (0 when they are switched off)."""
    return 0 if thinking_off(model) else THINKING_ROOM


def output_tokens(meta) -> int:
    """Billed output of a response's usage_metadata: the reply plus the hidden thoughts, which cost the same."""
    return (getattr(meta, "candidates_token_count", 0) or 0) + (getattr(meta, "thoughts_token_count", 0) or 0)


def client():
    """A google-genai client for the chosen endpoint (Vertex in the Gemini region, else AI Studio with the key)."""
    from google import genai
    if mode() == "ai_studio":
        # vertexai=False: GOOGLE_GENAI_USE_VERTEXAI in the environment must not send the key to Vertex express mode
        return genai.Client(api_key=settings.gemini_api_key, vertexai=False)
    return genai.Client(vertexai=True, project=settings.gcp_project, location=settings.gemini_region())
