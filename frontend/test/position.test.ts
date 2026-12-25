import { beforeEach, describe, expect, it } from "vitest";
import type { Book, Character } from "../src/api";
import {
  clampIndex, flattenChunks, loadPosition, placeOf, readerPara, savePosition, silentDurationMs, splitCharacters,
  type FlatChunk,
} from "../src/reader/position";

const chunk = (id: string, s: number, e: number) => ({
  id, speaker: "narrator", voice: "marcus", tts_text: id, char_start: s, char_end: e,
});
const book = {
  paragraphs: [
    { idx: 0, section_id: "s1", text: "", segments: [], tts_chunks: [chunk("p0c0", 0, 10), chunk("p0c1", 11, 20)] },
    { idx: 1, section_id: "s1", text: "", segments: [], tts_chunks: [chunk("p1c0", 0, 5)] },
  ],
} as unknown as Book;

describe("position helpers", () => {
  it("flattens chunks in book order and tags each with its paragraph", () => {
    expect(flattenChunks(book).map((c) => [c.id, c.para])).toEqual([["p0c0", 0], ["p0c1", 0], ["p1c0", 1]]);
  });

  it("clamps indexes, including an empty book", () => {
    expect(clampIndex(-3, 5)).toBe(0);
    expect(clampIndex(9, 5)).toBe(4);
    expect(clampIndex(2, 0)).toBe(0);
  });

  it("reports the reader's paragraph from the chunk index", () => {
    const flat = flattenChunks(book);
    expect([0, 1, 2].map((i) => readerPara(flat, i))).toEqual([0, 0, 1]);
    expect(readerPara([], 0)).toBe(0);
  });

  it("locks characters who first appear after the reader's paragraph", () => {
    const chars = [
      { id: "harry", first_para: 0 }, { id: "king", first_para: 40 }, { id: "ivy", first_para: 41 },
    ] as Character[];
    const { met, locked } = splitCharacters(chars, 40);
    expect(met.map((c) => c.id)).toEqual(["harry", "king"]);
    expect(locked.map((c) => c.id)).toEqual(["ivy"]);
  });

  it("estimates a minimum silent duration and scales with speed", () => {
    const flat = flattenChunks(book);
    expect(silentDurationMs(flat[2], 1)).toBe(900);
    expect(silentDurationMs({ ...flat[0], char_end: 300 }, 2)).toBeLessThan(silentDurationMs({ ...flat[0], char_end: 300 }, 1));
  });
});

describe("saved position", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
  });

  it("round-trips and clamps to the book length", () => {
    savePosition("b", 12);
    expect(loadPosition("b", 100)).toBe(12);
    expect(loadPosition("b", 5)).toBe(4);
    expect(loadPosition("other", 100)).toBe(0);
  });

  it("falls back to the start when storage is blocked or corrupt", () => {
    store.set("talkback:pos:b", "nonsense");
    expect(loadPosition("b", 10)).toBe(0);
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    };
    expect(loadPosition("b", 10)).toBe(0);
    expect(() => savePosition("b", 3)).not.toThrow();
  });
});

describe("the reader's place in a book whose chunks were rebuilt", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
  });
  const flat = (spec: [number, number, number][]): FlatChunk[] => {
    const n = new Map<number, number>();
    return spec.map(([para, s, e]) => {
      const k = n.get(para) ?? 0; n.set(para, k + 1);
      return { ...chunk(`p${para}c${k}`, s, e), para };
    });
  };
  // before the dialogue split: one chunk per paragraph. After: paragraphs 0 and 1 are split by speaker
  const before = flat([[0, 0, 90], [1, 0, 120], [2, 0, 50], [3, 0, 60]]);
  const after = flat([[0, 0, 30], [0, 31, 60], [0, 61, 90], [1, 0, 40], [1, 41, 80], [1, 81, 120], [2, 0, 50], [3, 0, 60]]);

  it("finds the same sentence in the new chunks", () => {
    expect(placeOf(after, { para: 2, char_start: 0 })).toBe(6);
    expect(placeOf(after, { para: 1, char_start: 41 })).toBe(4);
    expect(placeOf(after, { para: 1, char_start: 50 })).toBe(4); // inside a chunk: that chunk
    expect(placeOf(before, { para: 1, char_start: 81 })).toBe(1); // chunks merged again
  });

  it("never lands ahead of the paragraph the reader was in", () => {
    const gone = flat([[0, 0, 30], [3, 0, 60]]); // paragraphs 1 and 2 have nothing to read any more
    expect(placeOf(gone, { para: 2, char_start: 0 })).toBe(0);
    expect(placeOf([], { para: 2, char_start: 0 })).toBe(0);
  });

  it("opens the book at the same paragraph after it was processed", () => {
    savePosition("b", 2, before[2]); // reading paragraph 2 when the book had one chunk per paragraph
    expect(loadPosition("b", after.length, after)).toBe(6); // a bare index would be paragraph 0 again
    expect(after[loadPosition("b", after.length, after)].para).toBe(2);
  });

  it("keeps the index when the chunks are the same, and still reads a position saved by an older page", () => {
    savePosition("b", 5, after[5]);
    expect(loadPosition("b", after.length, after)).toBe(5);
    store.set("talkback:pos:b", "3");
    expect(loadPosition("b", after.length, after)).toBe(3);
    savePosition("b", 5, after[5]);
    expect(Number.parseInt(store.get("talkback:pos:b") as string, 10)).toBe(5); // an older page reads the new format
  });
});

describe("splitCharacters in full-book mode", () => {
  const chars = [
    { id: "a", name: "A", first_para: 0 },
    { id: "b", name: "B", first_para: 50 },
  ] as unknown as Character[];
  it("locks later characters by default", () => {
    const r = splitCharacters(chars, 5);
    expect(r.met.map((c) => c.id)).toEqual(["a"]);
    expect(r.locked.map((c) => c.id)).toEqual(["b"]);
  });
  it("unlocks everyone when spoilers are on", () => {
    const r = splitCharacters(chars, 5, true);
    expect(r.met.map((c) => c.id)).toEqual(["a", "b"]);
    expect(r.locked).toEqual([]);
  });
});
