// ZeroClaw's session outbox (zeroclaw-patches 0024): messages ZeroClaw sends one turn each once the session is free
// and its provider isn't rate limited (queued after a running turn, scheduled for a reset, late steers). The broker
// only mirrors it (REST + `outbox` frames) and maps it to the browser protocol; it never sends outbox items itself.
import type { LegacyOutbox, LegacyScheduled, Outbox, Resume, Scheduled, UsageWindow } from "../shared/protocol";

/** model_provider: provider ref the item's turn runs on, null = the agent's default (channel sessions: the channel's). */
export type GwOutboxItem = { id: string; content: string; send_at: number | null; source: string; created_at: number; model_provider: string | null };
export type GwOutbox = { session_id: string; paused: boolean; paused_error: string | null; paused_at: number | null; items: GwOutboxItem[] };
export type GwOutboxSummary = { session_id: string; paused: boolean; paused_error: string | null; paused_at: number | null; count: number; next_send_at: number | null };

/** After a usage window's reported reset (rounded to the minute: shown times stay hh:00). */
export const RESUME_MARGIN_MS = 20_000;

/** Failed outbox call: HTTP status + the gateway's `{error: code, ...}`. message keeps both (shown in the UI as is). */
export class OutboxError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}

/** Gateway without the outbox routes (ZeroClaw before 0024): its catch-all 404 `not_found` or a 405 for the method,
 * not a "Session not found" / outbox_item_not_found 404. */
export const routeMissing = (e: unknown) => e instanceof OutboxError && (e.status === 405 || (e.status === 404 && e.code === "not_found"));

export function outboxError(method: string, path: string, status: number, body: string): OutboxError {
  let code = body.trim().slice(0, 200) || `HTTP ${status}`;
  let extra: Record<string, unknown> = {};
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    if (j && typeof j === "object" && typeof j.error === "string") {
      code = j.error;
      const { error: _, ...rest } = j;
      extra = rest;
    }
  } catch {
    // not JSON: the raw body is the code
  }
  const detail = Object.entries(extra).filter(([k]) => k !== "path").map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
  return new OutboxError(status, code, `outbox ${method} ${path}: ${status} ${code}${detail ? ` (${detail})` : ""}`, extra);
}

const enc = encodeURIComponent;

/** Who runs an item's turn. ZeroClaw doesn't remember a conversation's model, so every item carries it. Web sessions:
 * the agent + the conversation's model ("" = agent default, field omitted), the same value its /ws/chat socket gets;
 * channel sessions: null (they run on the channel's model, neither field sent). */
export type RunAs = { agent: string; model: string } | null;

/** POST body of a new outbox item. */
export function enqueueBody(content: string, sendAt: number | null, runAs: RunAs): Record<string, unknown> {
  const body: Record<string, unknown> = { content };
  if (sendAt !== null) body.send_at = sendAt;
  if (runAs) {
    body.agent = runAs.agent;
    if (runAs.model) body.model_provider = runAs.model;
  }
  return body;
}

export type OutboxClient = ReturnType<typeof outboxClient>;

/** REST client for the outbox routes. session id = the id the broker addresses /api/sessions/{id} with (gateway
 * sessions without `gw_`, channel sessions by their full key). */
