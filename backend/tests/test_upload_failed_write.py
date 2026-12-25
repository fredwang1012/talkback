"""An upload that cannot be saved (disk full, the uploads folder not writable) leaves nothing behind: before, its
empty book folder and a partly written copy of the file stayed for good, hidden from the library and from delete."""
from pathlib import Path

import pytest

from app import ingest_upload, processing
from app.config import settings

from .test_novel_pipeline import client, upload  # noqa: F401


def _left(tmp: Path) -> list[str]:
    books = [p.name for p in (tmp / "books").glob("*")] if (tmp / "books").is_dir() else []
    files = [p.name for p in (tmp / "uploads").glob("*")] if (tmp / "uploads").is_dir() else []
    return books + files


def test_a_file_that_cannot_be_written_leaves_no_folder(client, monkeypatch):  # noqa: F811
    real = Path.write_bytes

    def full(self, data):
        if self.parent.name == "uploads":
            real(self, data[:10])                       # part of it lands, then the disk is full
            raise OSError(28, "No space left on device")
        return real(self, data)

    monkeypatch.setattr(Path, "write_bytes", full)
    with pytest.raises(OSError):
        upload(client)
    assert _left(settings.data_dir) == []
    assert processing._hash_claims == {} and processing._ingest_guard.acquire() is not None


def test_a_failure_after_the_file_was_written_leaves_nothing_either(client, monkeypatch):  # noqa: F811
    def boom(*a, **k):
        raise OSError("read-only file system")

    monkeypatch.setattr(ingest_upload, "record_upload_hash", boom)
    with pytest.raises(OSError):
        upload(client)
    assert _left(settings.data_dir) == []


def test_the_same_file_can_be_added_once_the_disk_has_room(client, monkeypatch):  # noqa: F811
    real = Path.write_bytes
    fail = [True]

    def full(self, data):
        if fail[0] and self.parent.name == "uploads":
            raise OSError(28, "No space left on device")
        return real(self, data)

    monkeypatch.setattr(Path, "write_bytes", full)
    with pytest.raises(OSError):
        upload(client)
    fail[0] = False
    r = upload(client)
    assert r.status_code == 202
    assert [p.name for p in (settings.data_dir / "books").glob("*")] == [r.json()["book_id"]]
