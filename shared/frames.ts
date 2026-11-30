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
