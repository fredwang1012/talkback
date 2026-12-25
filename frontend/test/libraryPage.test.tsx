// @vitest-environment jsdom
// The library page: more than one book can be processed at a time, and a shelf that loads on the second try is not
// still called unreachable.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BookStatus, BookSummary } from "../src/api";

const h = vi.hoisted(() => ({
  books: [] as unknown[],
  failLoads: 0,
  hidden: [] as unknown[],
  status: {} as Record<string, unknown>,
  polls: {} as Record<string, { show: (s: unknown) => void; done: (s: unknown) => void; signal?: AbortSignal }>,
}));

vi.mock("../src/api", async (orig) => ({
  ...(await orig<typeof import("../src/api")>()),
  fetchBooks: vi.fn(async () => { if (h.failLoads > 0) { h.failLoads--; throw new Error("Failed to fetch"); } return h.books; }),
  fetchHiddenBooks: vi.fn(async () => h.hidden),
  fetchMe: vi.fn(async () => null),
  restoreBook: vi.fn(async () => {}),
  fetchBookStatus: vi.fn(async (id: string) => h.status[id]),
  startEnrichment: vi.fn(async () => ({ status: "ready", enrich: { status: "running", message: "Finding the main characters", progress: 0.1 } })),
  // like the real one: follows the book until it is done, or gives up (null) when the caller's signal is aborted
  pollEnrichment: vi.fn((id: string, onUpdate?: (s: BookStatus) => void, signal?: AbortSignal) => new Promise<BookStatus | null>((resolve) => {
    h.polls[id] = { show: (s) => { if (!signal?.aborted) onUpdate?.(s as BookStatus); }, done: (s) => resolve(signal?.aborted ? null : s as BookStatus), signal };
    signal?.addEventListener("abort", () => resolve(null));
  })),
}));

import Library from "../src/pages/Library";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const summary = (id: string, title: string): BookSummary => ({
  id, title, author: "A", kind: "novel", license: "", attribution: null, paragraphs: 10, sections: 1, characters: 0, cover: null,
} as BookSummary);
const failed = { status: "ready", enrich: { status: "error", message: "Character processing did not finish." } };
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
let root: Root; let host: HTMLElement;

beforeEach(() => {
  h.books = []; h.failLoads = 0; h.hidden = []; h.status = {}; h.polls = {};
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const button = (label: string) => [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").includes(label))!;
const notes = () => [...host.querySelectorAll(".volume-note")].map((n) => n.querySelector("span")!.textContent);

describe("processing two books at once", () => {
  it("goes on following the first book when the second is started", async () => {
    h.books = [summary("u-a-11111111", "Alpha"), summary("u-b-22222222", "Beta")];
    h.status = { "u-a-11111111": failed, "u-b-22222222": failed };
    await act(async () => { root.render(createElement(Library)); await flush(); });
    expect(notes()).toHaveLength(2);

    await act(async () => { button("Try processing Alpha again").click(); await flush(); });
    await act(async () => { h.polls["u-a-11111111"].show({ status: "ready", enrich: { status: "running", message: "Adding characters", progress: 0.3 } }); await flush(); });
    expect(notes()).toContain("Adding characters (30%)");

    await act(async () => { button("Try processing Beta again").click(); await flush(); });
    expect(h.polls["u-a-11111111"].signal?.aborted).toBe(false); // Alpha is still followed

    await act(async () => { h.polls["u-a-11111111"].show({ status: "ready", enrich: { status: "running", message: "Splitting the dialogue", progress: 0.7 } }); await flush(); });
    expect(notes()).toContain("Splitting the dialogue (70%)");
    await act(async () => { h.polls["u-a-11111111"].done({ status: "ready", enrich: { status: "done" } }); await flush(); });
    expect(notes().some((n) => n?.includes("Splitting the dialogue") || n?.includes("Adding characters"))).toBe(false); // not frozen at 30%
  });

  it("starting the same book again replaces its own follower only", async () => {
    h.books = [summary("u-a-11111111", "Alpha")];
    h.status = { "u-a-11111111": failed };
    await act(async () => { root.render(createElement(Library)); await flush(); });
    await act(async () => { button("Try processing Alpha again").click(); await flush(); });
    const first = h.polls["u-a-11111111"];
    await act(async () => { first.done({ status: "ready", enrich: { status: "error", message: "It failed again." } }); await flush(); });
    await act(async () => { button("Try processing Alpha again").click(); await flush(); });
    expect(h.polls["u-a-11111111"]).not.toBe(first);
    expect(h.polls["u-a-11111111"].signal?.aborted).toBe(false);
  });
});

describe("a shelf that loads on the second try", () => {
  it("is no longer called unreachable", async () => {
    h.failLoads = 1;
    h.books = [summary("alice", "Alice")];
    h.hidden = [{ id: "hp1", title: "Hidden one", author: "R" }];
    await act(async () => { root.render(createElement(Library)); await flush(); });
    expect(host.textContent).toContain("The library could not be reached");
    await act(async () => { button("Restore").click(); await flush(); }); // opens the list of hidden books
    await act(async () => { button("Restore: Hidden one").click(); await flush(); }); // any action loads the shelf again
    expect(host.textContent).toContain("Alice");
    expect(host.textContent).not.toContain("The library could not be reached");
  });
});
