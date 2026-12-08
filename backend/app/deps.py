"""Shared by the book routers: their token buckets, the answer backend and the served book bodies (one instance of
each, so a test patching deps.<name> reaches every route). The Boson client and the voice and face rate limits live
in voiceface.deps; the rate key and the access gate are defined there too and re-exported here."""
from . import public_client
from .config import settings
from .ratelimit import TokenBucket
from .schema import Book
from .voiceface.deps import _SAFE_NAME, rate_key, require_access  # noqa: F401  (re-exported for the book routes)

answer_bucket = TokenBucket(capacity=20, per_seconds=60)  # every /api/answer call spends Gemini credit
retrieve_bucket = TokenBucket(capacity=30, per_seconds=60)  # vertex retrieval spends embedding + search credit
translate_bucket = TokenBucket(capacity=60, per_seconds=60)  # paragraph translations that miss the cache (Gemini credit)
upload_bucket = TokenBucket(capacity=6, per_seconds=60)  # uploads per IP (a multi-file drop; UPLOAD_QUEUE_MAX)
describe_bucket = TokenBucket(capacity=12, per_seconds=60)  # per IP / account: each may cost one Gemini Flash call
face_detect_bucket = TokenBucket(capacity=12, per_seconds=60)  # per IP / account: each may cost one Gemini Flash call


def _public_answers() -> bool:
    """Typed/Gemini answers go through the public API: it is configured and this machine has no LLM of its own."""
    return settings.answer_backend is None and settings.retrieval_backend != "vertex" and public_client.active()


def answer_backend() -> str:
    """"gemini" when /api/answer writes the answers (locally, or through the public API while it answers), else "realtime"."""
    if _public_answers() and public_client.answers_available():
        return "gemini"
    return settings.effective_answer_backend


# GET /api/books/{id} serves these; a delete (processing._forget_book) drops its entry.
_book_bodies: dict[str, tuple[Book, bytes, bytes]] = {}  # book id -> (book object, json, gzipped json)
