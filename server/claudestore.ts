// History of claude-engine threads (server/claude.ts): they aren't gateway sessions, so someclaw keeps the chat itself,
// in the gateway's history shape (role user/assistant, content, created_at): the prompt at turn start, steers when sent,
// the reply at the turn's end. Tool logs and turn models index into it like into gateway history. List metadata lives
// in state.claude (one save with the rest of the state); history per thread in <dir>/<id>.json, written atomically.
import { mkdirSync } from "node:fs";
import type { ClaudeMeta } from "./state";
import type { HistoryMessage, SearchResult } from "../shared/protocol";
import { collect } from "./search";

type Io = { read<T>(file: string, fallback: T): T; write(file: string, data: string): void };

export class ClaudeStore {
  constructor(
    private dir: string,
    private meta: Record<string, ClaudeMeta>,
    private io: Io,
    private save: () => void,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private file = (id: string) => `${this.dir}/${encodeURIComponent(id)}.json`;

  has = (id: string) => id in this.meta;
  get = (id: string): ClaudeMeta | undefined => this.meta[id];
  ids = () => Object.keys(this.meta);

  /** Metadata of a thread, created on first use. */
  ensure(id: string, now = new Date().toISOString()): ClaudeMeta {
    return (this.meta[id] ??= { created_at: now, last_activity: now, message_count: 0 });
  }

  history(id: string): HistoryMessage[] {
    return this.has(id) ? this.io.read<HistoryMessage[]>(this.file(id), []) : [];
  }

  /** Appends one message; returns the history length after it. */
  append(id: string, role: "user" | "assistant", content: string, now = new Date().toISOString()): number {
    const m = this.ensure(id, now);
    const h = [...this.history(id), { role, content, created_at: now }];
    this.io.write(this.file(id), JSON.stringify(h));
    m.message_count = h.length;
    m.last_activity = now;
    this.save();
    console.debug(`claude: ${id}: ${role} message stored (${h.length} now)`);
    return h.length;
  }

  update(id: string, patch: Partial<ClaudeMeta>) {
    Object.assign(this.ensure(id), patch);
    this.save();
  }

  /** Every term (case-insensitive) in one visible message, newest first; same shape and rules as the gateway search. */
  search(q: string, ids: Set<string>): SearchResult[] {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const hits = [];
    for (const id of this.ids()) {
      if (!ids.has(id)) continue;
      const h = this.history(id);
      for (let i = h.length - 1; i >= 0; i--) {
        const m = h[i]!;
        if ((m.role !== "user" && m.role !== "assistant") || !terms.every((t) => m.content.toLowerCase().includes(t))) continue;
        hits.push({ session_id: id, index: i, role: m.role as "user" | "assistant", content: m.content, snippet: "", at: m.created_at });
      }
    }
    hits.sort((a, b) => b.at.localeCompare(a.at));
    return collect(hits, terms, ids);
  }
}
