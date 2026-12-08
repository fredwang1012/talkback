"""Pre-rendered avatar clips of a book's lines (cache/avatar/<book id>): which chunks have one, and the clip."""
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from .. import books, users
from ..voiceface import deps as vdeps
from ..config import settings


router = APIRouter()


def _avatar_dir(book_id: str) -> Path:
    return settings.data_dir / "cache" / "avatar" / book_id


def _guard_avatar_book(book_id: str) -> None:
    """Book clips live in cache/avatar/<book id>, next to the shared lip-sync folder "talk". With PER_USER only real,
    visible books get that far, so no book id can reach another account's clips through a reserved folder name."""
    users.guard_book(book_id)
    if settings.per_user and (book_id in ("talk", "books") or books.load_book(book_id) is None):
        raise HTTPException(404, "Book not found")


@router.get("/api/avatars/{book_id}")
def list_avatars(book_id: str):
    """Chunk ids that have a pre-rendered avatar clip, so the reader only asks for clips that exist."""
    if not vdeps._SAFE_NAME.match(book_id):
        raise HTTPException(404, "Book not found")
    _guard_avatar_book(book_id)
    d = _avatar_dir(book_id)
    return sorted(p.stem for p in d.glob("*.mp4")) if d.is_dir() else []


@router.get("/api/avatar/{chunk_id}")
def avatar(chunk_id: str, book: str):
    if not (vdeps._SAFE_NAME.match(chunk_id) and vdeps._SAFE_NAME.match(book)):
        raise HTTPException(404, "No avatar clip")
    _guard_avatar_book(book)
    path = _avatar_dir(book) / f"{chunk_id}.mp4"
    if not path.is_file():
        raise HTTPException(404, "No avatar clip for this line")
    return FileResponse(path, media_type="video/mp4")
