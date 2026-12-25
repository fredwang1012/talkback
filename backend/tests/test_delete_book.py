"""DELETE /api/books/{id}: uploaded books only, owner only, never mid-processing, gone from disk, caches and Vertex.

The card leaves the library at once (book.json goes in the request); the slow part (one Vertex DELETE per chunk, then
the folder) runs as a background task with its status on /status, and a retry resumes it."""
import asyncio

import pytest
from fastapi import BackgroundTasks

from app import deps, indexes, main, processing, users
from app.routes import uploads as uploads_routes
from app.config import settings
from tests.test_per_user import ALICE, BOB, h, pu, token  # noqa: F401  (pu is a fixture)
from tests.test_api import env  # noqa: F401
from tests.test_upload import client, post  # noqa: F401  (client is a fixture)


class FakeStore:
    """delete() returns the ids Vertex refused (VectorStore.delete never raises for HTTP errors)."""
    def __init__(self, fail=False, refuse=()):
        self.deleted, self.fail, self.refuse = [], fail, set(refuse)

    async def delete(self, ids):
        if self.fail:
            raise RuntimeError("boom")
        self.deleted.append(list(ids))
        return [i for i in ids if i in self.refuse]


def upload(client, title="Gone Soon"):
    r = post(client, "a.txt", b"First paragraph here.\n\nSecond paragraph here.\n\nThird.", kind="textbook", title=title)
    assert r.status_code == 202
    return r.json()["book_id"]


def seed_extras(root, bid):
    for rel in (f"cache/avatar/{bid}/c1.mp4", f"portraits/{bid}/cover.png"):
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x")


def test_delete_removes_everything(client, tmp_path):
    bid = upload(client)
    seed_extras(tmp_path, bid)
    client.get(f"/api/books/{bid}")   # warm the body cache
    assert bid in {b["id"] for b in client.get("/api/books").json()}
    r = client.delete(f"/api/books/{bid}")
    assert r.status_code == 202 and r.json() == {"deleted": bid, "status": "deleting"}
    assert bid not in {b["id"] for b in client.get("/api/books").json()}
    assert client.get(f"/api/books/{bid}").status_code == 404
    assert client.get(f"/api/books/{bid}/status").status_code == 404
    assert bid not in deps._book_bodies and bid not in processing._upload_status
    leftovers = [p for p in tmp_path.rglob("*") if bid in p.as_posix()]
    assert leftovers == []   # no folder, upload, avatar clips, portraits left
    assert client.delete(f"/api/books/{bid}").status_code == 404


def test_shipped_and_bad_ids_are_protected(client, tmp_path):
    (tmp_path / "books" / "demo").mkdir(parents=True)
    (tmp_path / "books" / "demo" / "book.json").write_text("{}")
    r = client.delete("/api/books/demo")
    assert r.status_code == 403 and (tmp_path / "books" / "demo" / "book.json").exists()
    assert client.delete("/api/books/u-nope-1").status_code == 404
    assert client.delete("/api/books/..%2Fx").status_code in (404, 405)


@pytest.mark.parametrize("mark", ["processing", "enrich", "job", "claim"])
def test_refused_while_busy(client, tmp_path, mark):
    bid = upload(client)
    if mark == "processing":
        processing._upload_status[bid] = {"status": "processing"}
    elif mark == "enrich":
        processing._upload_status[bid] = {"status": "ready", "enrich": {"status": "running"}}
    elif mark == "job":
        processing._enrich_jobs.add(bid)
    else:
        processing._kind_claims.add(bid)
    try:
        assert client.delete(f"/api/books/{bid}").status_code == 409
        assert (tmp_path / "books" / bid / "book.json").exists()
    finally:
        processing._enrich_jobs.discard(bid)
        processing._kind_claims.discard(bid)
        processing._upload_status.pop(bid, None)


def test_vertex_datapoints_deleted_by_id(client, tmp_path, monkeypatch):
    bid = upload(client)
    monkeypatch.setattr(settings, "retrieval_backend", "vertex")
    store = FakeStore()
    monkeypatch.setattr(indexes, "_vertex_deps", lambda: (object(), store))
    from app.gcp.indexing import datapoint_ids
    expected = datapoint_ids(main.books.load_book(bid))
    assert expected and all(i.startswith(f"{bid}__") for i in expected)
    assert client.delete(f"/api/books/{bid}").status_code == 202
    assert store.deleted == [expected]
    assert not (tmp_path / "books" / bid).exists()


def _orphans(tmp_path):
    from app.gcp import orphans
    return orphans.load()