export function outboxClient(base: string, token: () => string | null, fetchFn: typeof fetch = fetch) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const t = token();
    if (!t) throw new OutboxError(0, "no_token", `outbox ${method} ${path}: no gateway token yet (open someclaw in a browser and pair)`);
    const res = await fetchFn(base + path, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${t}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw outboxError(method, path, res.status, text);
    return (text ? JSON.parse(text) : null) as T;
  }
  const box = (id: string) => `/api/sessions/${enc(id)}/outbox`;
  return {
    list: () => call<{ sessions: GwOutboxSummary[] }>("GET", "/api/outbox").then((r) => r.sessions ?? []),
    get: (id: string) => call<GwOutbox>("GET", box(id)),
    /** send_at: unix seconds; null = when the session is free. A new web session id is created by this POST. */
    enqueue: (id: string, content: string, sendAt: number | null, runAs: RunAs) => call<GwOutboxItem>("POST", box(id), enqueueBody(content, sendAt, runAs)),
    /** send_at null = send when free; model_provider null = agent default; absent = unchanged. */
    patch: (id: string, item: string, p: { content?: string; send_at?: number | null; model_provider?: string | null }) => call<GwOutboxItem>("PATCH", `${box(id)}/${enc(item)}`, p),
    remove: (id: string, item: string) => call<null>("DELETE", `${box(id)}/${enc(item)}`),
    resume: (id: string) => call<GwOutbox>("POST", `${box(id)}/resume`),
  };
}

/** Conversation's model changed: every queued item follows it (PATCH model_provider; model "" = agent default).
 * Returns how many were updated; a failed one is logged and skipped. Never logs content. */
export async function retargetItems(id: string, items: Pick<GwOutboxItem, "id" | "model_provider">[], model: string, client: Pick<OutboxClient, "patch">, log: Pick<Console, "log" | "warn"> = console): Promise<number> {
  const want = model || null;
  let n = 0;
  for (const i of items) {
    if ((i.model_provider ?? null) === want) continue;
    try {
      await client.patch(id, i.id, { model_provider: want });
      n++;
    } catch (e) {
      log.warn(`broker: ${id}: outbox item ${i.id} kept model ${i.model_provider ?? "default"}, PATCH to ${want ?? "default"} failed (${e instanceof OutboxError ? `${e.status} ${e.code}` : String(e)})`);
    }
  }
  if (items.length) log.log(`broker: ${id}: ${n} of ${items.length} outbox item(s) moved to model ${want ?? "default"}`);
  return n;
}

/** Unix seconds for a send time. */
export const unixSecs = (ms: number) => Math.floor(ms / 1000);

/** Label of the usage window whose reset (+ margin) is `atMs` (scheduled for that reset), else null. */
export function resetLabel(atMs: number, windows: UsageWindow[]): string | null {
  for (const w of windows) {
    if (!w.resets_at) continue;
    if (Math.abs(Date.parse(w.resets_at) + RESUME_MARGIN_MS - atMs) <= 90_000) return w.label;
  }
  return null;
}

/** Gateway outbox -> browser shape: items without a time (dispatch order) + paused state, items with one. */
export function toUi(o: GwOutbox | undefined, windows: UsageWindow[]): { outbox: Outbox | null; scheduled: Scheduled[] } {
  if (!o) return { outbox: null, scheduled: [] };
  const plain = o.items.filter((i) => i.send_at === null || i.send_at === undefined);
  const scheduled = o.items
    .filter((i) => typeof i.send_at === "number")
    .map((i) => ({ id: i.id, text: i.content, source: i.source, at: new Date(i.send_at! * 1000).toISOString(), label: resetLabel(i.send_at! * 1000, windows) }))
    .sort((a, b) => a.at.localeCompare(b.at));
  const held = o.paused ? (o.paused_error ?? "paused") : null;
  return {
    outbox: plain.length || held ? { items: plain.map((i) => ({ id: i.id, text: i.content, source: i.source })), held } : null,
    scheduled,
  };
}

/** The outbox has something to show (the broker keeps such sessions listed and in its cache). */
export const outboxBusy = (o: GwOutbox | undefined) => !!o && (o.items.length > 0 || o.paused);

export type Legacy = { outbox: Record<string, LegacyOutbox>; scheduled: Record<string, LegacyScheduled[]>; resume: Record<string, Resume> };
/** error: last failure (status + code), shown with the messages left in state. */
export type MigrateResult = { migrated: number; kept: number; missing: boolean; error: string | null };

