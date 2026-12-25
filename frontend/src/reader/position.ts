import type { Book, Character, TtsChunk } from "../api";

/** One readable unit: a TTS chunk plus where it sits in the book; `caption`: it reads a figure's caption (#40);
 * `translation`: it reads chunk `of` in a second language (bilingual reading, reader/bilingual.ts). */
export type FlatChunk = TtsChunk & { para: number; caption?: boolean; translation?: { lang: string; of: string } };

export function flattenChunks(book: Book): FlatChunk[] {
  return book.paragraphs.flatMap((p) => p.tts_chunks.map((c) => ({ ...c, para: p.idx, ...(p.kind === "figure" ? { caption: true } : {}) })));
}

/**
 * The chunk continuous reading goes on to after `i`, or -1 at the end. With `skipCaptions` figure captions are passed
 * over (the chunk list itself never changes, so saved positions stay valid; a click on a caption still reads it).
 */
export function nextChunk(chunks: FlatChunk[], i: number, skipCaptions: boolean): number {
  for (let n = i + 1; n < chunks.length; n++) if (!(skipCaptions && chunks[n].caption)) return n;
  return -1;
}

const CAPTIONS_KEY = "talkback:readCaptions";

/** Whether figure captions are read aloud (#40): on unless the reader turned it off. */
export function loadReadCaptions(): boolean {
  try { return localStorage.getItem(CAPTIONS_KEY) !== "0"; } catch { return true; }
}

export function saveReadCaptions(on: boolean): void {
  try { localStorage.setItem(CAPTIONS_KEY, on ? "1" : "0"); } catch { /* storage can be blocked */ }
}

export function clampIndex(i: number, length: number): number {
  return length === 0 ? 0 : Math.max(0, Math.min(i, length - 1));
}

/** The paragraph the reader has reached. Drives spoiler filtering, so it must never run ahead of the chunk. */
export function readerPara(chunks: FlatChunk[], index: number): number {
  return chunks[clampIndex(index, chunks.length)]?.para ?? 0;
}

/** Characters the reader has met. Everything else stays locked (spoiler rule, mirrored from the backend) unless the reader chose full-book mode. */
export function splitCharacters(all: Character[], para: number, fullBook = false) {
  const characters = all.filter((c) => c.main !== false); // only main characters can be talked to
  if (fullBook) return { met: characters, locked: [] as Character[] }; // spoilers on: everyone is available
  return {
    met: characters.filter((c) => c.first_para <= para),
    locked: characters.filter((c) => c.first_para > para),
  };
}

/** Rough silent reading time for one chunk, used until audio exists. */
export function silentDurationMs(chunk: FlatChunk, speed: number): number {
  const spoken = chunk.char_end - chunk.char_start;
  return Math.max(900, (spoken / 15 / speed) * 1000);
}

const key = (bookId: string) => `talkback:pos:${bookId}`;

/**
 * The chunk that reads the text at `char_start` of paragraph `para`: where the reader is after the book's chunks were
 * rebuilt (the dialogue split, equation reading and a chunk-rule upgrade all re-chunk a book, so an index or a chunk
 * id from before points at other text). Never ahead of that paragraph (spoilers): a paragraph with nothing to read
 * any more gives the last chunk before it.
 */
export function placeOf(chunks: FlatChunk[], at: { para: number; char_start: number }): number {
  let best = -1;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (c.para > at.para) break;
    if (c.para < at.para) { best = i; continue; } // the last chunk before the paragraph, until one in it is found
    if (best < 0 || chunks[best].para < at.para || c.char_start <= at.char_start) best = i;
  }
  return Math.max(0, best);
}

/**
 * The saved place as an index into `chunks`. It is stored as "index:paragraph:char_start": when the chunk at the
 * index is no longer that part of that paragraph, the place is found again by paragraph and offset. A position
 * saved by an older page (a bare index) is used as it is.
 */
export function loadPosition(bookId: string, length: number, chunks?: FlatChunk[]): number {
  try {
    const raw = localStorage.getItem(key(bookId));
    const [n, para, start] = (raw ?? "0").split(":").map((x) => Number.parseInt(x, 10));
    if (!Number.isFinite(n)) return 0;
    if (chunks && Number.isFinite(para) && Number.isFinite(start)) {
      const c = chunks[n];
      if (!c || c.para !== para || c.char_start !== start) return placeOf(chunks, { para, char_start: start });
    }
    return clampIndex(n, length);
  } catch {
    return 0;
  }
}

/** `chunk`: the chunk at `index`, so the place survives a re-chunked book (an older page still reads the index). */
export function savePosition(bookId: string, index: number, chunk?: FlatChunk): void {
  try {
    localStorage.setItem(key(bookId), chunk ? `${index}:${chunk.para}:${chunk.char_start}` : String(index));
  } catch {
    /* storage can be blocked; the reader still works without it */
  }
}
