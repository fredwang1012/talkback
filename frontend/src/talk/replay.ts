/**
 * Replay of a finished reply (issue 67). Each reply's voice is kept in memory, bounded to the last MAX_REPLAYS:
 * either the per-sentence TTS clips (Gemini path; the lip-sync video is re-opened from the server cache) or the
 * Realtime PCM chunks. Replaying costs nothing. Only one reply plays at a time.
 */
import { AUDIO_RATE } from "../audio/constants";
import { isPlayInterrupted } from "../audio/mediaErrors";
import type { Clip, SentenceSpeaker } from "./sentencePlayer";

export const MAX_REPLAYS = 20;

export type ReplayItem =
  | { kind: "sentences"; parts: { text: string; clip: Clip }[] }
  | { kind: "pcm"; chunks: string[] };

export interface ReplayStore {
  /**
   * Keep a sentence's place in reply `id` before its voice exists, and give its clip (null: it could not be voiced)
   * to the function returned. Sentences are voiced a few at a time and a short one is often ready before the longer
   * one in front of it, so the place is fixed when synthesis starts, not when it ends.
   */
  reserveSentence(id: number, text: string): (clip: Clip | null) => void;
  /** A sentence whose clip is known already; the same text again replaces that sentence's clip. */
  addSentence(id: number, text: string, clip: Clip): void;
  addPcm(id: number, b64: string): void;
  get(id: number): ReplayItem | undefined;
  has(id: number): boolean;
  ids(): number[];
  clear(): void;
}

export function createReplayStore(max = MAX_REPLAYS, onChange?: () => void): ReplayStore {
  const items = new Map<number, ReplayItem>(); // insertion order = age
  type Slot = { text: string; clip: Clip | null | undefined }; // undefined: still being voiced; null: it failed
  const slots = new Map<number, Slot[]>(); // each sentence reply's sentences in the order they were asked for
  const touch = (id: number, make: () => ReplayItem): ReplayItem => {
    let it = items.get(id);
    if (!it) {
      it = make();
      items.set(id, it);
      while (items.size > max) { const old = items.keys().next().value as number; items.delete(old); slots.delete(old); }
    }
    return it;
  };
  /** A reply with nothing to play yet (its first sentence is still being voiced) is not offered. */
  const ready = (it: ReplayItem | undefined) => it !== undefined && (it.kind === "pcm" || it.parts.length > 0);
  const slotsOf = (id: number, it: Extract<ReplayItem, { kind: "sentences" }>): Slot[] => {
    let list = slots.get(id);
    if (!list) { list = it.parts.map((p) => ({ ...p })); slots.set(id, list); }
    return list;
  };
  const publish = (it: Extract<ReplayItem, { kind: "sentences" }>, list: Slot[]) => {
    it.parts = list.flatMap((s) => (s.clip ? [{ text: s.text, clip: s.clip }] : []));
    onChange?.();
  };
  return {
    reserveSentence(id, text) {
      const it = touch(id, () => ({ kind: "sentences", parts: [] }));
      if (it.kind !== "sentences") return () => {};
      const list = slotsOf(id, it);
      const slot: Slot = { text, clip: undefined };
      list.push(slot);
      return (clip) => {
        if (items.get(id) !== it) return; // cleared, or pushed out by newer replies, while it was being voiced
        slot.clip = clip;
        publish(it, list);
      };
    },
    addSentence(id, text, clip) {
      const it = touch(id, () => ({ kind: "sentences", parts: [] }));
      if (it.kind !== "sentences") return;
      const list = slotsOf(id, it);
      const known = list.find((s) => s.text === text && s.clip);
      if (known) known.clip = clip; else list.push({ text, clip });
      publish(it, list);
    },
    addPcm(id, b64) {
      const it = touch(id, () => ({ kind: "pcm", chunks: [] }));
      if (it.kind === "pcm") it.chunks.push(b64);
      onChange?.();
    },
    get: (id) => (ready(items.get(id)) ? items.get(id) : undefined),
    has: (id) => ready(items.get(id)),
    ids: () => [...items].filter(([, it]) => ready(it)).map(([id]) => id),
    clear() { items.clear(); slots.clear(); onChange?.(); },
  };
}

