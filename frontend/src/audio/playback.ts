// Adapted from boson-ai/higgs-realtime-tutorial (Apache-2.0). Modified for Talkback.
import playbackWorkletSource from "./worklets/playback-processor.js?raw";
import { addWorkletModule } from "./loadWorklet";
import { AUDIO_RATE } from "./constants";

/** base64 text -> the raw bytes it encodes. */
function base64ToBytes(base64: string): ArrayBuffer {
  // Audio cannot travel through a JSON protocol as raw bytes, so the API
  // base64-encodes it. `atob` reverses that, giving a string whose character
  // codes are the byte values.
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/**
 * Plays the audio the model sends us.
 *
 * The interesting work happens in the worklet (see
 * `worklets/playback-processor.js`); this class is the main-thread handle for
 * it — set up the AudioContext, decode base64, hand the bytes over.
 */
export class RingPlayer {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private initPromise: Promise<void> | null = null;
  private closed = false;
  private readonly onSpeakingChange?: (speaking: boolean) => void;
  /** Resolvers waiting for a `flushed` reply from the worklet. */
  private pendingFlush: Array<(ms: number) => void> = [];
  /** Held by pausePlayback: the context is suspended on purpose, so new audio must not wake it. */
  private held = false;
  /**
   * Main-thread estimate of the played position (#135 voice-timed captions), on the AudioContext clock: everything
   * queued since reset, minus what is still ahead of the clock. The clock stops while the context is suspended
   * (pause), so the estimate pauses with the voice. Truncation still uses the worklet's exact count (flush).
   */
  private queuedMs = 0;
  private queueEnd = 0; // ctx time (s) at which the queued audio runs out

  constructor(onSpeakingChange?: (speaking: boolean) => void) {
    this.onSpeakingChange = onSpeakingChange;
  }

  private ensureInit(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      // Request the same rate the API is sending. If the context ran at a
      // different rate the browser would resample for us, which sounds fine but
      // breaks the sample-counting we rely on in Part 2.
      this.closed = false;
      const ctx = new AudioContext({ sampleRate: AUDIO_RATE });
      try {
        await addWorkletModule(ctx, playbackWorkletSource);
      } catch (e) {
        // A start that failed is not kept: the promise would reject every later press to talk until the page is
        // loaded again, and its context would stay open (browsers allow only a few).
        this.initPromise = null;
        await ctx.close().catch(() => {});
        throw e;
      }
      // close() ran while the worklet was loading (React StrictMode mounts, then unmounts): do not leak this context.
      if (this.closed) { await ctx.close().catch(() => {}); return; }

      const node = new AudioWorkletNode(ctx, "playback-processor", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });

      node.port.onmessage = (e: MessageEvent) => {
        const d = e.data as { type: string; played?: number };
        if (d.type === "flushed") {
          // Samples -> milliseconds. This division is only correct because the
          // context runs at the same rate the API sends at (see AUDIO_RATE).
          const ms = ((d.played ?? 0) / AUDIO_RATE) * 1000;
          this.pendingFlush.shift()?.(ms);
          this.onSpeakingChange?.(false);
        } else if (d.type === "drained") {
          this.onSpeakingChange?.(false);
        }
      };

      node.connect(ctx.destination);
      this.ctx = ctx;
      this.node = node;

      if (ctx.sampleRate !== AUDIO_RATE) {
        console.warn(
          `AudioContext is running at ${ctx.sampleRate} Hz, not ${AUDIO_RATE}. ` +
            `Playback will still work, but Part 2's truncate timing will drift.`,
        );
      }
    })();
    return this.initPromise;
  }

  /**
   * Browsers refuse to start audio until the user has interacted with the page,
   * so this has to be called from inside a click handler — we call it from
   * "Connect". Creating the context outside a gesture leaves it `suspended` and
   * everything is silent with no error anywhere.
   */
  async resume(): Promise<void> {
    await this.ensureInit();
    if (this.ctx?.state === "suspended") await this.ctx.resume();
  }

  /** Hand one base64 PCM16 chunk to the ring buffer. */
  enqueueBase64(base64: string): void {
    if (!this.node) return;
    // Never let a context that went to sleep swallow a whole reply silently.
    if (this.ctx?.state === "suspended" && !this.held) void this.ctx.resume().catch(() => {});
    const buf = base64ToBytes(base64);
    if (this.ctx) {
      const now = this.ctx.currentTime;
      const ms = (buf.byteLength / 2 / AUDIO_RATE) * 1000;
      this.queueEnd = Math.max(this.queueEnd, now) + ms / 1000;
      this.queuedMs += ms;
    }
    // The second argument transfers ownership of the buffer to the audio thread
    // instead of copying it. At ~120 chunks per reply the copies would add up.
    this.node.port.postMessage({ type: "samples", payload: buf }, [buf]);
    this.onSpeakingChange?.(true);
  }

  /**
   * Zero the played-sample counter. Call at the start of each assistant turn,
   * so `flush()` reports milliseconds into *this* reply rather than into the
   * whole session.
   */
  reset(): void {
    this.node?.port.postMessage({ type: "reset" });
    this.queuedMs = 0;
    this.queueEnd = this.ctx?.currentTime ?? 0;
  }

  /** Milliseconds of this reply played so far (since reset), estimated without stopping playback (#135). */
  playedMs(): number {
    if (!this.ctx) return 0;
    const ahead = Math.max(0, this.queueEnd - this.ctx.currentTime) * 1000;
    return Math.max(0, this.queuedMs - ahead);
  }

  /**
   * Stop playing immediately, discarding whatever is queued.
   *
   * Resolves with how many milliseconds were actually played since the last
   * `reset()` — the number the server needs in `conversation.item.truncate`.
   * It has to come back asynchronously because only the audio thread knows it.
   */
  flush(): Promise<number> {
    if (!this.node) return Promise.resolve(0);
    if (this.held) { this.held = false; void this.ctx?.resume().catch(() => {}); } // the worklet must run to answer
    this.queuedMs = this.playedMs(); // the rest is dropped
    this.queueEnd = this.ctx?.currentTime ?? 0;
    return new Promise((resolve) => {
      this.pendingFlush.push(resolve);
      this.node!.port.postMessage({ type: "flush" });
    });
  }

  /**
   * Pause the reply where it is: suspending the AudioContext stops the worklet mid-buffer, so nothing queued is lost
   * and `resumePlayback` continues from the same sample. The played-sample counter stays right for truncation.
   */
  async pausePlayback(): Promise<void> {
    this.held = true;
    if (this.ctx?.state === "running") await this.ctx.suspend().catch(() => {});
  }

  async resumePlayback(): Promise<void> {
    if (!this.held) return;
    this.held = false;
    if (this.ctx?.state === "suspended") await this.ctx.resume().catch(() => {});
  }

  async close(): Promise<void> {
    this.held = false;
    this.closed = true;
    const ctx = this.ctx;
    this.ctx = null;
    this.node = null;
    this.initPromise = null;
    this.pendingFlush.splice(0).forEach((r) => r(0)); // never leave an interrupt() waiting on a dead worklet
    if (ctx && ctx.state !== "closed") await ctx.close().catch(() => {});
  }
}
