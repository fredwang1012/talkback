// @vitest-environment jsdom
// The book-free talk hook (talk/useVoiceTalk): a voice conversation with no book. The host says where an answer's
// context comes from (`retrieve`) or writes the answer itself (`answer`); the hook never names a book and never calls
// a book route. Talkback's own hook (talk/useTalk) is a wrapper over it: its tests are the proof nothing changed there.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadChat, resetChatMemory } from "../src/talk/chatLog";

const voiced = vi.hoisted(() => [] as string[]); // what the sentence player spoke
const players = vi.hoisted(() => [] as { onSpeaking: (s: boolean) => void }[]);
vi.mock("../src/audio/playback", () => ({
  RingPlayer: class {
    onSpeaking: (s: boolean) => void;
    constructor(cb: (s: boolean) => void) { this.onSpeaking = cb; players.push(this); }
    async resume() {} enqueueBase64() {} async flush() { return 0; } reset() {} async close() {}
  },
}));
vi.mock("../src/audio/capture", () => ({ MicCapture: class { async start() {} async stop() {} } }));
vi.mock("../src/talk/sentencePlayer", () => ({
  createSentenceSpeaker: () => ({ prefetch() {}, play: (t: string) => { voiced.push(t); return Promise.resolve(); }, stop() {}, pause() {}, resume() { return true; } }),
}));
vi.mock("../src/api", async (orig) => ({
  ...(await orig<typeof import("../src/api")>()),
  fetchRealtimeKey: vi.fn(async () => "bai-eph"),
  speak: vi.fn(async () => ({ audio_url: "/media/tts/x.wav", cached: true })),
  // the book routes: a call to either fails the test that made it
  fetchRetrieve: vi.fn(async () => { throw new Error("a book route was called"); }),
  streamAnswer: vi.fn(async () => { throw new Error("a book route was called"); }),
}));

import { fetchRetrieve, streamAnswer } from "../src/api";
import { runTool, TALK_COMMANDS } from "../src/talk/tools";
import { useVoiceTalk, type VoiceTalkArgs } from "../src/talk/useVoiceTalk";
import type { TalkUi } from "../src/talk/useTalk";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sent: Record<string, any>[] = [];
  constructor() { FakeSocket.all.push(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close(code = 1000, reason = "") { this.readyState = 3; this.onclose?.({ code, reason }); }
  recv(evt: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(evt) }); }
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
let now = 1_000_000;
let root: Root; let host: HTMLElement; let latest: TalkUi;

