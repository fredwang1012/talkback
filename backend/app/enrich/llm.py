"""One small LLM interface for the upload pipeline and the preprocess scripts: Gemini on Vertex (the default) or Claude.

`LLM.complete_json(system, user, schema_model, tier)` returns a validated pydantic object. Tiers: "fast" (Haiku /
the Gemini enrichment model) and "smart" (Sonnet / the same Gemini model). With Claude, an out-of-credit error (insufficient_quota, billing,
402, "credit balance is too low"), auth errors (401/403) and persistent overload/5xx switch the rest of the job to
Gemini; Claude being unavailable never breaks an upload. Token usage is priced per model and reported through `on_usage`.
"""
import asyncio
import logging
import time
from typing import Callable, Protocol, TypeVar

from pydantic import BaseModel

from .. import gemini
from .. import pacer as pacing
from ..config import settings
from .. import usage as usage_log

log = logging.getLogger("talkback.enrich")
T = TypeVar("T", bound=BaseModel)

# $ per 1M tokens (input, output). Claude prices as in preprocess/llm.py (prompts under 100K tokens).
CLAUDE_MODELS = {"fast": "claude-haiku-5-5", "smart": "claude-sonnet-5-5"}
PRICES: dict[str, dict[str, tuple[float, float]]] = {
    "claude": {"fast": (0.10, 0.50), "smart": (2.00, 10.00)},
}
# Gemini on Vertex AI, standard (online) text prices per 1M tokens, the same below and above 200K input tokens
# (cloud.google.com/vertex-ai/generative-ai/pricing, read 2026-10-24; 3.5 Flash-Lite added 2026-12-11, 3.1 Flash-Lite
# 2026-12-22). The Gemini API charges the same. The Gemini 3 rows are global-endpoint prices: a regional Vertex
# endpoint charges 10% more (3.5 Flash-Lite: 0.33, 2.75). Priced by the model that ran, whatever the tier.
# Longest prefix wins ("gemini-2.5-flash-lite-001" is Flash-Lite); an unknown model is priced as 3.5 Flash-Lite.
GEMINI_PRICES: dict[str, tuple[float, float]] = {
    "gemini-3.5-flash-lite": (0.30, 2.50),
    "gemini-3.1-flash-lite": (0.25, 1.50),   # a cheaper ENRICH_GEMINI_MODEL / TRANSLATE_MODEL (retires 2027-05-07 or later)
    "gemini-2.5-flash": (0.30, 2.50),   # shut down (config.py); kept so usage logged under this name is still priced
    "gemini-2.5-flash-lite": (0.10, 0.40),   # retired on Vertex AI 2026-10-20; kept for the same reason
}
GEMINI_DEFAULT_PRICE = GEMINI_PRICES["gemini-3.5-flash-lite"]
CHARS_PER_TOKEN = 3.5  # prose, measured roughly on the HP books (~3 to 4)


class LLMRefusal(Exception):
    """The model refused to answer."""


class ProviderUnavailable(Exception):
    """The provider cannot serve the job (credit, auth, persistent overload); with Claude the job moves to Gemini."""

    def __init__(self, reason: str, detail: str = ""):
        super().__init__(detail or reason)
        self.reason = reason


class QuotaError(ProviderUnavailable):
    """The provider's credit or quota is exhausted (never retried)."""

    def __init__(self, detail: str = ""):
        super().__init__("out of credit", detail)


class SpendLimit(Exception):
    """A spend cap was reached; the job stops. Deliberately not a RuntimeError (callers fall back on those)."""


class Raw(BaseModel):
    text: str
    in_tokens: int
    out_tokens: int
    model: str


class Provider(Protocol):
    """A provider may keep `cut_off`: the usage of replies it threw away because they stopped at max_tokens. They were
    billed like any other reply, so LLM counts them (and empties the list) after every call."""
    name: str

    async def complete(self, system: str, user: str, schema: dict, tier: str, max_tokens: int, effort: str) -> Raw: ...


def enrich_gemini_model() -> str:
    """The Gemini model book processing runs on (GeminiProvider's default)."""
    return settings.enrich_gemini_model or settings.gemini_model


