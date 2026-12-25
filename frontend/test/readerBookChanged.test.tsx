// @vitest-environment jsdom
// A book that is processed again while it is open (the dialogue split lands, or a chunk-rule upgrade): the server
// refuses a chunk whose text is no longer what the page shows, and the reader loads the book again and reads on at
// the same sentence instead of skipping words or stopping with an error.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/api";

const h = vi.hoisted(() => ({
  book: null as unknown,
  asked: [] as { id: string; span: unknown }[],
  stale: new Set<string>(), // chunk ids + span the server no longer has
  audios: [] as { src: string; playing: boolean; onended: (() => void) | null }[],
}));

vi.mock("../src/audio/playback", () => ({
  RingPlayer: class { async resume() {} enqueueBase64() {} async flush() { return 0; } reset() {} async close() {} },
}));
vi.mock("../src/audio/capture", () => ({ MicCapture: class { async start() {} async stop() {} } }));
vi.mock("../src/api", async (orig) => {
  const real = await orig<typeof import("../src/api")>();
  return {
    ...real,
    fetchBook: vi.fn(async () => h.book),
    fetchHealth: vi.fn(async () => ({ ok: true, boson_key_set: true, access_required: false, answer_backend: "gemini" })),
    fetchAvatars: vi.fn(async () => []),
    fetchFaces: vi.fn(async () => []),
    fetchVoices: vi.fn(async () => ({})),
    fetchCast: vi.fn(async () => ({})),
    fetchTts: vi.fn(async (_b: string, id: string, _v?: string, _c?: boolean, _s?: string | null, span?: { char_start: number; char_end: number }) => {
      h.asked.push({ id, span });
      if (h.stale.has(`${id}:${span?.char_start}:${span?.char_end}`)) throw new real.BookChangedError("This book was processed again since you opened it.");
      return { chunk_id: id, voice: "marcus", audio_url: `/media/${id}-${span?.char_start}.mp3`, timestamps: null, cached: true };
    }),
  };
});

import Reader from "../src/pages/Reader";
import { fetchBook } from "../src/api";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P0 = "The first paragraph is told by the narrator alone.";
const P1 = '"Stop!" said Ann. Bob ran on and did not look back.';
const P2 = "The third paragraph comes after it.";
const chunk = (para: number, n: number, s: number, e: number, text: string) =>
  ({ id: `p${para}c${n}`, speaker: "narrator", voice: "marcus", tts_text: text.slice(s, e), char_start: s, char_end: e });
const bookWith = (p1: [number, number][]): Book => ({
  id: "u-novel-1234abcd", title: "Novel", author: "A", kind: "novel", license: "", attribution: null, characters: [], narrator: null,
  sections: [{ id: "s1", title: "One", start_para: 0 }],
  paragraphs: [
    { idx: 0, section_id: "s1", text: P0, segments: [], tts_chunks: [chunk(0, 0, 0, P0.length, P0)] },
    { idx: 1, section_id: "s1", text: P1, segments: [], tts_chunks: p1.map(([s, e], n) => chunk(1, n, s, e, P1)) },
    { idx: 2, section_id: "s1", text: P2, segments: [], tts_chunks: [chunk(2, 0, 0, P2.length, P2)] },
  ],
} as unknown as Book);

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
let root: Root; let host: HTMLElement;

beforeEach(() => {
  localStorage.clear(); h.asked.length = 0; h.stale.clear(); h.audios.length = 0;
  vi.stubGlobal("Audio", class {
    src: string; currentTime = 0; playbackRate = 1; preservesPitch = true; preload = ""; paused = true; ended = false;
    onended: (() => void) | null = null; playing = false;
    constructor(src: string) { this.src = src; h.audios.push(this); }
    load() {} async play() { this.playing = true; this.paused = false; } pause() { this.playing = false; this.paused = true; }
    addEventListener() {} removeEventListener() {}
  });
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const playButton = () => [...host.querySelectorAll("button")].find((b) => /^(play|pause)/i.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))!;
const sounding = () => h.audios.filter((a) => a.playing).map((a) => a.src);

describe("a book processed again while it is being read", () => {
  it("loads the book again and reads on at the same sentence, without cutting off the one being read", async () => {
    h.book = bookWith([[0, P1.length]]); // before the dialogue split: paragraph 1 is one chunk
    await act(async () => { root.render(createElement(Reader, { bookId: "u-novel-1234abcd" })); await flush(); });
    // the split lands: paragraph 1 is now three chunks, and the id the page knows for it means other text
    h.book = bookWith([[0, 7], [8, 17], [18, P1.length]]);
    h.stale.add(`p1c0:0:${P1.length}`);

    await act(async () => { playButton().click(); await flush(); });
    expect(vi.mocked(fetchBook)).toHaveBeenCalledTimes(2); // the audio fetched ahead was refused: the book is loaded again
    expect(h.audios.filter((a) => a.src === "/media/p0c0-0.mp3")).toHaveLength(1);
    expect(sounding()).toEqual(["/media/p0c0-0.mp3"]); // the sentence being read goes on

    h.asked.length = 0;
    await act(async () => { const a = h.audios.find((x) => x.playing)!; a.playing = false; a.onended?.(); await flush(); });
    expect(sounding()).toEqual(["/media/p1c0-0.mp3"]); // paragraph 1 from its first new chunk, still reading
    expect(h.asked.some((a) => a.id === "p1c1" && (a.span as { char_start: number }).char_start === 8)).toBe(true);
    expect(host.textContent).not.toContain("processed again");

    // the place is saved with its paragraph, so the next visit opens there whatever the chunks are by then
    expect(localStorage.getItem("talkback:pos:u-novel-1234abcd")).toBe("1:1:0");
  });

  it("starts at the sentence asked for when the book changed before Play", async () => {
    h.book = bookWith([[0, 7], [8, 17], [18, P1.length]]);
    localStorage.setItem("talkback:pos:u-novel-1234abcd", "2:1:8"); // saved when paragraph 1 had these three chunks
    await act(async () => { root.render(createElement(Reader, { bookId: "u-novel-1234abcd" })); await flush(); });
    h.book = bookWith([[0, P1.length]]); // chunks merged again by a later run
    h.stale.add("p1c1:8:17");
    await act(async () => { playButton().click(); await flush(); });
    expect(sounding()).toEqual(["/media/p1c0-0.mp3"]); // the paragraph the reader was in, not an error
    expect(host.textContent).not.toContain("processed again");
  });
});
