"""Shared by the voice and face routes (and by the book routes that speak): the one Boson client, the rate limits of
the voice and face routes, rate keys, the access gate and Boson error mapping. One instance of each, so a test
patching deps.<name> here reaches every route."""
import re
import secrets
from pathlib import Path

from fastapi import Header, HTTPException, Request

from .. import users
from ..config import settings
from ..ratelimit import TokenBucket, client_ip
from .boson import BosonClient, BosonError


def _lipsync_dir() -> Path:
    """Lip-sync clips: shared cache/avatar/talk, or the caller's own folder with PER_USER."""
    return users.lipsync_dir()


boson = BosonClient()
token_bucket = TokenBucket(capacity=10, per_seconds=60)
tts_bucket = TokenBucket(capacity=120, per_seconds=60)   # only cache misses (real Boson calls) consume this
clone_bucket = TokenBucket(capacity=5, per_seconds=60)
avatar_bucket = TokenBucket(capacity=12, per_seconds=60)  # every render spends Boson avatar credit
clip_bucket = TokenBucket(capacity=6, per_seconds=60)  # #80 answer clip downloads: free, but each joins up to 80 MB on the CPU
live_avatar_bucket = TokenBucket(capacity=6, per_seconds=60)  # session starts per IP / account (each holds a paid slot)
face_bucket = TokenBucket(capacity=10, per_seconds=60)  # uploads write to disk
read_bucket = TokenBucket(capacity=30, per_seconds=60)  # /api/read/chunks: free, but each cuts up to 50,000 characters


def rate_key(request: Request) -> str:
    """Rate-limit key: the signed-in account with PER_USER, else the client address."""
    return users.rate_key(request, client_ip(request))


def require_access(x_talkback_token: str | None = Header(default=None)) -> None:
    """Opt-in gate for endpoints that spend Boson credit: set TALKBACK_ACCESS_TOKEN for any public deployment."""
    expected = settings.access_token
    # compared as bytes: compare_digest raises on a str with non-ASCII characters (a mistyped code would be a 500)
    if expected and not secrets.compare_digest((x_talkback_token or "").encode(), expected.encode()):
        raise HTTPException(401, "Missing or invalid access token.")


def boson_http_error(e: BosonError | RuntimeError) -> HTTPException:
    """Turn Boson failures into readable API errors. insufficient_quota is a billing problem, not a retry."""
    if isinstance(e, RuntimeError):
        return HTTPException(503, str(e))
    if e.type == "insufficient_quota":
        return HTTPException(402, f"Boson billing refused the request ({e.code or 'insufficient_quota'}): {e.message}")
    if e.type == "rate_limit_error":
        return HTTPException(429, "Boson is rate limiting requests; try again shortly.")
    if e.status in (400, 403):
        return HTTPException(502, f"Boson rejected the request: {e.message}")
    return HTTPException(502, f"Boson error ({e.type}): {e.message}")


_SAFE_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")  # avatar folders and cast settings: a book id / chunk id from the URL
