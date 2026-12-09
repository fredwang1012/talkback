// Reading the links out of a Boson web_search result. Kept apart from webSearch.ts (which decides the tools from
// the kind of book) so the Realtime client loads no book code.
import { cleanSources, type Source } from "../api";

/**
 * Links in a web_search result. Live (captured 2026-10-24) each result is a numbered block:
 * "[1] Title", then the URL on its own line, then an excerpt. Any http(s) URL in the text counts; its title is the
 * "[n] ..." line just before it, else the host. At most `MAX_SOURCES`, deduplicated (cleanSources).
 */
export function sourcesFromSearchOutput(output: unknown): Source[] {
  if (typeof output !== "string" || !output.trim()) return [];
  const raw: { uri: string; title: string }[] = [];
  let title = "";
  for (const line of output.split(/\r?\n/)) {
    const t = line.trim();
    const numbered = /^\[\d+\]\s*(.+)$/.exec(t);
    if (numbered) { title = numbered[1].trim(); continue; }
    const md = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/.exec(t);
    if (md) { raw.push({ uri: md[2], title: md[1].trim() }); title = ""; continue; }
    const url = /https?:\/\/[^\s<>"'\])]+/.exec(t);
    if (!url) continue;
    const bare = url[0].replace(/[.,;:]+$/, "");
    raw.push({ uri: bare, title: t === bare ? title : title || "" });
    title = "";
  }
  return cleanSources(raw);
}
