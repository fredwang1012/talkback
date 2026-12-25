"""A reply cut off at max_tokens is billed like any other (the input, plus output up to the cap), so it must be counted
in the job's spend even though its text is thrown away and the call is tried again."""
import asyncio

import pytest
from pydantic import BaseModel

from app.enrich.llm import LLM, ClaudeProvider, GeminiProvider, SpendLimit, price_usd


class Out(BaseModel):
    a: int = 0


def _gemini(script):
    """A client that answers each call with the next (finish_reason, text, n_in, n_out, thoughts) of `script(model, n)`."""
    seen = []

    class Models:
        async def generate_content(self, model, contents, config):
            seen.append(model)
            reason, text, n_in, n_out, thoughts = script(model, len(seen))
            meta = type("M", (), {"prompt_token_count": n_in, "candidates_token_count": n_out, "thoughts_token_count": thoughts})()
            return type("R", (), {"text": text, "candidates": [type("C", (), {"finish_reason": reason})()], "usage_metadata": meta})()

    return type("Cl", (), {"aio": type("A", (), {"models": Models()})()})(), seen


def test_a_cut_off_gemini_reply_is_counted_with_the_retry_that_worked():
    client, _ = _gemini(lambda m, n: ("MAX_TOKENS", '{"a', 1000, 300, 700) if n == 1 else ("STOP", '{"a":1}', 1000, 20, 0))
    usage = []
    llm = LLM("gemini", {"gemini": GeminiProvider(client, model="gemini-3.5-flash-lite", fallback="")},
              on_usage=lambda provider, model, n_in, n_out, usd: usage.append((model, n_in, n_out)))
    assert asyncio.run(llm.complete_json("s", "u", Out, "fast", max_tokens=1000)).a == 1
    assert (llm.tokens_in, llm.tokens_out) == (2000, 1020)          # both calls, hidden thoughts included
    assert sorted(usage) == [("gemini-3.5-flash-lite", 1000, 20), ("gemini-3.5-flash-lite", 1000, 1000)]
    want = sum(price_usd("gemini", "fast", i, o, model="gemini-3.5-flash-lite") for i, o in ((1000, 1000), (1000, 20)))
    assert llm.usd == pytest.approx(want)


def test_replies_cut_off_until_the_call_fails_are_still_counted():
    client, _ = _gemini(lambda m, n: ("MAX_TOKENS", "{", 500, 4000, 0))
    llm = LLM("gemini", {"gemini": GeminiProvider(client, model="gemini-3.5-flash-lite", fallback="")})
    with pytest.raises(RuntimeError, match="max_tokens"):
        asyncio.run(llm.complete_json("s", "u", Out, "fast", max_tokens=1000))
    assert (llm.tokens_in, llm.tokens_out, llm.calls) == (1000, 8000, 2)
    assert llm.usd == pytest.approx(2 * price_usd("gemini", "fast", 500, 4000, model="gemini-3.5-flash-lite"))


def test_each_cut_off_reply_is_priced_at_the_model_that_gave_it():
    client, seen = _gemini(lambda m, n: ("MAX_TOKENS", "{", 100, 900, 0) if m == "lite" else ("STOP", '{"a":2}', 100, 10, 0))
    usage = []
    llm = LLM("gemini", {"gemini": GeminiProvider(client, model="lite", fallback="flash")},
              on_usage=lambda provider, model, n_in, n_out, usd: usage.append((model, n_out)))
    assert asyncio.run(llm.complete_json("s", "u", Out, "smart", max_tokens=8000)).a == 2
    assert seen == ["lite", "lite", "flash"]
    assert sorted(usage) == [("flash", 10), ("lite", 900), ("lite", 900)]


def test_a_spend_cap_reached_by_a_cut_off_reply_stops_the_job():
    client, seen = _gemini(lambda m, n: ("MAX_TOKENS", "{", 100, 900, 0) if n == 1 else ("STOP", '{"a":1}', 100, 10, 0))

    def cap(provider, model, n_in, n_out, usd):
        if n_out == 900:
            raise SpendLimit("over the cap")

    llm = LLM("gemini", {"gemini": GeminiProvider(client, model="lite", fallback="")}, on_usage=cap)
    with pytest.raises(SpendLimit):
        asyncio.run(llm.complete_json("s", "u", Out, "fast", max_tokens=1000))
    with pytest.raises(SpendLimit):                                    # and every later call stops at once
        asyncio.run(llm.complete_json("s", "u", Out, "fast", max_tokens=1000))
    assert len(seen) == 2


def test_a_claude_reply_cut_off_at_max_tokens_is_counted():
    class Messages:
        async def create(self, **kw):
            usage = type("U", (), {"input_tokens": 800, "output_tokens": 4000})()
            return type("R", (), {"usage": usage, "stop_reason": "max_tokens", "content": []})()

    llm = LLM("claude", {"claude": ClaudeProvider(type("Cl", (), {"messages": Messages()})())}, fallback=False)
    with pytest.raises(RuntimeError, match="max_tokens"):
        asyncio.run(llm.complete_json("s", "u", Out, "fast", max_tokens=4000))
    assert (llm.tokens_in, llm.tokens_out) == (800, 4000) and llm.usd > 0
