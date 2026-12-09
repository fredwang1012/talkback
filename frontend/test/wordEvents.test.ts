import { describe, expect, it, vi } from "vitest";
import { ReaderEngine, type AudioLike as EngineAudio, type ChunkEvent, type TtsResult } from "../src/reader/ReaderEngine";
import type { FlatChunk } from "../src/reader/position";
import { createSentenceSpeaker, type AudioLike, type SentenceEvent } from "../src/talk/sentencePlayer";
import { followWords, wordAt, type WordTiming } from "../src/talk/wordEvents";

// "It was late." : It [0,2) at 0.0 s, was [3,6) at 0.4 s, late [7,11) at 0.9 s
const WORDS: WordTiming[] = [
  { start: 0.0, end: 0.3, char_start: 0, char_end: 2 },
  { start: 0.4, end: 0.8, char_start: 3, char_end: 6 },
  { start: 0.9, end: 1.4, char_start: 7, char_end: 11 },
];

/** Frames the test steps by hand (the app uses requestAnimationFrame). */
function manualFrames() {
  const ticks = new Set<() => void>();
  return {
    frames: (tick: () => void) => { ticks.add(tick); return () => { ticks.delete(tick); }; },
    step: () => [...ticks].forEach((t) => t()),
    running: () => ticks.size,
  };
}

describe("wordAt", () => {
  it("is the word whose start has passed, held through the gap to the next one", () => {
    expect(wordAt(WORDS, 0)).toEqual({ index: 0, charStart: 0, charEnd: 2, start: 0, end: 0.3 });
    expect(wordAt(WORDS, 0.35)?.index).toBe(0); // between words: the last one stays lit
    expect(wordAt(WORDS, 0.4)?.index).toBe(1);
    expect(wordAt(WORDS, 99)).toEqual({ index: 2, charStart: 7, charEnd: 11, start: 0.9, end: 1.4 });
  });

  it("is null before the first word and when there are no timings", () => {
    expect(wordAt([{ start: 0.5, end: 1, char_start: 0, char_end: 2 }], 0.2)).toBeNull();
    expect(wordAt(null, 1)).toBeNull();
    expect(wordAt([], 1)).toBeNull();
  });
});

describe("followWords", () => {
  it("reports each word once, in order, as the audio's own clock passes it", () => {
    const f = manualFrames();
    const audio = { currentTime: 0 };
    const seen: (number | null)[] = [];
    followWords(audio, [{ start: 0.2, end: 0.3, char_start: 0, char_end: 2 }, ...WORDS.slice(1)], (w) => seen.push(w ? w.index : null), f.frames);
    f.step();                       // 0 s: nothing is spoken yet, so nothing is reported
    audio.currentTime = 0.25; f.step(); f.step();
    audio.currentTime = 0.5; f.step();
    audio.currentTime = 0.6; f.step();
    audio.currentTime = 1.2; f.step();
    expect(seen).toEqual([0, 1, 2]);
  });

  it("reports null when the audio is moved back to before the first word", () => {
    const f = manualFrames();
    const audio = { currentTime: 0.5 };
    const seen: (number | null)[] = [];
    followWords(audio, [{ start: 0.2, end: 0.3, char_start: 0, char_end: 2 }], (w) => seen.push(w ? w.index : null), f.frames);
    f.step();
    audio.currentTime = 0; f.step();
    expect(seen).toEqual([0, null]);
  });

  it("stops for good when its stop function is called", () => {
    const f = manualFrames();
    const audio = { currentTime: 0 };
    const seen: unknown[] = [];
    const stop = followWords(audio, WORDS, (w) => seen.push(w), f.frames);
    stop();
    audio.currentTime = 1; f.step();
    expect(f.running()).toBe(0);
    expect(seen).toEqual([]);
  });
});

// ---------- the sentence speaker (answers, recaps, any text a host speaks) ----------

type Fake = AudioLike & { url: string; currentTime: number };