def gemini_prices(model: str) -> tuple[float, float]:
    """($ input, $ output) per 1M tokens for a Gemini model id (a "publishers/google/models/" path is fine)."""
    name = model.rsplit("/", 1)[-1].lower()
    best = max((k for k in GEMINI_PRICES if name.startswith(k)), key=len, default=None)
    return GEMINI_PRICES[best] if best else GEMINI_DEFAULT_PRICE


def price_usd(provider: str, tier: str, in_tokens: int, out_tokens: int, *, model: str | None = None) -> float:
    """Cost of a call. Gemini is priced by `model` (default: the enrichment model), Claude by tier."""
    if provider == "gemini":
        pin, pout = gemini_prices(model or enrich_gemini_model())
    else:
        pin, pout = PRICES[provider][tier]
    return (in_tokens * pin + out_tokens * pout) / 1e6


def estimate_usd(provider: str, tier: str, in_chars: float, out_tokens: float, *, model: str | None = None) -> float:
    """Cost of in_chars of input and out_tokens of output in total (Gemini: at `model`, default the enrichment model)."""
    return price_usd(provider, tier, int(in_chars / CHARS_PER_TOKEN), int(out_tokens), model=model)


def unavailable_reason(exc: BaseException) -> str | None:
    """Why Claude is unusable for the rest of the job (None: an ordinary error, no switch).

    Out of credit, bad or unauthorised key (401/403), still rate limited (429) or overloaded / failing (5xx, 529,
    connection errors) after the SDK's own retries.
    """
    import anthropic
    if is_quota_error(exc):
        return "out of credit"
    if isinstance(exc, anthropic.APIStatusError):
        if exc.status_code in (401, 403):
            return "authentication failed"
        if exc.status_code == 429 or exc.status_code >= 500:
            return f"unavailable (HTTP {exc.status_code})"
    if isinstance(exc, (anthropic.APIConnectionError, anthropic.APITimeoutError)):
        return "unreachable"
    return None


def no_llm_available(exc: BaseException | None) -> bool:
    """True when `exc` means no model can run at all: no credentials, or every provider unusable (not a one-off error)."""
    while exc is not None:
        if type(exc).__name__ in ("DefaultCredentialsError", "RefreshError", "PermissionDenied", "Unauthenticated"):
            return True
        if isinstance(exc, RuntimeError) and "provider is unavailable" in str(exc):
            return True
        exc = exc.__cause__
    return False


def is_quota_error(exc: BaseException) -> bool:
    """Anthropic out-of-credit shapes: HTTP 402, error.type insufficient_quota/billing_error, or the credit message."""
    import anthropic
    if not isinstance(exc, anthropic.APIStatusError):
        return False
    if exc.status_code == 402:
        return True
    body = exc.body if isinstance(exc.body, dict) else {}
    err = body.get("error") if isinstance(body.get("error"), dict) else body
    etype = (err or {}).get("type")
    if etype in ("insufficient_quota", "billing_error"):
        return True
    msg = (str((err or {}).get("message", "")) + " " + str(getattr(exc, "message", ""))).lower()
    return exc.status_code in (400, 403) and ("credit balance" in msg or "billing" in msg)


class ClaudeProvider:
    name = "claude"

    def __init__(self, client=None):
        if client is None:
            from anthropic import AsyncAnthropic
            client = AsyncAnthropic(api_key=settings.anthropic_api_key, max_retries=5)  # SDK retries 429/5xx
        self.client = client
        self.cut_off: list[Raw] = []

    async def complete(self, system, user, schema, tier, max_tokens, effort) -> Raw:
        model = CLAUDE_MODELS[tier]
        try:
            resp = await self.client.messages.create(
                model=model, max_tokens=max_tokens, system=system,
                messages=[{"role": "user", "content": user}],  # ends with a user turn: no prefill; no temperature
                output_config={"effort": effort, "format": {"type": "json_schema", "schema": schema}},
            )
        except Exception as e:
            reason = unavailable_reason(e)
            if reason == "out of credit":
                raise QuotaError(str(e)) from e
            if reason:
                raise ProviderUnavailable(reason, str(e)) from e
            raise
        n_in, n_out = resp.usage.input_tokens, resp.usage.output_tokens
        if resp.stop_reason == "refusal":
            raise LLMRefusal(f"{model} refused")
        if resp.stop_reason == "max_tokens":
            self.cut_off.append(Raw(text="", in_tokens=n_in, out_tokens=n_out, model=model))  # billed all the same
            raise RuntimeError(f"{model} hit max_tokens={max_tokens}")
        text = next((b.text for b in resp.content if b.type == "text"), "")  # select by type, never by index
        return Raw(text=text, in_tokens=n_in, out_tokens=n_out, model=model)


