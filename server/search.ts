// Full-text search over conversations via the gateway's search route (zeroclaw-patches 0023, GET /api/sessions/search).
// The gateway matches raw content (every term, user + assistant only); here hits are re-checked against what the UI
// shows as the message (hidden blocks stripped), so a term inside a hidden block doesn't count.
import { splitAttachments } from "../shared/attachments";
import {
  assistantParts,
  parseCron,
  parseCronJob,
  parseFork,
  parseResume,
  parseSkills,
  stripCutOff,
  stripDatePrefix,
  stripSteers,
  type SearchHit,
  type SearchResult,
} from "../shared/protocol";
import { issueSummary } from "../shared/todos";
import { api } from "./gateway";

const MAX_HITS = 3; // per conversation, shown under it
const SNIPPET = 140;
const LIMIT = 2000; // gateway max; raw hits before the visibility check

type GatewayHit = { session_id: string; index: number; role: "user" | "assistant"; content: string; snippet: string };

/** Message text as the UI shows it; null = not a message (tool call/result). */
function visible(role: string, content: string): string | null {
  if (role === "user") {
    let t = parseSkills(stripCutOff(stripDatePrefix(content))).text;
    t = parseCronJob(parseFork(stripSteers(t)).text).text;
    t = issueSummary(parseResume(t).text);
    const { files, text } = splitAttachments(t);
    return [text, ...files.map((f) => f.name)].filter(Boolean).join(" ") || null;
  }
  if (role === "assistant") return assistantParts(parseCron(content).text).text.trim() || null;
  return null;
}

/** ~SNIPPET chars of single-line text around offset `at`. */
function snippet(flat: string, at: number) {
  const start = Math.max(0, at - 40);
  return `${start > 0 ? "…" : ""}${flat.slice(start, start + SNIPPET)}${start + SNIPPET < flat.length ? "…" : ""}`;
}

/** Every term (whitespace-split, case-insensitive) in one message. ids: conversations that may match (the listed ones). */
export async function search(token: string, q: string, ids: Set<string>): Promise<SearchResult[]> {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const res = await api<{ results: GatewayHit[]; truncated: boolean }>(
    token,
    `/api/sessions/search?q=${encodeURIComponent(q)}&limit=${LIMIT}`,
  );
  if (res.truncated) console.warn(`search: gateway cut off at ${LIMIT} raw hits (${terms.length} terms), older matches missing`);
  return collect(res.results, terms, ids);
}

/** Gateway hits (newest first) → per-conversation results, re-matched on the visible text. Exported for tests. */
export function collect(hits: GatewayHit[], terms: string[], ids: Set<string>): SearchResult[] {
  const out = new Map<string, SearchResult>();
  for (const r of hits) {
    const id = r.session_id;
    if (!ids.has(id)) continue;
    // markdown emphasis/code/heading marks are noise in a one-line snippet
    const text = visible(r.role, r.content)?.replace(/\*\*|`+|^#{1,6}\s+/gm, "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const lower = text.toLowerCase();
    if (!terms.every((t) => lower.includes(t))) continue;
    let res = out.get(id);
    if (!res) out.set(id, (res = { id, hits: [], total: 0 }));
    res.total++;
    if (res.hits.length < MAX_HITS) res.hits.push({ at: r.index, role: r.role, snippet: snippet(text, lower.indexOf(terms[0]!)) } satisfies SearchHit);
  }
  return [...out.values()];
}
