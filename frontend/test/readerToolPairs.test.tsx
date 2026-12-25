// @vitest-environment jsdom
// One spoken request can make the character call two reader tools in the same answer ("two voices, with the female
// narrator", "go back to the first paragraph and bookmark it"). The second call must see what the first one did.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book, Cast } from "../src/api";
import type { ToolRunner } from "../src/talk/tools";

const h = vi.hoisted(() => ({ book: null as unknown, tools: null as unknown, saved: [] as unknown[] }));

vi.mock("../src/audio/playback", () => ({
  RingPlayer: class { async resume() {} enqueueBase64() {} async flush() { return 0; } reset() {} async close() {} },
}));
vi.mock("../src/audio/capture", () => ({ MicCapture: class { async start() {} async stop() {} } }));
vi.mock("../src/talk/useTalk", async (orig) => {
  const real = await orig<typeof import("../src/talk/useTalk")>();
  return { ...real, useTalk: (o: Parameters<typeof real.useTalk>[0]) => { h.tools = o.tools; return real.useTalk(o); } };
});
vi.mock("../src/api", async (orig) => ({
  ...(await orig<typeof import("../src/api")>()),
  fetchBook: vi.fn(async () => h.book),
  fetchHealth: vi.fn(async () => ({ ok: true, boson_key_set: true, access_required: false, answer_backend: "gemini" })),
  fetchAvatars: vi.fn(async () => []),
  fetchFaces: vi.fn(async () => []),
  fetchVoices: vi.fn(async () => ({})),
  fetchCast: vi.fn(async () => ({ mode: "two", narrator_gender: "male" })),
  saveCast: vi.fn(async (_id: string, c: Cast) => { h.saved.push(c); return c; }),
  fetchTts: vi.fn(async (_b: string, id: string) => ({ chunk_id: id, voice: "marcus", audio_url: `/media/${id}.mp3`, timestamps: null, cached: true })),
}));

import Reader from "../src/pages/Reader";
import { bookmarks } from "../src/talk/tools";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = "u-novel-1234abcd";
const TEXTS = ["The first paragraph opens the story.", "The second paragraph goes on.", "The third paragraph ends it."];
const book = {
  id: ID, title: "Novel", author: "A", kind: "novel", license: "", attribution: null, characters: [], narrator: null,
  sections: [{ id: "s1", title: "One", start_para: 0 }],
  paragraphs: TEXTS.map((text, idx) => ({
    idx, section_id: "s1", text, segments: [],
    tts_chunks: [{ id: `p${idx}c0`, speaker: "narrator", voice: "marcus", tts_text: text, char_start: 0, char_end: text.length }],
  })),
} as unknown as Book;

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
const tools = () => h.tools as ToolRunner;
let root: Root; let host: HTMLElement;

beforeEach(async () => {
  localStorage.clear(); h.saved.length = 0; h.book = book; h.tools = null;
  vi.stubGlobal("Audio", class {
    src: string; currentTime = 0; playbackRate = 1; preservesPitch = true; preload = ""; paused = true; ended = false;
    onended: (() => void) | null = null;
    constructor(src: string) { this.src = src; }
    load() {} async play() { this.paused = false; } pause() { this.paused = true; }
    addEventListener() {} removeEventListener() {}
  });
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("two reader tools called in one answer", () => {
  it("keeps the voice mode when the narrator is changed right after it", async () => {
    await act(async () => { root.render(createElement(Reader, { bookId: ID })); await flush(); });
    await act(async () => {
      expect(tools()("set_voice_mode", { mode: "one" }).ok).toBe(true);
      expect(tools()("set_narrator", { gender: "female" }).ok).toBe(true);
      await flush();
    });
    expect(h.saved.at(-1)).toMatchObject({ mode: "one", narrator_gender: "female" });
  });

  it("bookmarks the place the reader was just moved to", async () => {
    localStorage.setItem(`talkback:pos:${ID}`, "2:2:0"); // reading the third paragraph
    await act(async () => { root.render(createElement(Reader, { bookId: ID })); await flush(); });
    await act(async () => {
      expect(tools()("jump_to", { passage: "the first paragraph opens" }).ok).toBe(true);
      expect(tools()("bookmark", {}).ok).toBe(true);
      await flush();
    });
    expect(bookmarks(ID).map((b) => [b.index, b.para])).toEqual([[0, 0]]);
  });

  it("speeds up twice when asked for faster twice", async () => {
    await act(async () => { root.render(createElement(Reader, { bookId: ID })); await flush(); });
    let second = "";
    await act(async () => {
      expect(tools()("set_speed", { speed: "faster" }).chip).toBe("Speed 1.25x");
      second = tools()("set_speed", { speed: "faster" }).chip ?? "";
      await flush();
    });
    expect(second).toBe("Speed 1.5x");
    expect(host.querySelector<HTMLSelectElement>("footer.player select")!.value).toBe("1.5");
  });

  it("goes back twice when asked to go back twice", async () => {
    localStorage.setItem(`talkback:pos:${ID}`, "2:2:0");
    await act(async () => { root.render(createElement(Reader, { bookId: ID })); await flush(); });
    await act(async () => {
      expect(tools()("go_back", { paragraphs: 1 }).ok).toBe(true);
      expect(tools()("go_back", { paragraphs: 1 }).ok).toBe(true);
      await flush();
    });
    expect(localStorage.getItem(`talkback:pos:${ID}`)?.split(":")[0]).toBe("0");
  });
});
