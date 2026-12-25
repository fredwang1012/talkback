// @vitest-environment jsdom
/** The microphone must never stay open after the turn it was opened for is over. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdSpaceToTalk } from "../src/reader/holdSpace";
import { PENDING_MAX_MS, TalkClient, type SocketLike } from "../src/talk/TalkClient";
import { MAX_LISTEN_MS, TalkController, type SessionEvent, type TalkSession } from "../src/talk/TalkController";

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  let mic = false;
  const calls: string[] = [];
  const listeners = new Set<(e: SessionEvent) => void>();
  const session: TalkSession = {
    ensureOpen: async () => {}, setVoice: async () => {},
    startMic: async () => { mic = true; }, stopMic: async (discard = false) => { mic = false; calls.push(discard ? "discard" : "stop"); },
    commit: () => { calls.push("commit"); }, respond: () => { calls.push("respond"); }, interrupt: async () => {},
    on: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const toasts: string[] = [];
  const talk = new TalkController({
    session, retrieve: async () => ({ instructions: "INSTR" }), voiceFor: () => "marcus", onToast: (m) => toasts.push(m),
    reader: { isPlaying: () => false, currentIndex: () => 0, currentPara: () => 0, pause() {}, play() {}, resumeAt() {} },
  });
  return { talk, toasts, calls, micOpen: () => mic, emit: (e: SessionEvent) => listeners.forEach((fn) => fn(e)) };
}

describe("the mic closes when the turn ends early", () => {
  it("a session error while listening, with the key still down", async () => {
    const h = setup();
    await h.talk.pttDown();
    expect(h.micOpen()).toBe(true);
    h.emit({ type: "error", message: "The session failed." });
    expect(h.micOpen()).toBe(false);
    expect(h.talk.state).not.toBe("listening");
    await h.talk.pttUp(); // the late release asks nothing
    expect(h.calls).toEqual(["discard"]);
  });

  it("a session error while transcribing", async () => {
    const h = setup();
    await h.talk.pttDown();
    await tick(600);
    void h.talk.pttUp();
    await tick();
    expect(h.talk.state).toBe("transcribing");
    h.emit({ type: "error", message: "The session failed." });
    expect(h.calls.at(-1)).toBe("discard");
    expect(h.micOpen()).toBe(false);
  });

  it("Stop and a typed question while listening", async () => {
    const a = setup();
    await a.talk.pttDown();
    await a.talk.stop();
    expect(a.micOpen()).toBe(false);
    const b = setup();
    await b.talk.pttDown();
    await b.talk.ask("Who is Alice?");
    expect(b.micOpen()).toBe(false);
  });

  it("a release that never comes: the turn ends by itself and asks what was heard", async () => {
    const h = setup();
    await h.talk.pttDown();
    await tick(MAX_LISTEN_MS - 1);
    expect(h.micOpen()).toBe(true);
    await tick(1);
    expect(h.micOpen()).toBe(false);
    expect(h.calls).toEqual(["stop", "commit"]);
    expect(h.toasts.at(-1)).toContain("stopped listening");
  });

  it("the limit belongs to one turn: an earlier one does not cut the next short", async () => {
    const h = setup();
    await h.talk.pttDown();
    await tick(100);
    await h.talk.pttUp(); // a tap
    await tick(MAX_LISTEN_MS - 1000);
    await h.talk.pttDown();
    await tick(2000);
    expect(h.micOpen()).toBe(true);
  });
});

describe("holding Space", () => {
  const key = (type: string, init: KeyboardEventInit = {}) => document.body.dispatchEvent(new KeyboardEvent(type, { code: "Space", bubbles: true, ...init }));
  let off = () => {};
  let log: string[] = [];
  beforeEach(() => { log = []; off = holdSpaceToTalk(() => log.push("down"), () => log.push("up")); });
  afterEach(() => { off(); vi.restoreAllMocks(); });

  it("press and release, once each", () => {
    key("keydown"); key("keydown", { repeat: true }); key("keyup"); key("keyup");
    expect(log).toEqual(["down", "up"]);
  });

  it("is let go when the window loses the focus, and key repeats do not start it again", () => {
    key("keydown");
    window.dispatchEvent(new Event("blur"));
    expect(log).toEqual(["down", "up"]);
    key("keydown", { repeat: true }); key("keyup");
    expect(log).toEqual(["down", "up"]);
    key("keydown");
    expect(log).toEqual(["down", "up", "down"]);
  });

  it("is let go when the page is hidden", () => {
    key("keydown");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(log).toEqual(["down"]); // still visible
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(log).toEqual(["down", "up"]);
  });

  it("losing the focus without a hold does nothing", () => {
    window.dispatchEvent(new Event("blur"));
    expect(log).toEqual([]);
  });
});

it("audio for a socket that never opens is capped, the newest kept", async () => {
  let chunk: (b64: string) => void = () => {};
  const sent: { type: string; audio?: string }[] = [];
  const ws: SocketLike = { readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send: (d: string) => { sent.push(JSON.parse(d)); }, close() {} };
  const client = new TalkClient({
    tokenProvider: async () => "bai-eph", createSocket: () => ws,
    createPlayer: () => ({ resume: async () => {}, enqueueBase64() {}, flush: async () => 0, reset() {}, close: async () => {} }),
    createMic: (onChunk) => { chunk = onChunk; return { start: async () => {}, stop: async () => {} }; },
  });
  const open = client.ensureOpen("marcus");
  await tick();
  await client.startMic();
  const second = (n: number) => btoa(String.fromCharCode(n % 256).repeat(48_000)); // 1 s of 24 kHz PCM16
  for (let i = 0; i < 100; i++) chunk(second(i));
  (ws as { readyState: number }).readyState = 1;
  ws.onopen?.();
  await open;
  const audio = sent.filter((e) => e.type === "input_audio_buffer.append");
  expect(audio).toHaveLength(PENDING_MAX_MS / 1000);
  expect(audio.at(-1)!.audio).toBe(second(99));
});