/**
 * Persisted messages of older someclaw (its own outbox, scheduled sends, rate-limit holds) -> ZeroClaw's outbox, in
 * order per session: holds first (they were due first), then the outbox, then scheduled ones (with send_at). Each is
 * removed from `legacy` only after the gateway took it (201); a failure keeps it and the rest of that session (order).
 * Gateway without the routes: everything stays, missing = true (retried later). runAs: the conversation's current
 * model. Mutates `legacy`; never logs content.
 */
export async function migrateLegacy(legacy: Legacy, client: Pick<OutboxClient, "enqueue">, runAs: (id: string) => RunAs, log: Pick<Console, "log" | "warn" | "error"> = console, now = Date.now()): Promise<MigrateResult> {
  const r: MigrateResult = { migrated: 0, kept: 0, missing: false, error: null };
  const ids = [...new Set([...Object.keys(legacy.resume), ...Object.keys(legacy.outbox), ...Object.keys(legacy.scheduled)])];
  for (const id of ids) prune(legacy, id);
  for (const [n, id] of ids.entries()) {
    const hold = legacy.resume[id];
    // a usage hold went out at its reset: keep that time; 429 holds and old turn resumes: when free (ZeroClaw waits
    // for 429 limits itself)
    const holdAt = hold?.queuedOnly && hold.source !== "429" ? Date.parse(hold.at) : NaN;
    const entries: { kind: string; text: string; sendAt: number | null; drop: () => void }[] = [
      ...(hold?.queued ?? []).map((text) => ({ kind: "held", text, sendAt: holdAt > now ? unixSecs(holdAt) : null, drop: () => void hold!.queued!.shift() })),
      ...(legacy.outbox[id]?.items ?? []).map((text) => ({ kind: "outbox", text, sendAt: null, drop: () => void legacy.outbox[id]!.items.shift() })),
      ...(legacy.scheduled[id] ?? []).map((s) => {
        const at = Date.parse(s.at);
        return { kind: "scheduled", text: s.text, sendAt: Number.isFinite(at) ? unixSecs(at) : null, drop: () => void legacy.scheduled[id]!.shift() };
      }),
    ];
    for (const [i, e] of entries.entries()) {
      try {
        const item = await client.enqueue(id, e.text, e.sendAt, runAs(id));
        e.drop();
        r.migrated++;
        log.log(`broker: ${id}: migrated ${e.kind} message into ZeroClaw's outbox (item ${item?.id ?? "?"}${e.sendAt !== null ? `, send_at ${new Date(e.sendAt * 1000).toISOString()}` : ""})`);
      } catch (err) {
        const why = err instanceof OutboxError ? `${err.status} ${err.code}` : String(err);
        r.kept += entries.length - i;
        r.error = `${id}: ${why}`;
        if (routeMissing(err)) {
          r.missing = true;
          for (const other of ids.slice(n + 1)) r.kept += pending(legacy, other);
          log.warn(`broker: outbox migration: gateway has no outbox routes (${why}, ZeroClaw before zeroclaw-patches 0024): ${r.kept} message(s) kept in state, retried later`);
          prune(legacy, id);
          return r;
        }
        log.error(`broker: ${id}: outbox migration of a ${e.kind} message failed (${why}): ${entries.length - i} message(s) kept in state, retried later`);
        break;
      }
    }
    prune(legacy, id);
  }
  return r;
}

/** Empty legacy entries go (an old turn resume without queued messages has nothing to send). */
function prune(legacy: Legacy, id: string) {
  if (legacy.resume[id] && !legacy.resume[id].queued?.length) delete legacy.resume[id];
  if (legacy.outbox[id] && !legacy.outbox[id].items.length) delete legacy.outbox[id];
  if (legacy.scheduled[id] && !legacy.scheduled[id].length) delete legacy.scheduled[id];
}

/** Messages of a session still in the legacy state. */
export const pending = (legacy: Legacy, id: string) => (legacy.resume[id]?.queued?.length ?? 0) + (legacy.outbox[id]?.items.length ?? 0) + (legacy.scheduled[id]?.length ?? 0);
