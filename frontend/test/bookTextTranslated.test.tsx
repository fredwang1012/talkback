// @vitest-environment jsdom
// "Translation only" reading: a figure keeps its picture and its original caption, but only the caption's translation
// is in the reading list. The original caption must not stand for the first sentence of the book.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/api";

vi.mock("../src/api", async (orig) => ({
  ...(await orig<typeof import("../src/api")>()),
  fetchFigure: vi.fn(() => new Promise<string>(() => {})), // the picture never arrives: only the caption matters here
}));

import BookText from "../src/reader/BookText";
import { readingChunks } from "../src/reader/bilingual";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chunk = (id: string, text: string) => ({ id, speaker: "narrator", tts_text: text, char_start: 0, char_end: text.length });
const book = {
  id: "b", title: "T", author: "A", kind: "textbook", characters: [], narrator: null,
  sections: [{ id: "s1", title: "One", start_para: 0 }],
  paragraphs: [
    { idx: 0, text: "First sentence.", tts_chunks: [chunk("p0c0", "First sentence.")] },
    { idx: 1, text: "Second sentence.", tts_chunks: [chunk("p1c0", "Second sentence.")] },
    { idx: 2, text: "Figure 1: a cell.", kind: "figure", figure: "f1.png", tts_chunks: [chunk("p2c0", "Figure 1: a cell.")] },
    { idx: 3, text: "Last sentence.", tts_chunks: [chunk("p3c0", "Last sentence.")] },
  ],
} as unknown as Book;
const settings = { mode: "translated" as const, lang: "spa" };
const chunks = readingChunks(book, settings);
const translation = { mode: settings.mode, lang: "spa", pieces: { 0: ["Primera."], 1: ["Segunda."], 2: ["Figura 1: una célula."], 3: ["Última."] } };

let root: Root; let host: HTMLElement;
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const render = (index: number, onPick: (i: number) => void = () => {}) =>
  act(() => { root.render(createElement(BookText, { book, chunks, index, onPick, translation })); });
const caption = () => host.querySelector<HTMLElement>("figcaption .sentence")!;

describe("a figure's original caption in Translation only mode", () => {
  it("reads the caption's translation when clicked, not the first sentence of the book", () => {
    const picked: number[] = [];
    render(3, (i) => picked.push(i));
    act(() => caption().click());
    expect(picked).toEqual([chunks.findIndex((c) => c.id === "p2c0@spa")]);
    expect(picked[0]).toBe(2);
  });

  it("is not lit as the sentence being read while the first sentence of the book is read", () => {
    render(0);
    expect(caption().dataset.active).toBe("false");
    expect(caption().className).not.toContain("active");
    expect(host.querySelectorAll("[data-active='true']")).toHaveLength(1);
  });

  it("is not shown as already read before the reader gets to it", () => {
    render(1);
    expect(caption().className).not.toContain("past");
  });

  it("is shown as read once its translation has been read", () => {
    render(3);
    expect(caption().className).toContain("past");
  });
});
