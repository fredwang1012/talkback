import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MicCapture } from "../src/audio/capture";

let streams: { stopped: boolean }[];
let contexts: { state: string; closed: boolean }[];
let gum: (() => void) | null;
let constraints: unknown[];

beforeEach(() => {
  streams = [];
  contexts = [];
  gum = null;
  constraints = [];
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: (c: unknown) => new Promise((resolve) => {
        constraints.push(c);
        const s = { stopped: false, getTracks: () => [{ stop: () => { s.stopped = true; } }] };
        streams.push(s);
        gum = () => resolve(s);
      }),
    },
  });
  vi.stubGlobal("URL", { createObjectURL: () => "blob:x", revokeObjectURL: () => {} });
  vi.stubGlobal("Blob", class {});
  vi.stubGlobal("AudioContext", class {
    sampleRate = 48000; state = "running"; closed = false; destination = {};
    audioWorklet = { addModule: async () => {} };
    constructor() { contexts.push(this); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    async close() { this.closed = true; this.state = "closed"; }
    async resume() {}
  });
  vi.stubGlobal("AudioWorkletNode", class { port = { onmessage: null, close() {} }; connect() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

describe("MicCapture start/stop races", () => {
  it("a second start while the first is pending opens only one stream", async () => {
    const mic = new MicCapture(() => {});
    const a = mic.start(), b = mic.start();
    expect(streams.length).toBe(1);
    gum!();
    await Promise.all([a, b]);
    expect(contexts.length).toBe(1);
    expect(mic.active).toBe(true);
    await mic.stop();
    expect(streams[0].stopped).toBe(true);
    expect(contexts[0].closed).toBe(true);
  });

  it("a tap that releases before the mic opens leaves nothing running", async () => {
    const mic = new MicCapture(() => {});
    const a = mic.start();
    await mic.stop();
    gum!();
    await a;
    expect(streams[0].stopped).toBe(true);
    expect(contexts.length).toBe(0);
    expect(mic.active).toBe(false);
  });
});

describe("MicCapture pressed again quickly", () => {
  it("a press while the last stop is still closing opens the microphone again", async () => {
    let closeDone!: () => void;
    const mic = new MicCapture(() => {});
    const a = mic.start(); gum!(); await a;
    (contexts[0] as unknown as { close: () => Promise<void> }).close = () => new Promise<void>((r) => { closeDone = r; });
    const stopping = mic.stop(); // the browser takes a moment to close the audio context
    const b = mic.start();
    expect(streams.length).toBe(2);
    gum!(); await b;
    closeDone(); await stopping;
    expect(mic.active).toBe(true); // the late end of the first stop left the new recording alone
    expect(streams[1].stopped).toBe(false);
    await mic.stop();
    expect(streams[1].stopped).toBe(true);
  });

  it("a second press while the first, released one still waits for the microphone records", async () => {
    const mic = new MicCapture(() => {});
    const a = mic.start(); const first = gum!;
    await mic.stop();
    const b = mic.start();
    expect(streams.length).toBe(2);
    const second = gum!;
    first(); await a;
    second(); await b;
    expect(streams.map((s) => s.stopped)).toEqual([true, false]);
    expect(mic.active).toBe(true);
    await mic.stop();
    expect(streams[1].stopped).toBe(true);
  });

  it("turns the microphone off when the audio worklet cannot be loaded", async () => {
    vi.stubGlobal("AudioContext", class {
      sampleRate = 48000; state = "running"; closed = false; destination = {};
      audioWorklet = { addModule: async () => { throw new Error("blocked by the page's policy"); } };
      constructor() { contexts.push(this); }
      async close() { this.closed = true; this.state = "closed"; }
    });
    const mic = new MicCapture(() => {});
    const a = mic.start(); gum!();
    await expect(a).rejects.toThrow();
    expect(streams[0].stopped).toBe(true);
    expect(contexts[0].closed).toBe(true);
    expect(mic.active).toBe(false);
  });
});

describe("MicCapture constraints", () => {
  it("asks for echo cancellation, noise suppression and auto gain, so the character's voice stays out of the mic (#103)", async () => {
    const mic = new MicCapture(() => {});
    const a = mic.start();
    gum!();
    await a;
    expect(constraints[0]).toMatchObject({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    await mic.stop();
  });
});