THINKING_TOKENS = 8192   # room in max_output_tokens for the hidden thoughts of a model that cannot switch them off


def output_cap(model: str, max_tokens: int) -> int:
    """The max_output_tokens a Gemini JSON call asking for `max_tokens` is sent with, so the most its reply can bill:
    1,024 at least, plus THINKING_TOKENS on a model whose hidden thoughts count against the cap (Gemini 3 and later)."""
    return max(max_tokens, 1024) + (0 if gemini.thinking_off(model) else THINKING_TOKENS)


class _CutOff(Exception):
    """Gemini stopped at max_output_tokens (finish_reason MAX_TOKENS): the JSON is incomplete."""


class _TooLong(RuntimeError):
    """A reply still cut off after the doubled retry (a RuntimeError, as callers have always seen it)."""


class GeminiProvider:
    """Gemini on Vertex AI (the enrichment model, ENRICH_GEMINI_MODEL or GEMINI_MODEL; project and region from settings),
    JSON output.

    When the enrichment model differs from GEMINI_MODEL, GEMINI_MODEL is the fallback for a reply the enrichment model
    cuts off for length twice (the cast of a long novel; a handful of calls per book). With ENRICH_FALLBACK_ON_429 a
    call it keeps refusing with 429s also goes to the fallback (Vertex capacity is per model), and for COOL_S after such
    a give-up every call goes straight there. Off by default: Flash costs several times Flash-Lite, so a busy Flash-Lite
    would move a whole book onto it; waiting is slower but cheap."""
    name = "gemini"
    RETRIES = pacing.BACKGROUND["attempts"]   # 6 attempts: 429s, 5xx and network errors, backoff to 30 s + jitter
    PRIMARY_ATTEMPTS = 3   # with a fallback, give up on a throttled enrichment model after ~3-6 s of backoff
    COOL_S = 60.0
    priority: pacing.Priority = "background"     # queued behind Talk answers and translations in the shared pacer

    def __init__(self, client=None, model: str | None = None, sleep=None, pacer: "pacing.Pacer | None" = None,
                 fallback: str | None = None, clock=time.monotonic):
        self.client = client or gemini.client()
        self.model = model or enrich_gemini_model()
        self.fallback = fallback if fallback is not None else (
            settings.gemini_model if settings.gemini_model and settings.gemini_model != self.model else "")
        self._sleep = sleep
        self._pacer = pacer
        self._clock = clock
        self._cool_until = 0.0
        self.cut_off: list[Raw] = []

    MAX_TOKENS_CAP = 16000   # a reply cut off for length is retried once with twice the room, up to this

    async def complete(self, system, user, schema, tier, max_tokens, effort) -> Raw:
        if not self.fallback:
            return await self._complete_model(self.model, system, user, schema, max_tokens, self.RETRIES)
        on_429 = settings.enrich_fallback_on_429
        if on_429 and self._clock() < self._cool_until:
            return await self._complete_model(self.fallback, system, user, schema, max_tokens, self.RETRIES)
        try:
            return await self._complete_model(self.model, system, user, schema, max_tokens,
                                              self.PRIMARY_ATTEMPTS if on_429 else self.RETRIES)
        except Exception as e:
            cut = isinstance(e, _TooLong)
            if not cut and not (on_429 and pacing.is_rate_limited(e)):
                raise
            if cut:
                log.warning("%s cut off twice; sending this call to %s", self.model, self.fallback)
            else:
                if self._clock() >= self._cool_until:   # one line per switch, not one per call already in flight
                    log.warning("%s rate limited; using %s for %.0f s", self.model, self.fallback, self.COOL_S)
                self._cool_until = self._clock() + self.COOL_S
            return await self._complete_model(self.fallback, system, user, schema, max_tokens, self.RETRIES)

    async def complete_again(self, system, user, schema, tier, max_tokens, effort) -> Raw:
        """A second try after a reply that was not valid JSON: on the fallback model when there is one."""
        return await self._complete_model(self.fallback or self.model, system, user, schema, max_tokens, self.RETRIES)

    async def _complete_model(self, model, system, user, schema, max_tokens, attempts) -> Raw:
        try:
            return await self._complete_once(model, system, user, schema, max_tokens, attempts)
        except _CutOff:
            bigger = min(max_tokens * 2, self.MAX_TOKENS_CAP)
            if bigger <= max_tokens:
                raise _TooLong(f"{model} hit max_tokens={max_tokens}") from None
            log.warning("gemini reply cut off at max_tokens=%d; retrying with %d", max_tokens, bigger)
            try:
                return await self._complete_once(model, system, user, schema, bigger, attempts)
            except _CutOff:
                raise _TooLong(f"{model} hit max_tokens={bigger}") from None

    async def _complete_once(self, model, system, user, schema, max_tokens, attempts) -> Raw:
        from google.genai import types
        # Only Gemini 2.5 is sent thinking_budget=0 (gemini.thinking_off). If a model rejects it anyway, drop it and
        # retry once.
        thinking = bool(gemini.thinking_off(model))

        def config():
            # Gemini 3 cannot switch thinking off and spends the output cap on hidden thoughts, so leave room for them.
            return types.GenerateContentConfig(
                system_instruction=system, max_output_tokens=max(max_tokens, 1024) + (0 if thinking else THINKING_TOKENS),
                response_mime_type="application/json", response_json_schema=schema,
                **(gemini.thinking_off(model) if thinking else {}),
            )

        async def once():
            nonlocal thinking
            try:
                return await self.client.aio.models.generate_content(model=model, contents=user, config=config())
            except Exception as e:
                if not thinking or "Thinking budget is not supported" not in str(e):
                    raise
                thinking = False
            return await self.client.aio.models.generate_content(model=model, contents=user, config=config())

        resp = await (self._pacer or pacing.for_model(model)).call(once, priority=self.priority, what="gemini call",
                                                                   attempts=attempts, sleep=self._sleep)
        meta = getattr(resp, "usage_metadata", None)
        n_in = (getattr(meta, "prompt_token_count", 0) or 0) if meta else 0
        n_out = gemini.output_tokens(meta)
        cands = getattr(resp, "candidates", None) or []
        reason = str(getattr(cands[0], "finish_reason", "") or "") if cands else ""
        if any(w in reason for w in ("SAFETY", "PROHIBITED", "BLOCKLIST")) or (not cands and getattr(resp, "prompt_feedback", None)):
            raise LLMRefusal(f"{model} refused ({reason})")
        if "MAX_TOKENS" in reason:
            self.cut_off.append(Raw(text="", in_tokens=n_in, out_tokens=n_out, model=model))  # billed all the same
            raise _CutOff()
        return Raw(text=resp.text or "", in_tokens=n_in, out_tokens=n_out, model=model)