def test_vertex_partial_failure_still_deletes_the_book_and_records_orphans(client, tmp_path, monkeypatch):
    """A delete never gets stuck on Vertex: the refused ids go to the cleanup list, the files and the book go."""
    bid = upload(client)
    monkeypatch.setattr(settings, "retrieval_backend", "vertex")
    from app.gcp.indexing import datapoint_ids
    expected = datapoint_ids(main.books.load_book(bid))
    store = FakeStore(refuse=expected[:1])
    monkeypatch.setattr(indexes, "_vertex_deps", lambda: (object(), store))
    assert client.delete(f"/api/books/{bid}").status_code == 202
    assert store.deleted == [expected]
    assert not (tmp_path / "books" / bid).exists()
    assert client.get(f"/api/books/{bid}/status").status_code == 404
    assert bid not in {b["id"] for b in client.get("/api/books").json()}
    assert _orphans(tmp_path) == expected[:1]
    assert processing._kind_claims == set() and bid not in processing._deleting


def test_vertex_exception_still_deletes_the_book_and_records_every_id(client, tmp_path, monkeypatch):
    bid = upload(client)
    monkeypatch.setattr(settings, "retrieval_backend", "vertex")
    from app.gcp.indexing import datapoint_ids
    expected = datapoint_ids(main.books.load_book(bid))
    monkeypatch.setattr(indexes, "_vertex_deps", lambda: (object(), FakeStore(fail=True)))
    assert client.delete(f"/api/books/{bid}").status_code == 202
    assert not (tmp_path / "books" / bid).exists()
    assert client.get(f"/api/books/{bid}/status").status_code == 404
    assert _orphans(tmp_path) == expected


def test_orphan_retry_clears_what_vertex_accepts(tmp_path, monkeypatch):
    from app.gcp import orphans
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    orphans.add(["x__1", "x__2", "x__3"])
    orphans.add(["x__2"])   # no duplicates
    assert orphans.load() == ["x__1", "x__2", "x__3"]
    store = FakeStore(refuse=["x__2"])
    asyncio.run(orphans.retry(store))
    assert store.deleted == [["x__1", "x__2", "x__3"]]
    assert orphans.load() == ["x__2"]
    asyncio.run(orphans.retry(FakeStore(fail=True)))   # never raises; the ids stay
    assert orphans.load() == ["x__2"]
    asyncio.run(orphans.retry(FakeStore()))
    assert orphans.load() == [] and not (tmp_path / "cache" / "vertex_orphans.json.tmp").exists()


def test_orphan_list_never_drops_ids_past_the_soft_limit(tmp_path, monkeypatch, caplog):
    from app.gcp import orphans
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(orphans, "MAX_IDS", 5)
    orphans.add([f"a__{i}" for i in range(4)])
    with caplog.at_level("WARNING"):
        orphans.add([f"b__{i}" for i in range(4)])
    assert len(orphans.load()) == 8   # every id is a datapoint that still holds book text: none is dropped
    assert "falling behind" in caplog.text


def test_refused_ids_rotate_to_the_end_so_they_cannot_block_the_rest(tmp_path, monkeypatch):
    from app.gcp import orphans
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    orphans.add(["stuck__1", "stuck__2", "ok__1", "ok__2"])
    store = FakeStore(refuse=["stuck__1", "stuck__2"])
    asyncio.run(orphans.retry(store, limit=2))
    assert orphans.load() == ["ok__1", "ok__2", "stuck__1", "stuck__2"]
    asyncio.run(orphans.retry(FakeStore(), limit=2))
    assert orphans.load() == ["stuck__1", "stuck__2"]   # the others got their turn


def test_orphan_retry_paces_itself_and_takes_a_bounded_batch(tmp_path, monkeypatch):
    from app.gcp import orphans
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    orphans.add([f"a__{i}" for i in range(7)])
    store = FakeStore()
    asyncio.run(orphans.retry(store, limit=3))
    assert store.deleted == [["a__0", "a__1", "a__2"]]
    assert orphans.load() == [f"a__{i}" for i in range(3, 7)]


def test_orphan_loop_runs_on_start_then_every_interval(tmp_path, monkeypatch):
    from app.gcp import orphans
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    orphans.add(["a__1"])
    store, waits = FakeStore(), []

    async def fake_sleep(s):
        waits.append(s)
        if len(waits) == 3:
            raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(orphans.retry_forever(lambda: store, sleep=fake_sleep))
    assert waits == [orphans.START_DELAY_S, orphans.INTERVAL_S, orphans.INTERVAL_S]
    assert store.deleted == [["a__1"]]   # one call: the list is empty afterwards, so no further Vertex calls


