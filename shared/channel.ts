// Pure helpers for channel conversations (WhatsApp) written to over /ws/chat (zeroclaw-patches 0016): the socket opens
// the channel session by its key, sends inject into the channel's queue and every turn of the session streams to it.

/** Refusals of a sent message (`error` frame instead of `accepted`): the socket stays open. */
export const SEND_REFUSALS = new Set(["EMPTY_CONTENT", "CHANNELS_NOT_RUNNING", "CHANNEL_BUSY", "CHANNEL_SESSION_UNROUTABLE"]);
/** Refusals of the socket itself (CHANNEL_SESSION_UNROUTABLE also at open): the gateway closes it with 1008. */
export const OPEN_REFUSALS = new Set(["CHANNEL_SESSION_FORBIDDEN", "CHANNEL_SESSION_UNKNOWN", "CHANNEL_SESSION_UNROUTABLE"]);

/** Readable refusal: code stays in the text (real errors in the UI). */
export const refusalText = (m: { [k: string]: unknown }) =>
  `${String(m.code ?? "error")}${m.message ? `: ${String(m.message)}` : ""}`;

/** Channel session row gone (deleted by /new): back with the next inbound channel message. Not a failed turn. */
export const UNKNOWN_SESSION = "CHANNEL_SESSION_UNKNOWN";
/** Send error caused by an unknown channel session (refusal text, or a socket close after it, starting with the code). */
export const sessionUnknown = (error: string) => error.startsWith(UNKNOWN_SESSION);

type Out = { items: string[]; held: string | null; wait?: string | null };

/** Refused message back to the front of the outbox, waiting for the session (not held as failed). */
export function holdForSession(out: Out | undefined, text: string, error: string): Out {
  const o = out ?? { items: [], held: null };
  o.items.unshift(text);
  o.wait = error;
  return o;
}

/** Channel socket opened (session known again): clears the wait. True when the outbox can be sent now. */
export function releaseWait(out: Out | undefined): boolean {
  if (!out?.wait) return false;
  out.wait = null;
  return out.items.length > 0 && !out.held;
}

/** Outbox with something to send now: not paused after a failed turn, not waiting for its channel session. */
export const outboxReady = (out: Out | undefined) => !!out?.items.length && !out.held && !out.wait;

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 15_000;
/** Socket refused (CHANNEL_SESSION_*): config or session problem, retrying fast won't fix it. */
const REFUSED_RETRY_MS = 5 * 60_000;

/** Delay before reopening a closed channel socket; `attempt` counts failed reopens since the last good open. */
export function reconnectDelay(attempt: number, refused: boolean): number {
  if (refused) return REFUSED_RETRY_MS;
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.max(0, attempt));
}

const KEEP_RECENT_MS = 7 * 24 * 60 * 60_000;
const KEEP_MAX = 3;

/** Channel sessions whose socket stays open while the broker runs (live WhatsApp turns, unread): active in the last
 * week, newest first, at most KEEP_MAX (gateway allows wss.max_sessions_per_client sockets). Viewed ones on top. */
export function keptChannels(
  sessions: { session_id: string; channel_id: string | null; last_activity: string }[],
  viewed: Set<string>,
  now: number,
): string[] {
  const time = (s: string) => Date.parse(s.replace(/(\.\d{3})\d+/, "$1"));
  const channel = sessions.filter((s) => s.channel_id);
  const recent = channel
    .filter((s) => now - time(s.last_activity) < KEEP_RECENT_MS)
    .sort((a, b) => time(b.last_activity) - time(a.last_activity))
    .slice(0, KEEP_MAX)
    .map((s) => s.session_id);
  const open = channel.map((s) => s.session_id).filter((id) => viewed.has(id) && !recent.includes(id));
  return [...open, ...recent];
}

// ---------- steers (zeroclaw-patches 0018) ----------
// A followed channel turn records `steer` (taken as steering) and `steer_queued` (runs as its own next turn) for every
// message offered to it, WhatsApp (origin channel) or ours (origin web, message_id = the `accepted` id). Shown as user
// events keyed by message_id: one per message, whichever of `accepted` / frame / replay comes first.

type Ev = { type: string; [k: string]: unknown };

const sameMessage = (id: string) => (e: Ev) => e.type === "user" && !!id && e.message_id === id;

/** Applies a steer/steer_queued frame to the running turn's events. event: to record (append + emit); changed: an
 * event in `turn` was edited/removed in place (needs a snapshot). A `carried` copy (queued in the previous turn) gives
 * way to this turn's frame, at its spot. */
export function applySteer(turn: Ev[], m: Ev, time: string): { event: Ev | null; changed: boolean } {
  const id = String(m.message_id ?? "");
  const queued = m.type === "steer_queued";
  const event: Ev = {
    type: "user",
    content: String(m.content ?? ""),
    steer: true,
    ...(id && { message_id: id }),
    origin: m.origin === "web" ? "web" : "channel",
    time,
    ...(queued && { next_turn: true }),
  };
  const i = turn.findIndex(sameMessage(id));
  if (i < 0) return { event, changed: false };
  const e = turn[i]!;
  if (e.carried) {
    turn.splice(i, 1);
    return { event, changed: true };
  }
  if (!queued || e.next_turn) return { event: null, changed: false };
  e.next_turn = true;
  return { event: null, changed: true };
}

/** A user event for this message is shown already. */
export const shown = (turn: Ev[], id: string) => turn.some(sameMessage(id));

/** Steer events of the turn queued as the next turn: carried past its end until that turn starts (the history then
 * has them). */
export const carriedSteers = (turn: Ev[]): Ev[] =>
  turn.filter((e) => e.type === "user" && e.next_turn && e.message_id).map((e) => ({ ...e, carried: true }));

/** Content among the history's recent user messages (date prefix already stripped): a queued message's turn started. */
export function inRecentHistory(history: { role: string; content: string }[], content: string, recent = 20): boolean {
  return history.slice(-recent).some((m) => m.role === "user" && m.content.trim() === content.trim());
}

/** Restores events cut by a replay truncation that the replay didn't bring back (older gateway: web steers recorded at
 * `accepted` only). */
export const missingAfterReplay = (turn: Ev[], cut: Ev[]): Ev[] => cut.filter((e) => !shown(turn, String(e.message_id ?? "")));
