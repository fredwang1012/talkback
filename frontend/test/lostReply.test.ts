/**
 * An answer that was asked for and never started (no response.created) must not cost the reader the answers after it:
 * the cut-off one was counted as "cancel the next answer that starts", and nothing ever cleared that count, so every
 * later answer was cancelled as it arrived until the page was reloaded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUSY_RETRY_MS, TalkClient, type SocketLike } from "../src/talk/TalkClient";
import { TalkController, type SessionEvent } from "../src/talk/TalkController";

class FakeSocket implements SocketLike {
  static auto = true; // a new socket opens by itself
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Record<string, any>[] = [];
  acksCancel = true;
  constructor() { if (FakeSocket.auto) queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
  send(data: string) {
    const e = JSON.parse(data);
    this.sent.push(e);
    if (e.type === "response.cancel" && this.acksCancel) queueMicrotask(() => this.recv({ type: "error", error: { code: "response_not_active" } }));
  }
  /** Like a browser: the close event comes later. */
  close(code = 1000, reason = "") { this.readyState = 3; queueMicrotask(() => this.onclose?.({ code, reason })); }
  recv(evt: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(evt) }); }
  types() { return this.sent.map((e) => e.type); }
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function setup() {
  const sockets: FakeSocket[] = [];
  const enqueued: string[] = [];
  const events: SessionEvent[] = [];
  const toasts: string[] = [];
  const client = new TalkClient({
    tokenProvider: async () => "bai-eph",
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    createPlayer: () => ({ resume: async () => {}, enqueueBase64: (b: string) => { enqueued.push(b); }, flush: async () => 0, reset() {}, close: async () => {} }),
    createMic: () => ({ start: async () => {}, stop: async () => {} }),
  });
  client.on((e) => events.push(e));
  let retrieving = () => {};
  const talk = new TalkController({
    session: client,
    reader: { isPlaying: () => false, currentIndex: () => 0, currentPara: () => 0, pause() {}, play() {}, resumeAt() {} },
    retrieve: async () => { retrieving(); return { instructions: "INSTR" }; },
    voiceFor: () => "marcus", onToast: (m) => toasts.push(m),
  });
  const ws = () => sockets[sockets.length - 1];
  /** The server answers the last question: it is played (true) or cancelled. */
  const answer = (id: string, audio: string) => {
    ws().recv({ type: "response.created", response: { id } });
    ws().recv({ type: "response.output_audio.delta", response_id: id, item_id: `i-${id}`, delta: audio });
    return enqueued.includes(audio);
  };
  return { client, talk, sockets, ws, enqueued, events, toasts, answer, onRetrieve: (fn: () => void) => { retrieving = fn; } };
}

beforeEach(() => { vi.useFakeTimers(); FakeSocket.auto = true; });
afterEach(() => vi.useRealTimers());

describe("a lost reply does not cancel the next answers", () => {
  it("asked while the socket is closed, the watchdog runs out, then a new question on a new socket is answered", async () => {
    const h = setup();
    h.onRetrieve(() => { h.ws().readyState = 3; }); // the socket dies unnoticed while the passages are fetched
    await h.talk.ask("Who is Alice?");
    await tick();
    expect(h.ws().types()).not.toContain("response.create"); // it could not go out
    await tick(15_000);
    expect(h.toasts.at(-1)).toContain("took too long");
    expect(h.talk.state).toBe("talk-idle");

    h.onRetrieve(() => {});
    await h.talk.ask("Who is the Queen?");
    await tick();
    expect(h.sockets).toHaveLength(2);
    expect(h.answer("r1", "QUEEN")).toBe(true);
    expect(h.ws().types()).not.toContain("response.cancel");
  });

  it("cut off before it started, then the socket closes: the next session's first answer is played", async () => {
    const h = setup();
    await h.client.ensureOpen("marcus");
    h.client.respond("INSTR", "one");
    await h.client.interrupt();
    h.ws().onclose?.({ code: 1006, reason: "" });
    await h.client.ensureOpen("marcus");
    h.client.respond("INSTR", "two");
    expect(h.answer("r2", "TWO")).toBe(true);
  });

  it("cut off before it started, then the chat is cleared: the next answer is played", async () => {
    const h = setup();
    await h.client.ensureOpen("marcus");
    h.client.respond("INSTR", "one");
    await h.client.interrupt();
    h.client.resetConversation();
    await h.client.ensureOpen("marcus");
    h.client.respond("INSTR", "two");
    expect(h.answer("r2", "TWO")).toBe(true);
  });

  it("never started on a socket that stays open: after the watchdog the next answer is played", async () => {
    const h = setup();
    await h.talk.ask("Who is Alice?");
    await tick(15_000);
    expect(h.toasts.at(-1)).toContain("took too long");
    await h.talk.ask("Who is the Queen?");
    await tick();
    expect(h.sockets).toHaveLength(1);
    expect(h.answer("r2", "QUEEN")).toBe(true);
  });

  it("the lost answer turning up late, with nothing asked since, is still not played", async () => {
    const h = setup();
    await h.talk.ask("Who is Alice?");
    await tick(20_000);
    expect(h.answer("r1", "ALICE")).toBe(false);
    expect(h.ws().types().filter((t) => t === "response.cancel")).toHaveLength(2);
    await h.talk.ask("Who is the Queen?");
    await tick();
    expect(h.answer("r2", "QUEEN")).toBe(true);
  });

  it("a server that does not even answer the cancel: the next question opens a new connection", async () => {
    const h = setup();
    await h.client.ensureOpen("marcus");
    h.ws().acksCancel = false;
    h.client.respond("INSTR", "one");
    const cut = h.client.interrupt().catch((e: Error) => e.message);
    await tick(2_000);
    expect(await cut).toContain("could not be stopped");
    await h.client.ensureOpen("marcus");
    expect(h.sockets).toHaveLength(2);
    h.client.respond("INSTR", "two");
    expect(h.answer("r2", "TWO")).toBe(true);
  });

  it("a barge-in while waiting to ask a busy server again: nothing is cancelled, the next answer is played", async () => {
    const h = setup();
    await h.client.ensureOpen("marcus");
    h.client.respond("INSTR", "one");
    h.ws().recv({ type: "response.created", response: { id: "r1" } });
    h.ws().recv({ type: "error", error: { code: "upstream_error" } });
    h.ws().recv({ type: "response.done", response: { id: "r1", status: "failed" } });
    await h.client.interrupt();
    expect(h.ws().types()).not.toContain("response.cancel");
    await tick(BUSY_RETRY_MS);
    expect(h.ws().types().filter((t) => t === "response.create")).toHaveLength(1); // the cut-off question is not asked again
    h.client.respond("INSTR", "two");
    expect(h.answer("r2", "TWO")).toBe(true);
  });
});