/** Base64 PCM16 mono chunks as one WAV file, so an <audio> element can replay a Realtime reply. */
export function pcmToWav(chunks: string[], rate = AUDIO_RATE): Uint8Array<ArrayBuffer> {
  const bytes = chunks.map((c) => { const s = atob(c); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; });
  const len = bytes.reduce((n, b) => n + b.length, 0);
  const out = new Uint8Array(44 + len);
  const v = new DataView(out.buffer);
  const tag = (o: number, s: string) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); v.setUint32(4, 36 + len, true); tag(8, "WAVE"); tag(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, "data"); v.setUint32(40, len, true);
  let o = 44;
  for (const b of bytes) { out.set(b, o); o += b.length; }
  return out;
}

/** A reply being played. `pause` holds it at this moment and `resume` continues it (#90); both optional. */
export type ReplayRun = { done: Promise<void>; stop: () => void; pause?: () => void; resume?: () => boolean };

/** Speak the parts in order. `stop` cancels for good: a stopped speaker must not go on to the next part. */
export function runSentences(parts: { text: string }[], speaker: SentenceSpeaker): ReplayRun {
  let cancelled = false;
  const done = (async () => {
    parts.slice(1).forEach((p) => speaker.prefetch(p.text));
    for (const p of parts) {
      if (cancelled) return;
      await speaker.play(p.text);
    }
  })();
  return {
    done, stop: () => { cancelled = true; speaker.stop(); },
    pause: () => speaker.pause?.(), resume: () => speaker.resume?.() ?? false,
  };
}

export interface ReplayPlayer {
  /** Plays reply `id`; when it is the one playing, pauses it (or stops it if it cannot pause); resumes it when paused.
   * Anything else playing or paused stops first. */
  toggle(id: number): void;
  stop(): void;
  playing(): number | null;
  paused(): number | null;
}

export function createReplayPlayer(
  store: ReplayStore,
  run: (item: ReplayItem) => ReplayRun,
  onChange: (playing: number | null) => void,
  onError?: (e: unknown) => void,
): ReplayPlayer {
  let current: { id: number; run: ReplayRun; paused?: boolean } | null = null;
  const set = (c: typeof current) => { current = c; onChange(c && !c.paused ? c.id : null); };
  const stop = () => {
    const c = current;
    if (!c) return;
    set(null);
    c.run.stop();
  };
  return {
    stop,
    playing: () => (current && !current.paused ? current.id : null),
    paused: () => (current?.paused ? current.id : null),
    toggle(id) {
      const c = current;
      if (c?.id === id) {
        if (c.paused) { if (c.run.resume?.()) { set({ ...c, paused: false }); return; } stop(); }
        else if (c.run.pause) { c.run.pause(); set({ ...c, paused: true }); return; }
        else { stop(); return; }
      }
      stop();
      const item = store.get(id);
      if (!item) return;
      let r: ReplayRun;
      try { r = run(item); } catch (e) { onError?.(e); return; }
      const mine = { id, run: r };
      set(mine);
      r.done.then(() => {}, (e) => onError?.(e)).then(() => { if (current?.run === r) set(null); });
    },
  };
}

/** Plays a Realtime reply's PCM through an <audio> element. */
export function runPcm(chunks: string[], make: (url: string) => HTMLAudioElement = (u) => new Audio(u)): ReplayRun {
  const url = URL.createObjectURL(new Blob([pcmToWav(chunks)], { type: "audio/wav" }));
  const audio = make(url);
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    audio.onended = () => resolve();
    audio.onerror = () => reject(new Error("Could not replay the reply."));
    // paused before the first sound: the browser rejects this play(); the replay is paused, not broken
    Promise.resolve(audio.play()).catch((e) => { if (!isPlayInterrupted(e)) reject(e); });
  }).finally(() => URL.revokeObjectURL(url));
  return {
    done, stop: () => { audio.onended = null; audio.pause(); finish(); },
    pause: () => audio.pause(),
    resume: () => { Promise.resolve(audio.play()).catch((e) => { if (!isPlayInterrupted(e)) audio.onerror?.(new Event("error")); }); return true; },
  };
}
