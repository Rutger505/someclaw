// Gateway /ws/chat frames the broker and UI both interpret: error texts, what's retryable.
import type { GatewayEvent } from "./protocol";

/** Error frame as shown: `code: message`. turn_timeout (zeroclaw-patches 0014): the turn hit its wall clock. */
export function errorText(m: GatewayEvent): string {
  const code = typeof m.code === "string" && m.code ? m.code : null;
  const message = typeof m.message === "string" && m.message ? m.message : null;
  if (code === "turn_timeout") {
    const secs = Number(m.budget_secs);
    if (Number.isFinite(secs) && secs > 0) return `turn_timeout: turn hit the ${secs} s wall clock${message ? ` (${message})` : ""}`;
  }
  if (code && message) return message.includes(code) ? message : `${code}: ${message}`;
  return message ?? code ?? JSON.stringify(m);
}

/** Rate-limited turn the broker auto-resumes. Never a turn_timeout: ZeroClaw cancelled it on purpose. */
export function rateLimited(m: GatewayEvent): boolean {
  if (m.code === "turn_timeout") return false;
  return /rate.?limit/i.test(`${m.code ?? ""} ${m.message ?? JSON.stringify(m)}`);
}

/** Sessions whose message_count changed since the last list poll while no turn ran here (cron run appended without
 * an open socket to get session_appended on, dashboard turn): open browsers need a fresh snapshot. Updates `counts`. */
export function grownIdle(counts: Map<string, number>, sessions: { session_id: string; message_count: number }[], busy: (id: string) => boolean): string[] {
  const grown: string[] = [];
  for (const s of sessions) {
    const before = counts.get(s.session_id);
    counts.set(s.session_id, s.message_count);
    if (before !== undefined && before !== s.message_count && !busy(s.session_id)) grown.push(s.session_id);
  }
  return grown;
}