def test_partial_disk_failure_still_hides_the_book(client, tmp_path, monkeypatch):
    bid = upload(client)
    import shutil
    real = shutil.rmtree
    monkeypatch.setattr(shutil, "rmtree", lambda *a, **k: None)   # a FUSE tree removal that does nothing
    r = client.delete(f"/api/books/{bid}")
    assert r.status_code == 202
    assert bid not in {b["id"] for b in client.get("/api/books").json()}   # book.json went first
    assert (tmp_path / "books" / bid).is_dir()
    monkeypatch.setattr(shutil, "rmtree", real)
    assert client.delete(f"/api/books/{bid}").status_code == 202   # a retry finishes the job
    assert not (tmp_path / "books" / bid).exists()


def test_only_the_owner_deletes(pu, tmp_path):
    client, _ = pu
    assert client.delete("/api/books/u-alice-1", headers=h(token(BOB))).status_code == 404
    assert client.delete("/api/books/u-alice-1").status_code == 404
    assert (settings.data_dir / "books" / "u-alice-1" / "book.json").exists()
    cast = users.cast_json("u-alice-1", users.Identity(ALICE, users.ns_for(ALICE)))
    cast.parent.mkdir(parents=True, exist_ok=True)
    cast.write_text("{}")
    assert client.delete("/api/books/u-alice-1", headers=h(token(ALICE))).status_code == 202
    assert not (settings.data_dir / "books" / "u-alice-1").exists() and not cast.exists()
    assert (settings.data_dir / "books" / "u-bob-1" / "book.json").exists()   # Bob's book untouched
    assert client.delete("/api/books/demo", headers=h(token(ALICE))).status_code == 403
    assert client.delete("/api/books/hp1", headers=h(token(ALICE))).status_code == 404


def test_anonymous_cannot_delete_even_shared_namespace_uploads(pu):
    client, _ = pu
    r = client.post("/api/books/upload", data={"title": "Anon", "kind": "textbook"},
                    files={"file": ("a.txt", b"Hello there.\n\nSecond paragraph here.", "text/plain")})
    bid = r.json()["book_id"]
    assert (settings.data_dir / "books" / bid / "owner.txt").read_text() == users.PUBLIC_NS
    assert client.delete(f"/api/books/{bid}").status_code == 403
    assert (settings.data_dir / "books" / bid).exists()


def test_owner_marker_must_match_even_for_owner_only_ids(pu):
    client, _ = pu
    (settings.data_dir / "books" / "u-alice-1" / "owner.txt").write_text(users.ns_for(BOB))
    assert client.delete("/api/books/u-alice-1", headers=h(token(ALICE))).status_code == 404
    assert (settings.data_dir / "books" / "u-alice-1" / "book.json").exists()


def test_an_upload_still_being_ingested_is_never_resume_deleted(client, tmp_path):
    """No book.json yet (ingest in flight) must not look like a half-finished delete."""
    bid = "u-inflight-0000abcd"
    d = tmp_path / "books" / bid
    d.mkdir(parents=True)
    (d / "status.json").write_text('{"status": "processing"}')
    processing._upload_status[bid] = {"status": "processing"}
    try:
        assert client.delete(f"/api/books/{bid}").status_code == 409
        assert d.is_dir() and (d / "status.json").exists()
    finally:
        processing._upload_status.pop(bid, None)


def test_an_upload_interrupted_by_a_restart_can_be_deleted(client, tmp_path):
    """status.json still says processing but no job in this process owns it (server restarted mid-ingest): the
    library shows it as interrupted and nothing will ever finish it, so a delete must remove it, not 409 forever."""
    bid = "u-interrupted-0000abcd"
    d = tmp_path / "books" / bid
    d.mkdir(parents=True)
    (d / "status.json").write_text('{"status": "processing", "message": "Reading the PDF"}')
    assert client.delete(f"/api/books/{bid}").status_code == 202
    assert not d.exists()


@pytest.mark.parametrize("restarted", [False, True])
def test_a_failed_upload_keeps_no_original_and_can_be_deleted(client, tmp_path, restarted):
    """The ingest failed: the reader's file is not kept, and the leftover folder can be deleted (not 409 forever)."""
    r = post(client, "broken.pdf", b"%PDF-1.4 not really a pdf", kind="textbook", title="Broken")
    bid = r.json()["book_id"]
    assert client.get(f"/api/books/{bid}/status").json()["status"] == "error"
    assert list((tmp_path / "uploads").glob("*")) == []
    if restarted:   # only status.json says it failed
        processing._upload_status.clear()
    assert client.delete(f"/api/books/{bid}").status_code == 202
    assert [p for p in tmp_path.rglob("*") if bid in p.as_posix()] == []
    assert client.get(f"/api/books/{bid}/status").status_code == 404


