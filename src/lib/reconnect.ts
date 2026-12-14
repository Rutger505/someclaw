// Broker socket timing (src/lib/broker.ts): how long a connect may take, when to retry, how fast a dead socket is
// noticed. Tuned for phones on trains: tunnels drop the link for seconds at a time, and every second spent waiting
// on a dead socket or a long backoff is a second the page shows stale state.

/** Connect timeout per consecutive failed attempt: 2 s, 4 s, then 8 s for good. Reset once a socket opens. */
export const CONNECT_TIMEOUTS_MS = [2000, 4000, 8000] as const;
/** Ping interval while the tab is visible (none while hidden). */
export const PING_MS = 5000;
/** No frame at all this long after a ping = dead socket: ~PING_MS + PING_ACK_MS (9 s) worst case to notice. */
export const PING_ACK_MS = 4000;
/** Composer messages (deliver): no ack in this long = dead socket. Never below PING_ACK_MS. */
export const ACK_MS = 8000;
/** Retries after the immediate first one that wait only FAST_RETRY_MS (someclaw restarts in ~70 ms on deploy). */
export const FAST_RETRIES = 3;
export const FAST_RETRY_MS = 250;
/** Backoff after the fast retries: doubles from BACKOFF_BASE_MS up to BACKOFF_MAX_MS, jittered over its upper half. */
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 4000;

/** Connect timeout for an attempt after `failures` consecutive failed ones. */
export function connectTimeout(failures: number): number {
  return CONNECT_TIMEOUTS_MS[Math.min(Math.max(failures, 0), CONNECT_TIMEOUTS_MS.length - 1)]!;
}

/** Wait before reconnect attempt `attempt` (1 = first after the loss): immediate, FAST_RETRIES × FAST_RETRY_MS, then
 * jittered exponential backoff capped at BACKOFF_MAX_MS. rand: Math.random (injectable for tests). */
export function retryDelay(attempt: number, rand: () => number = Math.random): number {
  if (attempt <= 1) return 0;
  if (attempt <= 1 + FAST_RETRIES) return FAST_RETRY_MS;
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 2 - FAST_RETRIES));
  return Math.round(base / 2 + (rand() * base) / 2);
}

/** Close code → why, for the reconnect log. */
export function closeReason(code: number, reason: string): string {
  const known: Record<number, string> = { 1000: "normal", 1001: "going away", 1006: "abnormal (no close frame)", 1011: "server error", 1012: "service restart" };
  return `close ${code}${known[code] ? ` ${known[code]}` : ""}${reason ? `: ${reason}` : ""}`;
}
