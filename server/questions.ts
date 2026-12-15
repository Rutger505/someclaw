// Pending ask_user questions per conversation (gateway `ask_user` frames, zeroclaw-patches 0003): tracked here so
// every browser sees them in the conversation list (sidebar badge, tab marker, notification), not just the one
// viewing the thread. Pure bookkeeping; the broker feeds it the running turn's events.
import type { GatewayEvent, PendingQuestion } from "../shared/protocol";

/** ask_user's default timeout (zeroclaw-tools ask_user.rs): assumed when a frame carries no timeout_secs. */
export const DEFAULT_ASK_TIMEOUT_SECS = 300;
/** Past the deadline this long without the gateway's tool_result (socket lost): no longer shown as waiting. */
export const EXPIRE_GRACE_MS = 30_000;
const QUESTION_CLIP = 200;
const FIRST_SEEN_KEPT = 200;

/** The turn's ask_user event still waiting for an answer: not answered here, no tool_result (timeout, error) yet. */
export function openAsk(turn: GatewayEvent[]): GatewayEvent | null {
  let open: GatewayEvent | null = null;
  for (const e of turn) {
    if (e.type === "ask_user") open = e;
    else if (e.type === "ask_user_answered" && open && e.request_id === open.request_id) open = null;
    else if (e.type === "tool_result" && ASK_TOOLS.has(String(e.name))) open = null; // timed out / failed (claude engine: denied)
  }
  return open;
}

/** Tools whose call asks the user: ZeroClaw's ask_user, Claude Code's AskUserQuestion (claude engine). */
const ASK_TOOLS = new Set(["ask_user", "AskUserQuestion"]);

/** Events that can open or close a question. */
export const questionEvent = (e: GatewayEvent) =>
  e.type === "ask_user" || e.type === "ask_user_answered" || (e.type === "tool_result" && ASK_TOOLS.has(String(e.name)));

export type Change = { id: string; kind: "asked" | "cleared"; q: PendingQuestion };

export class Questions {
  /** request_id → first seen (ms): a replayed frame (reattach) keeps its original deadline. */
  private first = new Map<string, number>();
  /** Last pending question per conversation, as last broadcast. */
  private last = new Map<string, PendingQuestion>();

  /** Copy of an ask_user frame with asked_at/deadline/timeout_secs/timeout set (once; later calls keep them). */
  stamp(e: GatewayEvent, now = Date.now()): GatewayEvent {
    if (e.type !== "ask_user" || typeof e.deadline === "string") return e;
    const id = String(e.request_id ?? "");
    const given = Number(e.timeout_secs);
    const fromGateway = Number.isFinite(given) && given > 0;
    const secs = fromGateway ? given : DEFAULT_ASK_TIMEOUT_SECS;
    let at = this.first.get(id);
    if (at === undefined) {
      at = now;
      this.first.set(id, at);
      if (this.first.size > FIRST_SEEN_KEPT) this.first.delete(this.first.keys().next().value!);
    }
    return {
      ...e,
      timeout_secs: secs,
      timeout: fromGateway ? "gateway" : "default",
      asked_at: new Date(at).toISOString(),
      deadline: new Date(at + secs * 1000).toISOString(),
    };
  }

  /** The turn's open question, null when none or past its deadline + grace. */
  pending(turn: GatewayEvent[], now = Date.now()): PendingQuestion | null {
    const raw = openAsk(turn);
    if (!raw) return null;
    const e = this.stamp(raw, now);
    const q: PendingQuestion = {
      request_id: String(e.request_id ?? ""),
      question: String(e.question ?? "").slice(0, QUESTION_CLIP),
      asked_at: String(e.asked_at),
      deadline: String(e.deadline),
      timeout_secs: Number(e.timeout_secs),
      timeout: e.timeout === "gateway" ? "gateway" : "default",
    };
    return now > Date.parse(q.deadline) + EXPIRE_GRACE_MS ? null : q;
  }

  /** Records the pending questions of a full conversation list; returns what changed since the last call. */
  observe(current: Map<string, PendingQuestion>): Change[] {
    const changes: Change[] = [];
    for (const [id, q] of this.last) {
      const now = current.get(id);
      if (!now || now.request_id !== q.request_id) changes.push({ id, kind: "cleared", q });
    }
    for (const [id, q] of current) {
      if (this.last.get(id)?.request_id !== q.request_id) changes.push({ id, kind: "asked", q });
    }
    this.last = new Map(current);
    return changes;
  }

  /** Earliest deadline + grace of the open questions (ms), to look again then; null when none. */
  nextExpiry(): number | null {
    let next: number | null = null;
    for (const q of this.last.values()) {
      const t = Date.parse(q.deadline) + EXPIRE_GRACE_MS;
      if (next === null || t < next) next = t;
    }
    return next;
  }
}
