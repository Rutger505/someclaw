// Pure helpers for channel conversations (WhatsApp) written to over /ws/chat (zeroclaw-patches 0016): the socket opens
// the channel session by its key, sends inject into the channel's queue and every turn of the session streams to it.

/** Refusals of a sent message (`error` frame instead of `accepted`): the socket stays open. */
export const SEND_REFUSALS = new Set(["EMPTY_CONTENT", "CHANNELS_NOT_RUNNING", "CHANNEL_BUSY", "CHANNEL_SESSION_UNROUTABLE"]);
/** Refusals of the socket itself (CHANNEL_SESSION_UNROUTABLE also at open): the gateway closes it with 1008. */
export const OPEN_REFUSALS = new Set(["CHANNEL_SESSION_FORBIDDEN", "CHANNEL_SESSION_UNKNOWN", "CHANNEL_SESSION_UNROUTABLE"]);

/** Readable refusal: code stays in the text (real errors in the UI). */
export const refusalText = (m: { [k: string]: unknown }) =>
  `${String(m.code ?? "error")}${m.message ? `: ${String(m.message)}` : ""}`;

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
