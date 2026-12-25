// @vitest-environment jsdom
// The Voice Lab's recorders ask the browser for the microphone or the camera, which can take as long as the person
// needs to answer the permission prompt. A Cancel or a closed dialog in that time must leave nothing switched on.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/api", async (orig) => ({
  ...(await orig<typeof import("../src/api")>()),
  fetchAccountVoices: vi.fn(async () => null),
}));

import CameraCapture from "../src/reader/CameraCapture";
import { AddVoiceForm } from "../src/reader/LabDialogs";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type FakeStream = { on: boolean; getTracks: () => { stop: () => void }[] };
let streams: FakeStream[]; let grant: (() => void)[]; let recorders: { state: string }[];
let root: Root; let host: HTMLElement;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes(label))!;

beforeEach(() => {
  streams = []; grant = []; recorders = [];
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: () => new Promise((resolve) => {
        const s: FakeStream = { on: true, getTracks: () => [{ stop: () => { s.on = false; } }] };
        grant.push(() => { streams.push(s); resolve(s); }); // the person answers the permission prompt
      }),
    },
  });
  vi.stubGlobal("MediaRecorder", class {
    state = "inactive"; mimeType = "audio/webm"; ondataavailable: unknown = null; onstop: (() => void) | null = null;
    constructor() { recorders.push(this); }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.onstop?.(); }
  });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("camera", () => {
  it("is switched off when Cancel came before the permission was given", async () => {
    await act(async () => { root.render(createElement(CameraCapture, { onUse: () => {} })); await flush(); });
    await act(async () => { button("Take photo").click(); await flush(); });
    await act(async () => { button("Cancel").click(); await flush(); });
    await act(async () => { grant[0](); await flush(); });
    expect(streams[0].on).toBe(false);
  });

  it("keeps the camera of a second try, not the cancelled first one", async () => {
    await act(async () => { root.render(createElement(CameraCapture, { onUse: () => {} })); await flush(); });
    await act(async () => { button("Take photo").click(); await flush(); });
    await act(async () => { button("Cancel").click(); await flush(); });
    await act(async () => { button("Take photo").click(); await flush(); });
    await act(async () => { grant[1](); await flush(); });
    await act(async () => { grant[0](); await flush(); });
    expect(streams.map((s) => s.on)).toEqual([true, false]); // granted in this order: the second try's, then the first's
    await act(async () => { button("Cancel").click(); await flush(); });
    expect(streams.every((s) => !s.on)).toBe(true);
  });
});

describe("voice recording", () => {
  const form = () => createElement(AddVoiceForm, { faces: [], audioAvailable: true, onDone: () => {}, onCancel: () => {} });

  it("does not start when the dialog was closed before the permission was given", async () => {
    await act(async () => { root.render(form()); await flush(); });
    await act(async () => { button("Record").click(); await flush(); });
    await act(async () => { root.render(createElement("div")); await flush(); }); // the dialog is closed
    await act(async () => { grant[0](); await flush(); });
    expect(streams[0].on).toBe(false);
    expect(recorders.some((r) => r.state === "recording")).toBe(false);
  });

  it("lets go of the microphone when the browser cannot record", async () => {
    vi.stubGlobal("MediaRecorder", class { constructor() { throw new Error("NotSupportedError"); } });
    await act(async () => { root.render(form()); await flush(); });
    await act(async () => { button("Record").click(); await flush(); });
    await act(async () => { grant[0](); await flush(); });
    expect(streams[0].on).toBe(false);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });
});
