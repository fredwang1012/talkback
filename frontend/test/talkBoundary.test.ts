// The frontend boundary of the voice and face layer (completion plan, item 10): what the book-free talk hook and the
// Realtime client may import. Checked on the source text: with `verbatimModuleSyntax` only an `import type` statement
// is erased, so every other import or re-export is a module that really loads.
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "../src");
type Import = { from: string; names: string[] };

/** The imports and re-exports of a source file that survive compilation, with the names they bring in. */
function runtimeImports(file: string): Import[] {
  const text = readFileSync(file, "utf8");
  const out: Import[] = [];
  const re = /^(?:import|export)\s+(type\s+)?([^;]*?)\s+from\s+"([^"]+)";/gm;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1]) continue; // `import type` / `export type`: erased
    const braces = /\{([^}]*)\}/.exec(m[2]);
    const names = braces ? braces[1].split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("type ")).map((s) => s.split(/\s+as\s+/)[0]) : [];
    out.push({ from: m[3], names });
  }
  for (const m of text.matchAll(/^import\s+"([^"]+)";/gm)) out.push({ from: m[1], names: [] });
  return out;
}

/** A relative import resolved to a file under src (null for a package). */
function resolveImport(file: string, from: string): string | null {
  if (!from.startsWith(".")) return null;
  const base = resolve(dirname(file), from.split("?")[0]); // "./x.js?raw": the file, without Vite's query
  for (const c of [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts"), resolve(base, "index.tsx")]) {
    if (existsSync(c) && /\.tsx?$/.test(c)) return c;
  }
  if (/\.[a-z]+$/.test(base) && existsSync(base)) return null; // a stylesheet, a worklet script: not source to walk
  throw new Error(`cannot resolve "${from}" from ${file}`);
}

const rel = (file: string) => relative(SRC, file).replace(/\\/g, "/");

/** Every source file that loads when `entry` does. `skip` drops one edge ("importer -> imported", paths under src). */
function closure(entry: string, skip: string[] = []): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const imp of runtimeImports(file)) {
      const target = resolveImport(file, imp.from);
      if (target && !skip.includes(`${rel(file)} -> ${rel(target)}`)) walk(target);
    }
  };
  walk(resolve(SRC, entry));
  return [...seen].map(rel).sort();
}

const bookBound = (files: string[]) => files.filter((f) => f.startsWith("pages/") || f === "talk/tools.ts" || f === "talk/sections.ts" || (f.startsWith("reader/") && f !== "reader/readAloud.ts"));

describe("talk boundary", () => {
  it("the walker sees runtime imports and skips type-only ones", () => {
    const imports = runtimeImports(resolve(SRC, "talk/useTalk.ts"));
    expect(imports.some((i) => i.from === "../api" && i.names.includes("fetchRetrieve"))).toBe(true);
    expect(closure("talk/tools.ts")).toContain("talk/sections.ts");
    expect(closure("talk/tools.ts")).not.toContain("reader/position.ts"); // imported as a type only
  });

  it("the Realtime client loads no book code: its tools are given to it", () => {
    const files = closure("talk/TalkClient.ts");
    expect(bookBound(files)).toEqual([]);
    expect(files).not.toContain("talk/webSearch.ts"); // which decides the tools from the kind of book
  });

  it("the book-free hook imports no book route and no book module", () => {
    const imports = runtimeImports(resolve(SRC, "talk/useVoiceTalk.ts"));
    const api = imports.filter((i) => i.from === "../api").flatMap((i) => i.names);
    expect(api.sort()).toEqual(["fetchRealtimeKey", "speak"]);
    const modules = imports.map((i) => i.from);
    for (const banned of ["./tools", "./webSearch", "./sections", "./useTalk"]) expect(modules).not.toContain(banned);
    expect(modules.filter((m) => m.startsWith("../pages") || (m.startsWith("../reader") && m !== "../reader/readAloud"))).toEqual([]);
  });

  it("the book-free hook and the turn controller load no book code at all", () => {
    // the quiz and the spoken commands are Talkback's: they are passed in (`commands`), not imported
    expect(bookBound(closure("talk/TalkController.ts"))).toEqual([]);
    expect(bookBound(closure("talk/useVoiceTalk.ts"))).toEqual([]);
  });

  it("Talkback's hook is the wrapper: it binds the book to the book-free hook", () => {
    const imports = runtimeImports(resolve(SRC, "talk/useTalk.ts"));
    expect(imports.some((i) => i.from === "./useVoiceTalk" && i.names.includes("useVoiceTalk"))).toBe(true);
    expect(imports.filter((i) => i.from === "../api").flatMap((i) => i.names).sort()).toEqual(["fetchRetrieve", "streamAnswer"]);
    expect(imports.some((i) => i.from === "./tools" && i.names.includes("TALK_COMMANDS"))).toBe(true); // and its commands
  });
});