UsageHook = Callable[[str, str, int, int, float], None]  # provider, model, in_tokens, out_tokens, usd


class LLM:
    """Provider switch with a concurrency limit, usage metering and automatic Claude -> Gemini fallback."""

    def __init__(self, primary: str = "gemini", providers: dict[str, Provider] | None = None, *,
                 concurrency: int | None = None, on_usage: UsageHook | None = None, fallback: bool = True):
        self.providers: dict[str, Provider] = providers if providers is not None else {}
        self.active = primary
        self.fallback = fallback
        self.on_usage = on_usage
        self.concurrency = concurrency or settings.upload_concurrency
        self.sem = asyncio.Semaphore(self.concurrency)
        self.in_flight = self.peak = 0
        self.usd = 0.0
        self.calls = 0
        self.tokens_in = self.tokens_out = 0
        self.switched = False
        self.stopped: Exception | None = None  # set to stop the job (spend cap): later calls raise it at once

    def provider(self, name: str) -> Provider:
        if name not in self.providers:
            self.providers[name] = ClaudeProvider() if name == "claude" else GeminiProvider()
        return self.providers[name]

    def _record(self, provider: str, tier: str, raw: Raw) -> None:
        usd = price_usd(provider, tier, raw.in_tokens, raw.out_tokens, model=raw.model)
        self.usd += usd
        self.calls += 1
        self.tokens_in += raw.in_tokens
        self.tokens_out += raw.out_tokens
        if provider == "claude":
            usage_log.record("anthropic", raw.model, input_tokens=raw.in_tokens, output_tokens=raw.out_tokens, usd=round(usd, 6))
        else:
            usage_log.record("llm", raw.model, prompt_tokens=raw.in_tokens, output_tokens=raw.out_tokens)
        if self.on_usage:
            self.on_usage(provider, raw.model, raw.in_tokens, raw.out_tokens, usd)  # may raise SpendLimit

    def _record_cut_off(self, provider: str, tier: str) -> None:
        """Counts the replies the provider threw away for length since the last call (each at its own model's price).
        Before, only the reply a call ended with was counted, so the dearest replies of a job, those that ran to the
        output cap, were missing from its spend and from the caps that read it. May raise SpendLimit."""
        waste = getattr(self.provider(provider), "cut_off", None)
        limit: SpendLimit | None = None
        while waste:
            try:
                self._record(provider, tier, waste.pop(0))
            except SpendLimit as e:
                limit = limit or e
        if limit is not None:
            raise limit

    async def complete_json(self, system: str, user: str, schema_model: type[T], tier: str = "fast", *,
                            max_tokens: int = 4000, effort: str = "low") -> T:
        schema = schema_model.model_json_schema()
        while True:
            if self.stopped is not None:
                raise self.stopped
            name = self.active
            async with self.sem:
                self.in_flight += 1
                self.peak = max(self.peak, self.in_flight)
                try:
                    raw = await self.provider(name).complete(system, user, schema, tier, max_tokens, effort)
                except ProviderUnavailable as e:
                    if name == "claude" and self.fallback:
                        if not self.switched:
                            self.switched = True
                            log.warning("Claude is unusable (%s); switching the rest of the job to Gemini", e.reason)
                        self.active = "gemini"
                        continue
                    raise RuntimeError(f"The model provider is unavailable ({e.reason}).") from e
                except Exception:
                    self._settle_failed(name, tier)
                    raise
                finally:
                    self.in_flight -= 1
            try:
                self._record_cut_off(name, tier)
                self._record(name, tier, raw)
            except SpendLimit as e:
                self.stopped = e
                raise
            try:
                return schema_model.model_validate_json(raw.text)
            except ValueError as e:
                again = getattr(self.provider(name), "complete_again", None)
                if again is None:
                    raise RuntimeError(f"{raw.model} returned invalid JSON") from e
                log.warning("%s returned invalid JSON; trying once more", raw.model)
            async with self.sem:   # one more try (Gemini: on the fallback model), then give up
                try:
                    raw = await again(system, user, schema, tier, max_tokens, effort)
                except Exception:
                    self._settle_failed(name, tier)
                    raise
            try:
                self._record_cut_off(name, tier)
                self._record(name, tier, raw)
            except SpendLimit as e:
                self.stopped = e
                raise
            try:
                return schema_model.model_validate_json(raw.text)
            except ValueError as e:
                raise RuntimeError(f"{raw.model} returned invalid JSON twice") from e

    def _settle_failed(self, provider: str, tier: str) -> None:
        """A call failed: what it threw away for length on the way is still counted. A spend cap reached by that
        stops the job (the cap, not the call's own error, is then what the caller sees)."""
        try:
            self._record_cut_off(provider, tier)
        except SpendLimit as e:
            self.stopped = e
            raise

    async def __call__(self, model: str, system: str, user: str, schema_model: type[T], *,
                       max_tokens: int = 4000, effort: str = "low") -> T:
        """The `call` convention of the segmentation/cast code: `model` is a tier name ("fast"/"smart")."""
        return await self.complete_json(system, user, schema_model, model, max_tokens=max_tokens, effort=effort)


def effective_provider(provider: str | None = None) -> str:
    """The provider that will really run: `provider` (default settings.upload_llm), or Gemini when Claude has no key."""
    name = provider or settings.upload_llm
    if name == "claude" and not settings.anthropic_api_key:
        return "gemini"
    return name


def make_llm(provider: str | None = None, **kw) -> LLM:
    """LLM for `provider` (default settings.upload_llm). Claude without an API key starts on Gemini."""
    name = effective_provider(provider)
    if name != (provider or settings.upload_llm):
        log.warning("ANTHROPIC_API_KEY is not set; using Gemini")
    return LLM(name, **kw)