def test_a_failed_upload_whose_original_is_still_there_is_removed_whole(client, tmp_path):
    """Uploads that failed before the original was cleaned up: the delete takes the file too."""
    bid = "u-failed-0000abcd"
    d = tmp_path / "books" / bid
    d.mkdir(parents=True)
    (d / "status.json").write_text('{"status": "error", "message": "The file could not be processed."}')
    (tmp_path / "uploads").mkdir(exist_ok=True)
    (tmp_path / "uploads" / f"{bid}.pdf").write_bytes(b"%PDF")
    assert client.delete(f"/api/books/{bid}").status_code == 202
    assert not d.exists() and not (tmp_path / "uploads" / f"{bid}.pdf").exists()


def test_an_original_that_cannot_be_removed_does_not_hide_the_failure(client, monkeypatch):
    from app.ingest import store
    from pathlib import Path
    real = Path.unlink

    def locked(self, *a, **k):
        if self.parent.name == "uploads":
            raise PermissionError("in use")
        return real(self, *a, **k)

    monkeypatch.setattr(store.Path, "unlink", locked)
    bid = post(client, "broken.pdf", b"%PDF-1.4 not really a pdf", title="Broken").json()["book_id"]
    assert client.get(f"/api/books/{bid}/status").json()["status"] == "error"


def test_a_failed_local_delete_leaves_a_tombstone_and_resumes(client, tmp_path, monkeypatch):
    bid = upload(client)
    import shutil
    real = shutil.rmtree
    monkeypatch.setattr(shutil, "rmtree", lambda *a, **k: None)
    assert client.delete(f"/api/books/{bid}").status_code == 202
    assert (tmp_path / "books" / bid / "deleting.json").exists()   # local backend too
    processing._delete_status.clear()   # as after a restart: only the tombstone on disk says "resume"
    monkeypatch.setattr(shutil, "rmtree", real)
    assert client.delete(f"/api/books/{bid}").status_code == 202
    assert not (tmp_path / "books" / bid).exists()


def test_refused_while_vertex_indexing(client, tmp_path):
    bid = upload(client)
    processing._upload_status[bid] = {"status": "ready", "index": {"state": "running", "done": 400, "total": 3000}}
    try:
        assert client.delete(f"/api/books/{bid}").status_code == 409
        assert (tmp_path / "books" / bid / "book.json").exists()
    finally:
        processing._upload_status.pop(bid, None)


def test_the_card_goes_before_the_slow_part_and_a_retry_joins_it(client, tmp_path, monkeypatch):
    """The response comes before the Vertex deletes; a second DELETE meanwhile neither 409s nor deletes twice."""
    bid = upload(client)
    monkeypatch.setattr(settings, "retrieval_backend", "vertex")
    calls = []

    class SlowStore:
        async def delete(self, ids):
            calls.append(len(ids))
            await asyncio.sleep(0.05)

    monkeypatch.setattr(indexes, "_vertex_deps", lambda: (object(), SlowStore()))

    async def run():
        first = BackgroundTasks()
        r = await uploads_routes.delete_book(bid, first)
        assert r.status_code == 202 and calls == []   # answered before any Vertex call
        assert bid not in {b["id"] for b in main.books.list_books()}
        assert uploads_routes.book_status(bid)["status"] == "deleting"
        job = asyncio.ensure_future(first())
        await asyncio.sleep(0.01)   # the job is now inside the slow Vertex delete
        second = BackgroundTasks()
        r2 = await uploads_routes.delete_book(bid, second)
        assert r2.status_code == 202
        await second()
        await job

    asyncio.run(run())
    assert calls != [] and len(calls) == 1 and not (tmp_path / "books" / bid).exists()
    assert processing._deleting == {} and processing._kind_claims == set()


def test_a_reupload_during_a_delete_is_a_new_book(client, tmp_path, monkeypatch):
    bid = upload(client, title="Same Title")

    async def run():
        bg = BackgroundTasks()
        await uploads_routes.delete_book(bid, bg)
        return bg

    bg = asyncio.run(run())
    same = post(client, "a.txt", b"First paragraph here.\n\nSecond paragraph here.\n\nThird.", kind="textbook")
    assert same.status_code == 409 and same.json()["reason"] == "deleting"   # the same file waits for the delete (#82)
    r = post(client, "b.txt", b"Another file.\n\nWith the same title.", kind="textbook", title="Same Title")
    new = r.json()["book_id"]   # a different file while the old one is still being removed
    assert new != bid
    asyncio.run(bg())
    assert not (tmp_path / "books" / bid).exists()
    assert (tmp_path / "books" / new / "book.json").exists()
    assert new in {b["id"] for b in client.get("/api/books").json()}


def test_start_enrichment_refused_during_a_delete(client):
    bid = upload(client)
    processing._upload_status[bid] = {"status": "ready", "enrich": {"status": "awaiting_confirmation"}}
    processing._kind_claims.add(bid)
    try:
        assert client.post(f"/api/books/{bid}/enrich").status_code == 409
    finally:
        processing._kind_claims.discard(bid)
        processing._upload_status.pop(bid, None)
