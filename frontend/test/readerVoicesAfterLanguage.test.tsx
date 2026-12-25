// @vitest-environment jsdom
// Turning the second language on rebuilds the reader for the new sentence list. The rebuilt reader must still ask for
// the voices of the cast shown on the page, not leave the choice to the copy last saved on the server.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/api";

const h = vi.hoisted(() => ({ book: null as unknown, voices: [] as (string | undefined)[] }));

vi.mock("../src/audio/playback", () => ({
  RingPlayer: class { async resume() {} enqueueBase64() {} async flush() { return 0; } reset() {} async close() {} },
}));
vi.mock("../src/audio/capture", () => ({ MicCapture: class { async start() {} async stop() {} } }));
vi.mock("../src/api", async (orig) => ({
  ...(await orig<typeof import("../src/api")>()),
  fetchBook: vi.fn(async () => h.book),
  fetchHealth: vi.fn(async () => ({ ok: true, boson_key_set: true, access_required: false, answer_backend: "gemini" })),
  fetchAvatars: vi.fn(async () => []),
  fetchFaces: vi.fn(async () => []),
  fetchVoices: vi.fn(async () => ({})),
  fetchCast: vi.fn(async () => ({ mode: "two", narrator_gender: "female", female: { voice: "ava", face: null } })),
  fetchTranslation: vi.fn(async (_b: string, para: number, language: string) => ({ para, language, chunk_ids: [`p${para}c0`], pieces: ["Una frase."] })),
  fetchTts: vi.fn(async (_b: string, id: string, voice?: string) => {
    h.voices.push(voice);
    return { chunk_id: id, voice: voice ?? "saved", audio_url: `/media/${id}.mp3`, timestamps: null, cached: true };
  }),
  fetchTranslatedTts: vi.fn(async (_b: string, id: string, _lang: string, voice?: string) => {
    h.voices.push(voice);
    return { chunk_id: id, voice: voice ?? "saved", audio_url: `/media/${id}.tr.mp3`, timestamps: null, cached: true, text: "Una frase." };
  }),
}));

import Reader from "../src/pages/Reader";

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
let root: Root; let host: HTMLElement;
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? "").startsWith(label))!;

beforeEach(() => {
  localStorage.clear(); h.voices.length = 0; h.book = book;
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

describe("the reader after the second language is turned on", () => {
  it("still asks for the voices of the cast on the page", async () => {
    await act(async () => { root.render(createElement(Reader, { bookId: ID })); await flush(); });
    await act(async () => { button("Play").click(); await flush(); });
    expect(h.voices.length).toBeGreaterThan(0);
    expect(new Set(h.voices)).toEqual(new Set(["ava"]));
    await act(async () => { button("Pause").click(); await flush(); });

    h.voices.length = 0;
    const lang = host.querySelector<HTMLSelectElement>(".bilingual select")!;
    await act(async () => { lang.value = "spa"; lang.dispatchEvent(new Event("change", { bubbles: true })); await flush(); });
    await act(async () => { button("Play").click(); await flush(); });
    expect(h.voices.length).toBeGreaterThan(0);
    expect(new Set(h.voices)).toEqual(new Set(["ava"]));
  });
});