function speakerSetup(timestamps: WordTiming[] | null = WORDS, listen = true) {
  const f = manualFrames();
  const clips: Fake[] = [];
  const events: SentenceEvent[] = [];
  const frames = vi.fn(f.frames);
  const s = createSentenceSpeaker(
    async (t: string) => ({ audio_url: `/m/${t}.mp3`, timestamps }),
    (url) => { const a = { url, currentTime: 0, onended: null, onerror: null, play: () => Promise.resolve(), pause() {} } as Fake; clips.push(a); return a; },
    listen ? { onSpeech: (e) => events.push(e), frames } : { frames },
  );
  const brief = () => events.map((e) => e.type === "word" ? `word:${e.word ? e.text.slice(e.word.charStart, e.word.charEnd) : null}`
    : e.type === "end" ? `end:${e.completed}` : `start:${e.text}`);
  return { s, clips, events, brief, f, frames };
}

describe("createSentenceSpeaker onSpeech", () => {
  it("tells a host when a sentence starts, each word as it is spoken, and when it ends", async () => {
    const { s, clips, events, brief, f } = speakerSetup();
    const done = s.play("It was late.");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ type: "start", text: "It was late.", timestamps: WORDS });
    f.step();
    clips[0].currentTime = 0.5; f.step();
    clips[0].currentTime = 1.0; f.step();
    clips[0].onended?.();
    await done;
    expect(brief()).toEqual(["start:It was late.", "word:It", "word:was", "word:late", "end:true"]);
    expect(f.running()).toBe(0);
  });

  it("ends a sentence that was cut off as not completed, and reports no word after that", async () => {
    const { s, clips, events, brief, f } = speakerSetup();
    const done = s.play("It was late.");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    f.step();
    s.stop();
    await done;
    clips[0].currentTime = 1; f.step();
    expect(brief()).toEqual(["start:It was late.", "word:It", "end:false"]);
  });

  it("still reports start and end when the clip has no word timings (another language)", async () => {
    const { s, clips, events, brief, f, frames } = speakerSetup(null);
    const done = s.play("Era tarde.");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ type: "start", text: "Era tarde.", timestamps: null });
    f.step();
    clips[0].onended?.();
    await done;
    expect(brief()).toEqual(["start:Era tarde.", "end:true"]);
    expect(frames).not.toHaveBeenCalled();
  });

  it("reports sentences one after another, each with its own text", async () => {
    const { s, clips, events, brief } = speakerSetup(null);
    const a = s.play("One."); await vi.waitFor(() => expect(events).toHaveLength(1)); clips[0].onended?.(); await a;
    const b = s.play("Two."); await vi.waitFor(() => expect(events).toHaveLength(3)); clips[1].onended?.(); await b;
    expect(brief()).toEqual(["start:One.", "end:true", "start:Two.", "end:true"]);
  });

  it("does no extra work when nobody listens", async () => {
    const { s, clips, frames } = speakerSetup(WORDS, false);
    const done = s.play("It was late.");
    await vi.waitFor(() => expect(clips).toHaveLength(1));
    await Promise.resolve();
    clips[0].onended?.();
    await done;
    expect(frames).not.toHaveBeenCalled();
  });

  it("keeps playing when the host's listener throws", async () => {
    const f = manualFrames();
    const clips: Fake[] = [];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = createSentenceSpeaker(async () => ({ audio_url: "/x", timestamps: WORDS }),
      (url) => { const a = { url, currentTime: 0, onended: null, onerror: null, play: () => Promise.resolve(), pause() {} } as Fake; clips.push(a); return a; },
      { onSpeech: () => { throw new Error("host bug"); }, frames: f.frames });
    const done = s.play("It was late.");
    await vi.waitFor(() => expect(errors).toHaveBeenCalled());
    f.step();
    clips[0].onended?.();
    await expect(done).resolves.toBeUndefined();
    errors.mockRestore();
  });
});

// ---------- the reader engine (a book, chunk by chunk) ----------

