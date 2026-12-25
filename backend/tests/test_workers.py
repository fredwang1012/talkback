"""Slow work (ingest, equation crops, embeddings) runs on its own threads: it must never make other requests wait."""
import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest

from app import local_index, main, processing, users
from app.config import settings
from app.ingest import store
from app.retrieval import Chunk
from tests.test_api import env  # noqa: F401  (fixture used by client)
from tests.test_upload import client  # noqa: F401
from tests.test_per_user import ALICE, h, pu, token  # noqa: F401


async def get(url, headers=None):
    transport = httpx.ASGITransport(app=main.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        return await asyncio.wait_for(c.get(url, headers=headers), 5)


class Blocked:
    """A blocking call that waits until released and counts how many run at once."""
    def __init__(self):
        self.go, self.running = threading.Event(), 0

    def __call__(self, *a, **k):
        self.running += 1
        self.go.wait(20)
        raise RuntimeError("released")

    async def reached(self, n):
        for _ in range(500):
            if self.running >= n:
                return
            await asyncio.sleep(0.01)
        raise AssertionError(f"only {self.running} running")


CHUNKS = [Chunk(id="c1", para_start=0, para_end=0, text="Hello.")]


async def _while_blocked(jobs, blocked, check, n=1):
    """Run `check` while `jobs` sit in blocked threads, with a default pool of ONE thread (a small server's is tiny)."""
    asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(1))
    tasks = [asyncio.ensure_future(j) for j in jobs]
    try:
        await blocked.reached(n)
        return await check()
    finally:
        blocked.go.set()
        await asyncio.gather(*tasks, return_exceptions=True)


def _library():
    async def check():
        await asyncio.wait_for(asyncio.to_thread(lambda: None), 5)   # the shared threads are free
        r = await get("/api/books")
        assert r.status_code == 200
    return check


def test_a_request_completes_while_uploads_fill_their_threads(client, monkeypatch):
    blocked = Blocked()
    monkeypatch.setattr(processing.ingest_upload, "process_upload", blocked)
    jobs = lambda: [processing._ingest_work(f"u-x-{i}", "T", "", "textbook", b"Hi.", ".txt") for i in range(8)]  # noqa: E731

    async def go():
        from app import workers
        await _while_blocked(jobs(), blocked, _library(), n=workers.INGEST._max_workers)
        assert blocked.running == 8   # the others waited for a thread, then ran
    asyncio.run(go())


def test_a_request_completes_while_equations_are_cropped(client, monkeypatch):
    blocked = Blocked()
    monkeypatch.setattr(processing.ingest_upload, "render_equations", blocked)
    asyncio.run(_while_blocked([processing._equations_job("u-x-1", b"")], blocked, _library()))


def test_a_request_and_a_question_complete_while_books_are_embedded(client, monkeypatch):
    from app.gcp import indexing
    from app import retrieval
    blocked = Blocked()

    class Embedder:
        embed_passages = embed_documents = staticmethod(blocked)

    class Index:
        def search(self, query, reader_para, k, spoiler_safe=True):
            return []

    book = store.books.Book.model_construct(id="b", kind="novel", title="T", paragraphs=[], sections=[], characters=[])

    async def check():
        await _library()()
        monkeypatch.setattr(retrieval, "_clamp", lambda *a: (True, 0))
        monkeypatch.setattr(retrieval, "_finish", lambda *a, **k: "found")
        assert await asyncio.wait_for(retrieval.aretrieve(book, Index(), "who?", 0), 5) == "found"

    jobs = lambda: ([indexing.index_book(book, CHUNKS * 500, Embedder(), None) for _ in range(3)]   # noqa: E731
                    + [local_index.embed_chunks(CHUNKS, Embedder())])

    async def go():
        from app import workers
        await _while_blocked(jobs(), blocked, check, n=workers.EMBED._max_workers)
    asyncio.run(go())


def test_the_signed_in_account_reaches_the_worker_thread(monkeypatch):
    from app import workers
    me = users.Identity("a@b.c", "ns1")

    async def go():
        users._current.set(me)
        return await workers.run(workers.INGEST, users.current)
    assert asyncio.run(go()) == me


# ---- identity: inline unless Google's keys may have to be fetched ----

@pytest.fixture
def no_threads(monkeypatch):
    async def refuse(*a, **k):
        raise AssertionError("a thread was used")
    return lambda: monkeypatch.setattr(users.asyncio, "to_thread", refuse)


def test_identity_is_inline_when_accounts_are_off(monkeypatch, no_threads):
    monkeypatch.setattr(settings, "per_user", False)
    no_threads()
    assert asyncio.run(users.identify_async({users.IAP_HEADER: "whatever"})) == users.LOCAL


def test_identity_uses_a_thread_for_a_first_check_only(pu, monkeypatch):
    used = []
    real = asyncio.to_thread

    async def spy(fn, *a, **k):
        used.append(fn)
        return await real(fn, *a, **k)

    monkeypatch.setattr(users.asyncio, "to_thread", spy)
    headers = h(token(ALICE))
    assert asyncio.run(users.identify_async({})) == users.ANONYMOUS and used == []
    assert asyncio.run(users.identify_async(headers)).email == ALICE and len(used) == 1
    assert asyncio.run(users.identify_async(headers)).email == ALICE and len(used) == 1   # known now: no thread
    later = time.monotonic() + users.RESULT_TTL + 1
    monkeypatch.setattr(users.time, "monotonic", lambda: later)
    assert asyncio.run(users.identify_async(headers)).email == ALICE and len(used) == 2   # expired: checked again


def test_a_known_bad_token_is_refused_inline(pu, no_threads):
    bad = {users.IAP_HEADER: "junk"}
    with pytest.raises(users.HTTPException):
        asyncio.run(users.identify_async(bad))
    no_threads()
    with pytest.raises(users.HTTPException) as e:
        asyncio.run(users.identify_async(bad))
    assert e.value.status_code == 401
