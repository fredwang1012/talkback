"""Worker threads for slow blocking work, apart from asyncio's default pool.

`asyncio.to_thread` shares one small pool (CPU count + 4 threads: 5 or 6 on a small Cloud Run instance) between
everything, and once it is full every caller waits, a page load included. So long work runs on pools of its own, each
with a fixed number of threads: a full pool only makes the same kind of work wait. Quick file reads and writes stay on
`asyncio.to_thread`.
"""
import asyncio
import contextvars
import functools
from concurrent.futures import ThreadPoolExecutor

# Threads start on first use. PDF parsing, equation crops and local embedding are CPU work: a few at a time.
INGEST = ThreadPoolExecutor(3, thread_name_prefix="ingest")         # parse, chunk and publish uploads; re-reads
EQUATIONS = ThreadPoolExecutor(2, thread_name_prefix="equations")   # equation pictures: minutes for a big textbook
EMBED = ThreadPoolExecutor(10, thread_name_prefix="embed")          # a book's passages (2 Vertex jobs, 5 calls each)
SEARCH = ThreadPoolExecutor(8, thread_name_prefix="search")         # a reader's question: never behind a book's passages
DESCRIBE = ThreadPoolExecutor(2, thread_name_prefix="describe")     # title and author for the Add book form


async def run(pool: ThreadPoolExecutor, fn, /, *args, **kwargs):
    """`asyncio.to_thread` on `pool`: the caller's context variables (who is signed in) are kept."""
    ctx = contextvars.copy_context()
    return await asyncio.get_running_loop().run_in_executor(pool, functools.partial(ctx.run, fn, *args, **kwargs))