beforeEach(() => {
  resetChatMemory(); sessionStorage.clear(); FakeSocket.all = []; players.length = 0; voiced.length = 0;
  vi.mocked(fetchRetrieve).mockClear(); vi.mocked(streamAnswer).mockClear();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const notes = () => vi.fn(async () => ({ instructions: "Answer from the notes." }));

function mount(args: Partial<VoiceTalkArgs> & Pick<VoiceTalkArgs, "retrieve">, backend: "realtime" | "gemini" = "realtime") {
  function Harness() {
    latest = useVoiceTalk({
      conversationId: "notes-1", enabled: true, speakerId: "guide", voiceFor: () => "marcus",
      health: { ok: true, boson_key_set: true, access_required: false, answer_backend: backend } as never,
      ...args,
    });
    return null;
  }
  return act(async () => { root.render(createElement(Harness)); });
}

/** One spoken push-to-talk question, answered by the Realtime session (transcript, spoken reply, playback drained). */
async function speakRealtime(question: string, answer: string) {
  await act(async () => { latest.pttDown(); await flush(); });
  now += 1000; // held long enough to be a question, not a tap
  await act(async () => { latest.pttUp(); await flush(); });
  const ws = FakeSocket.all[FakeSocket.all.length - 1];
  await act(async () => { ws.recv({ type: "conversation.item.input_audio_transcription.completed", transcript: question }); await flush(); });
  await act(async () => {
    ws.recv({ type: "response.created" });
    ws.recv({ type: "response.output_audio.delta", delta: "AAAA", item_id: "it1" });
    ws.recv({ type: "response.output_audio_transcript.delta", delta: answer });
    ws.recv({ type: "response.output_audio_transcript.done", transcript: answer });
    ws.recv({ type: "response.done", response: { status: "completed" } });
    players[players.length - 1].onSpeaking(false); // the reply finished playing
    await flush();
  });
}

describe("useVoiceTalk: a conversation with no book", () => {
  it("answers a spoken question from the host's context, with no reader and no book route", async () => {
    const retrieve = notes();
    await mount({ retrieve });
    await speakRealtime("What is a monad?", "A wrapper with two operations.");

    expect(retrieve).toHaveBeenCalledTimes(1);
    const [query, position, speaker, opts] = retrieve.mock.calls[0] as unknown as [string, number, string, { textAnswer: boolean; history: unknown[] }];
    expect([query, position, speaker]).toEqual(["What is a monad?", 0, "guide"]); // no reader: position 0
    expect(opts.textAnswer).toBe(false);
    expect(Array.isArray(opts.history)).toBe(true);
    expect(latest.messages.map((m) => [m.role, m.text])).toEqual([["user", "What is a monad?"], ["character", "A wrapper with two operations."]]);
    expect(fetchRetrieve).not.toHaveBeenCalled();
    expect(streamAnswer).not.toHaveBeenCalled();
  });

  it("keeps the chat under the conversation id", async () => {
    await mount({ retrieve: notes() });
    await speakRealtime("What is a monad?", "A wrapper with two operations.");
    expect(loadChat("notes-1").map((m) => m.text)).toEqual(["What is a monad?", "A wrapper with two operations."]);
    expect(loadChat("notes-2")).toEqual([]);
  });

  it("gives a follow-up the earlier turns as history", async () => {
    const retrieve = notes();
    await mount({ retrieve });
    await speakRealtime("What is a monad?", "A wrapper with two operations.");
    await speakRealtime("Name one.", "Maybe.");
    const opts = retrieve.mock.calls[1] as unknown as [string, number, string, { history: { role: string; text: string }[] }];
    expect(opts[3].history).toEqual([{ role: "user", text: "What is a monad?" }, { role: "character", text: "A wrapper with two operations." }]);
  });

  it("declares no tools to the session unless the host gives some", async () => {
    await mount({ retrieve: notes() });
    await act(async () => { latest.pttDown(); await flush(); });
    expect(FakeSocket.all[0].sent[0].type).toBe("session.update");
    expect(FakeSocket.all[0].sent[0].session.tools).toEqual([]);
  });

  it("declares the host's tools to the session", async () => {
    const tool = { type: "function", name: "open_page", description: "Open a page.", parameters: { type: "object", properties: {} } };
    await mount({ retrieve: notes(), sessionTools: () => [tool] });
    await act(async () => { latest.pttDown(); await flush(); });
    expect(FakeSocket.all[0].sent[0].session.tools).toEqual([tool]);
  });
});

describe("useVoiceTalk: answers written by the host", () => {
  const forty = () => vi.fn(async (_q: string, _p: number, _s: string, onSentence: (t: string, emotion?: string) => void) => { onSentence("Forty-two."); });

  it("streams the host's answer into the chat", async () => {
    const answer = forty();
    await mount({ retrieve: notes(), answer }, "gemini");
    await act(async () => { latest.ask("What is the answer?"); await flush(); });
    expect(answer).toHaveBeenCalledTimes(1);
    expect((answer.mock.calls[0] as unknown[]).slice(0, 3)).toEqual(["What is the answer?", 0, "guide"]);
    expect(latest.messages.map((m) => [m.role, m.text])).toEqual([["user", "What is the answer?"], ["character", "Forty-two."]]);
    expect(streamAnswer).not.toHaveBeenCalled();
  });

  it("asks a question that reads like a Talkback command when the host has no tools", async () => {
    // "quiz me" is a spoken command in Talkback (talk/tools parseIntent). A host with no tool runner has no such
    // command: the words are a question like any other and must reach the answer function
    const answer = forty();
    await mount({ retrieve: notes(), answer }, "gemini");
    await act(async () => { latest.ask("quiz me"); await flush(); });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(latest.toast).toBeNull();
    expect(latest.messages.map((m) => m.text)).toEqual(["quiz me", "Forty-two."]);
  });

  it("a tool runner alone does not bring the commands: they are Talkback's and are passed in", async () => {
    const answer = forty();
    const tools = vi.fn(() => ({ ok: true, output: "Paused.", chip: null }));
    await mount({ retrieve: notes(), answer, tools: tools as never }, "gemini");
    await act(async () => { latest.ask("quiz me"); await flush(); });
    expect(tools).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("runs the command when the host passes Talkback's commands and a tool runner", async () => {
    const answer = forty();
    const tools = vi.fn(() => ({ ok: true, output: "Paused.", chip: null }));
    await mount({ retrieve: notes(), answer, tools: tools as never, commands: TALK_COMMANDS }, "gemini");
    await act(async () => { latest.ask("quiz me"); await flush(); });
    expect(tools).toHaveBeenCalledWith("quiz_me", {});
    expect(answer).not.toHaveBeenCalled();
  });

  it("falls back to the Realtime session when the server writes answers but the host gave no answer function", async () => {
    const retrieve = notes();
    await mount({ retrieve }, "gemini");
    await speakRealtime("What is a monad?", "A wrapper with two operations.");
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(latest.messages.map((m) => m.text)).toEqual(["What is a monad?", "A wrapper with two operations."]);
  });
});

describe("a recap asked for by voice: one voice at a time", () => {
  /** A host with a book being read aloud, whose open_recap tool narrates into the chat (as pages/Reader does). */
  function book(playing = true) {
    const log: string[] = [];
    const reader = {
      isPlaying: () => playing, currentIndex: () => 7, currentPara: () => 3,
      pause: () => { playing = false; log.push("pause"); }, play: () => { playing = true; log.push("play"); },
      resumeAt: (i: number) => { playing = true; log.push(`resumeAt:${i}`); },
    };
    const act = { openRecap: () => { void latest.narrate("Last chapter", async () => ({ text: "Alice fell down the hole." })); } };
    const tools = (name: string, args: Record<string, unknown>) => runTool(name, args, { sections: [{ id: "c1", title: "One", start_para: 0 }], readerPara: 3 } as never, act as never);
    return { log, host: { reader, tools, autoResume: true, narratorVoice: "oliver" } as Partial<VoiceTalkArgs> };
  }
  const later = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

  it("Gemini: the command starts the recap and the book stays paused", async () => {
    const b = book();
    const answer = vi.fn(async () => {});
    await mount({ retrieve: notes(), answer, commands: TALK_COMMANDS, ...b.host }, "gemini");
    await act(async () => { latest.ask("Recap the last chapter"); await flush(); });
    await later(1700); // past the auto-resume delay
    expect(voiced).toEqual(["Alice fell down the hole."]);
    expect(b.log).toEqual(["pause"]);
    expect(answer).not.toHaveBeenCalled();
    expect(latest.state).toBe("talk-idle");
    expect(latest.messages.map((m) => m.role)).toEqual(["user", "tool", "narrator"]);
  });

  it("Realtime: no spoken confirmation is asked for, and the book stays paused", async () => {
    const b = book();
    await mount({ retrieve: notes(), sessionTools: () => [{ type: "function", name: "open_recap" }], ...b.host });
    await act(async () => { latest.ask("Recap the last chapter for me, would you?"); await flush(); });
    const ws = FakeSocket.all[0];
    const creates = () => ws.sent.filter((e) => e.type === "response.create").length;
    expect(creates()).toBe(1);
    await act(async () => {
      ws.recv({ type: "response.created", response: { id: "r1" } });
      ws.recv({ type: "response.function_call_arguments.done", response_id: "r1", call_id: "c1", name: "open_recap", arguments: "{}" });
      ws.recv({ type: "response.done", response: { id: "r1", status: "completed" } });
      await flush();
    });
    await later(1700);
    expect(ws.sent.some((e) => e.type === "conversation.item.create" && e.item?.type === "function_call_output")).toBe(true);
    expect(creates()).toBe(1);
    expect(voiced).toEqual(["Alice fell down the hole."]);
    expect(b.log).toEqual(["pause"]);
    expect(latest.state).toBe("talk-idle");
    await act(async () => { latest.ask("Who is Alice?"); await flush(); }); // the session goes on
    expect(creates()).toBe(2);
  });

  it("a recap that is refused is still explained by the character", async () => {
    const b = book();
    await mount({ retrieve: notes(), sessionTools: () => [{ type: "function", name: "open_recap" }], ...b.host });
    await act(async () => { latest.ask("Recap chapter 99, would you?"); await flush(); });
    const ws = FakeSocket.all[0];
    await act(async () => {
      ws.recv({ type: "response.created", response: { id: "r1" } });
      ws.recv({ type: "response.function_call_arguments.done", response_id: "r1", call_id: "c1", name: "open_recap", arguments: '{"chapter":"99"}' });
      ws.recv({ type: "response.done", response: { id: "r1", status: "completed" } });
      await flush();
    });
    expect(ws.sent.filter((e) => e.type === "response.create")).toHaveLength(2);
    expect(voiced).toEqual([]);
  });

  it("a recap that arrives after Clear chat is neither shown nor read aloud", async () => {
    const b = book(false);
    await mount({ retrieve: notes(), ...b.host });
    let arrive!: (n: { text: string }) => void;
    await act(async () => { void latest.narrate("Last chapter", () => new Promise((r) => { arrive = r; })); await flush(); });
    expect(latest.messages.map((m) => m.role)).toEqual(["narrator"]);
    await act(async () => { latest.clearMessages(); await flush(); });
    await act(async () => { arrive({ text: "Alice fell down the hole." }); await flush(); });
    expect(latest.messages).toEqual([]);
    expect(voiced).toEqual([]);
  });

  it("a recap that arrives after Clear chat never lands in the next question's bubble", async () => {
    const b = book(false);
    await mount({ retrieve: notes(), ...b.host }, "gemini");
    let arrive!: (n: { text: string }) => void;
    await act(async () => { void latest.narrate("Last chapter", () => new Promise((r) => { arrive = r; })); await flush(); });
    await act(async () => { latest.clearMessages(); await flush(); });
    await act(async () => { latest.ask("Who is Alice?"); await flush(); }); // ids start again at 1 after a clear
    await act(async () => { arrive({ text: "Alice fell down the hole." }); await flush(); });
    expect(latest.messages.find((m) => m.role === "user")?.text).toBe("Who is Alice?");
    expect(latest.messages.some((m) => m.text.includes("Alice fell"))).toBe(false);
    expect(voiced).not.toContain("Alice fell down the hole.");
  });

  it("a recap that arrives while a new question is being answered is shown, not read over the answer", async () => {
    const b = book(false);
    await mount({ retrieve: notes(), ...b.host });
    let arrive!: (n: { text: string }) => void;
    await act(async () => { void latest.narrate("Last chapter", () => new Promise((r) => { arrive = r; })); await flush(); });
    await act(async () => { latest.ask("Who is Alice?"); await flush(); });
    expect(latest.state).toBe("answering");
    await act(async () => { arrive({ text: "Alice fell down the hole." }); await flush(); });
    expect(latest.messages.find((m) => m.role === "narrator")?.text).toBe("Alice fell down the hole."); // on screen, with its play button
    expect(voiced).toEqual([]); // one voice at a time: the answer has the floor
  });

  it("a recap picked from the menu during an answer does not start the book under the narrator", async () => {
    const b = book();
    await mount({ retrieve: notes(), ...b.host });
    await act(async () => { latest.ask("Who is Alice?"); await flush(); });
    expect(latest.state).toBe("answering");
    await act(async () => { void latest.narrate("Last chapter", async () => ({ text: "Alice fell down the hole." })); await flush(); });
    FakeSocket.all[0].recv({ type: "error", error: { code: "response_not_active" } });
    await later(20);
    expect(voiced).toEqual(["Alice fell down the hole."]);
    expect(b.log).toEqual(["pause"]);
  });
});
