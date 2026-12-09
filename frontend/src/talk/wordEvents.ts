/**
 * What is being spoken right now, as events a host app can follow to highlight text (docs/VOICE-AND-FACE.md).
 *
 * The server returns word timings with every English clip (`/api/tts`, `/api/speak`, `/api/read/audio`): seconds into
 * the clip and character offsets into the text that was sent. `wordAt` looks a moment up, `followWords` follows one
 * playing clip, and `createSpeechEvents` is what the two players (talk/sentencePlayer, reader/ReaderEngine) use to
 * report `start`, `word` and `end` for each thing they speak. Nothing here knows about books.
 */

/** One word of a clip, as the server sends it: seconds into the audio, offsets into the text sent. */
export type WordTiming = { start: number; end: number; char_start: number; char_end: number };

/** The word being spoken: its place in the timings, its offsets into the text, and its seconds in the clip. */
export type SpokenWord = { index: number; charStart: number; charEnd: number; start: number; end: number };

/**
 * `start`: the voice began (timings are null for a language without them: highlight the whole text).
 * `word`: another word began; null when the audio was moved back to before the first word.
 * `end`: the voice is over; `completed` is false when it was cut off (stop, barge-in, seek, another voice).
 * `Where` says what is spoken: `{ text }` for a sentence, `{ index, chunk }` for a book chunk.
 */
export type SpeechEvent<Where> =
  | ({ type: "start"; timestamps: WordTiming[] | null } & Where)
  | ({ type: "word"; word: SpokenWord | null } & Where)
  | ({ type: "end"; completed: boolean } & Where);

/** Calls `tick` once per frame until the returned function is called. Tests step it by hand. */
export type Frames = (tick: () => void) => () => void;

/** requestAnimationFrame where there is one (a hidden tab then pauses, like the audio it follows), else a timer. */
export const browserFrames: Frames = (tick) => {
  let on = true;
  let id: number | ReturnType<typeof setTimeout> = 0;
  const raf = typeof requestAnimationFrame === "function";
  const loop = () => {
    if (!on) return;
    tick();
    if (on) id = raf ? requestAnimationFrame(loop) : setTimeout(loop, 50);
  };
  id = raf ? requestAnimationFrame(loop) : setTimeout(loop, 50);
  return () => {
    on = false;
    if (raf) cancelAnimationFrame(id as number);
    else clearTimeout(id as ReturnType<typeof setTimeout>);
  };
};

/** The word whose start has passed at `t` seconds; it stays through the gap to the next one. Null before the first. */
export function wordAt(timestamps: WordTiming[] | null | undefined, t: number): SpokenWord | null {
  if (!timestamps) return null;
  let hit = -1;
  for (let i = 0; i < timestamps.length; i++) {
    if (timestamps[i].start <= t) hit = i;
    else break;
  }
  if (hit < 0) return null;
  const w = timestamps[hit];
  return { index: hit, charStart: w.char_start, charEnd: w.char_end, start: w.start, end: w.end };
}

/**
 * Follows one clip: `onWord` is called each time the word under the audio's own clock changes, never twice for the
 * same word. Because it reads `currentTime`, pause, a changed speed and a seek need no handling. Returns stop.
 */
export function followWords(audio: { currentTime?: number }, timestamps: WordTiming[], onWord: (word: SpokenWord | null) => void,
                            frames: Frames = browserFrames): () => void {
  let last = -1; // -1: no word yet
  return frames(() => {
    const w = wordAt(timestamps, audio.currentTime ?? 0);
    const index = w ? w.index : -1;
    if (index === last) return;
    last = index;
    onWord(w);
  });
}

/**
 * The events of one player. `start` opens a spoken unit (ending one still open as not completed) and follows its
 * words; `end` closes it. A listener that throws is reported to the console and never stops the voice.
 */
export function createSpeechEvents<Where extends object>(listener: (e: SpeechEvent<Where>) => void, frames: Frames = browserFrames) {
  let open: { where: Where; stop: () => void } | null = null;
  const emit = (e: SpeechEvent<Where>) => {
    try { listener(e); } catch (err) { console.error("speech listener failed", err); }
  };
  const end = (completed: boolean) => {
    const o = open;
    if (!o) return;
    open = null;
    o.stop();
    emit({ type: "end", completed, ...o.where });
  };
  return {
    start(where: Where, audio: { currentTime?: number }, timestamps: WordTiming[] | null | undefined): void {
      end(false);
      const stamps = timestamps && timestamps.length ? timestamps : null;
      const mine: { where: Where; stop: () => void } = { where, stop: () => {} };
      open = mine;
      emit({ type: "start", timestamps: stamps, ...where });
      if (stamps && open === mine) mine.stop = followWords(audio, stamps, (word) => emit({ type: "word", word, ...where }), frames);
    },
    end,
    get open(): boolean { return open !== null; },
  };
}