class FakeAudio implements EngineAudio {
  currentTime = 0;
  playbackRate = 1;
  preservesPitch = false;
  preload = "";
  onended: (() => void) | null = null;
  constructor(public src: string) {}
  async play() {}
  pause() {}
  finish() { this.onended?.(); }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function engineSetup(listen = true) {
  const f = manualFrames();
  const frames = vi.fn(f.frames);
  const audios: FakeAudio[] = [];
  const chunks: FlatChunk[] = Array.from({ length: 3 }, (_, i) => ({
    id: `c${i}`, speaker: "narrator", voice: "marcus", tts_text: "It was late.", char_start: 0, char_end: 12, para: i }));
  const engine = new ReaderEngine(chunks, {
    fetchTts: async (chunk): Promise<TtsResult> => ({ audio_url: `/media/${chunk.id}.mp3`, timestamps: WORDS }),
    createAudio: (url) => { const a = new FakeAudio(url); audios.push(a); return a; },
    frames,
  });
  const seen: string[] = [];
  const off = listen ? engine.onSpeech((e: ChunkEvent) => seen.push(
    e.type === "word" ? `word:${e.chunk.id}:${e.word?.index ?? null}` : e.type === "end" ? `end:${e.chunk.id}:${e.completed}` : `start:${e.chunk.id}:${e.index}:${e.timestamps?.length}`)) : () => {};
  const audioFor = (id: string) => audios.find((a) => a.src.endsWith(`${id}.mp3`))!;
  return { engine, f, frames, seen, audioFor, off };
}

describe("ReaderEngine onSpeech", () => {
  it("reports each chunk's start, its words and its end, then the next chunk", async () => {
    const { engine, f, seen, audioFor } = engineSetup();
    engine.play();
    await flush();
    f.step();
    audioFor("c0").currentTime = 0.5; f.step();
    audioFor("c0").finish();
    await flush();
    f.step();
    expect(seen).toEqual(["start:c0:0:3", "word:c0:0", "word:c0:1", "end:c0:true", "start:c1:1:3", "word:c1:0"]);
  });

  it("ends a chunk the reader left by seeking as not completed", async () => {
    const { engine, f, seen } = engineSetup();
    engine.play();
    await flush();
    f.step();
    engine.seek(2);
    await flush();
    expect(seen).toEqual(["start:c0:0:3", "word:c0:0", "end:c0:false", "start:c2:2:3"]);
  });

  it("keeps the chunk open across pause and resume", async () => {
    const { engine, f, seen, audioFor } = engineSetup();
    engine.play();
    await flush();
    f.step();
    engine.pause();
    f.step();
    engine.play();
    await flush();
    audioFor("c0").currentTime = 1; f.step();
    expect(seen).toEqual(["start:c0:0:3", "word:c0:0", "word:c0:2"]);
  });

  it("reports the start of a chunk that loaded while paused, when it is then played", async () => {
    const { engine, f, seen } = engineSetup();
    engine.play();
    engine.pause();              // paused before the audio arrived: the chunk is loaded but its voice never began
    await flush();
    expect(seen).toEqual([]);
    engine.play();
    await flush();
    f.step();
    expect(seen).toEqual(["start:c0:0:3", "word:c0:0"]);
  });

  it("ends the chunk and stops following when the engine is disposed or the listener leaves", async () => {
    const a = engineSetup();
    a.engine.play();
    await flush();
    a.engine.dispose();
    expect(a.seen).toEqual(["start:c0:0:3", "end:c0:false"]);
    expect(a.f.running()).toBe(0);

    const b = engineSetup();
    b.engine.play();
    await flush();
    b.off();
    b.audioFor("c0").currentTime = 1; b.f.step();
    expect(b.seen).toEqual(["start:c0:0:3"]);
    expect(b.f.running()).toBe(0);
  });

  it("does no extra work when nobody listens, and activeWord still answers", async () => {
    const { engine, frames, audioFor } = engineSetup(false);
    engine.play();
    await flush();
    audioFor("c0").currentTime = 0.5;
    expect(engine.activeWord()).toEqual({ charStart: 3, charEnd: 6 });
    expect(frames).not.toHaveBeenCalled();
  });
});
