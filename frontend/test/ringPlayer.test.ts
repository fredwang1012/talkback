import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RingPlayer } from "../src/audio/playback";

let contexts: { closed: boolean }[];
let failLoads: number;

beforeEach(() => {
  contexts = [];
  failLoads = 0;
  vi.stubGlobal("URL", { createObjectURL: () => "blob:x", revokeObjectURL: () => {} });
  vi.stubGlobal("Blob", class {});
  vi.stubGlobal("AudioContext", class {
    sampleRate = 24000; state = "running"; closed = false; destination = {}; currentTime = 0;
    audioWorklet = { addModule: async () => { if (failLoads > 0) { failLoads--; throw new Error("The worklet could not be loaded."); } } };
    constructor() { contexts.push(this); }
    async close() { this.closed = true; this.state = "closed"; }
    async resume() {}
  });
  vi.stubGlobal("AudioWorkletNode", class { port = { onmessage: null, postMessage() {}, close() {} }; connect() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

describe("RingPlayer start-up", () => {
  it("tries again after a start that failed, and leaves no audio context behind", async () => {
    failLoads = 1;
    const player = new RingPlayer();
    await expect(player.resume()).rejects.toThrow("could not be loaded");
    expect(contexts[0].closed).toBe(true);
    await player.resume(); // the next press to talk starts the player
    expect(contexts).toHaveLength(2);
    expect(contexts[1].closed).toBe(false);
    await player.close();
  });

  it("starts once however often it is asked", async () => {
    const player = new RingPlayer();
    await Promise.all([player.resume(), player.resume()]);
    await player.resume();
    expect(contexts).toHaveLength(1);
    await player.close();
  });
});
