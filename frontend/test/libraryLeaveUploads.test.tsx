// @vitest-environment jsdom
// Several files are sent one after another. Opening a book while some still wait must not drop them: the library page
// goes away, the files the reader chose are still theirs to get, and their cards are there on the way back.
import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BookStatus } from "../src/api";

type Sent = { name: string; done: (bookId: string) => void; fail: (e: Error) => void };
const h = vi.hoisted(() => ({ sent: [] as Sent[], books: [] as unknown[], polls: [] as { id: string; done: (s: unknown) => void }[] }));

vi.mock("../src/api", async (orig) => ({
  ...(await orig<typeof import("../src/api")>()),
  fetchBooks: vi.fn(async () => h.books),
  fetchHiddenBooks: vi.fn(async () => []),
  fetchMe: vi.fn(async () => null),
  fetchBookStatus: vi.fn(async () => ({ status: "ready" })),
  describeBook: vi.fn(async () => null),
  uploadBook: vi.fn((file: File) => new Promise<{ book_id: string }>((resolve, reject) => {
    h.sent.push({ name: file.name, done: (book_id) => resolve({ book_id }), fail: reject });
  })),
  startEnrichment: vi.fn(async () => ({ status: "ready", enrich: { status: "running", message: "Starting", progress: 0 } })),
  // a book that stays "Reading" until the test settles it or the caller stops following it
  pollUpload: vi.fn((id: string, _settled: unknown, onUpdate?: (s: BookStatus) => void, signal?: AbortSignal) => new Promise<BookStatus | null>((resolve) => {
    onUpdate?.({ status: "processing", message: "Reading" } as BookStatus);
    h.polls.push({ id, done: (s) => resolve(signal?.aborted ? null : s as BookStatus) });
    signal?.addEventListener("abort", () => resolve(null));
  })),
}));

import Library from "../src/pages/Library";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
let root: Root; let host: HTMLElement;
const mount = async (strict = false) => {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(strict ? createElement(StrictMode, null, createElement(Library)) : createElement(Library)); await flush(); });
};
const leave = () => { act(() => root.unmount()); host.remove(); };
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").includes(label))!;
const cards = () => [...host.querySelectorAll(".job")].map((c) => `${c.querySelector(".job-title")!.textContent}: ${c.querySelector(".job-line")!.textContent}`);

async function addFiles(names: string[]) {
  await act(async () => { button("Add book").click(); await flush(); });
  const input = host.querySelector<HTMLInputElement>("#ab-file")!;
  Object.defineProperty(input, "files", { configurable: true, value: names.map((n) => new File(["text"], n, { type: "text/plain" })) });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await flush(); });
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await flush(); });
}

beforeEach(() => {
  h.sent.length = 0; h.books = []; h.polls.length = 0;
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  }
});
afterEach(() => { vi.restoreAllMocks(); });

describe("leaving the library while files wait to upload", () => {
  it("still sends the files that were waiting, and shows them on the way back", async () => {
    await mount();
    await addFiles(["one.txt", "two.txt", "three.txt"]);
    expect(h.sent.map((s) => s.name)).toEqual(["one.txt"]);
    expect(cards()).toEqual(["one: Uploading…", "two: Waiting to upload", "three: Waiting to upload"]);

    leave(); // the reader opens a book
    await act(async () => { h.sent[0].done("u-one-11111111"); await flush(); });
    expect(h.sent.map((s) => s.name)).toEqual(["one.txt", "two.txt"]);

    await mount(true); // and comes back (as the app mounts it: effects run twice in development)
    expect(cards()).toEqual(["one: Reading…", "two: Uploading…", "three: Waiting to upload"]);
    await act(async () => { h.sent[1].done("u-two-22222222"); await flush(); });
    expect(cards()).toEqual(["one: Reading…", "two: Reading…", "three: Uploading…"]);
    await act(async () => { h.sent[2].fail(new Error("The file could not be read.")); await flush(); });
    expect(cards()[2]).toBe("three: The file could not be read.");
    for (const name of ["one", "two", "three"]) await act(async () => { button(`Dismiss ${name}`)?.click(); await flush(); });
    expect(cards()).toEqual(["one: Reading…", "two: Reading…"]); // only a finished card can be dismissed
    leave();
  });

  it("follows a book once after its processing is confirmed", async () => {
    await mount();
    const before = cards().length;
    await addFiles(["four.txt"]);
    await act(async () => { h.sent[0].done("u-four-44444444"); await flush(); });
    const four = () => h.polls.filter((p) => p.id === "u-four-44444444"); // the two cards of the test above are still there
    expect(four()).toHaveLength(1);
    await act(async () => { four()[0].done({ status: "ready", enrich: { status: "awaiting_confirmation", estimate_usd: 0.2 } }); await flush(); });
    expect(cards()[before]).toBe("four: Readable now. Characters, voices and recap need processing.");
    await act(async () => { button("Process with characters").click(); await flush(); });
    expect(four()).toHaveLength(2); // one new follow, not two
    leave();
  });
});
