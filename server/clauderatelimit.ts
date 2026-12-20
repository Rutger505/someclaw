/** Rate-limit resets are Unix seconds in current SDK messages; accept milliseconds too for forward compatibility. */
export function resetAtMs(info: unknown): number | undefined {
  if (!info || typeof info !== "object") return;
  const value = info as { status?: unknown; resetsAt?: unknown; overageStatus?: unknown; overageResetsAt?: unknown };
  const main = value.status === "rejected" ? value.resetsAt : undefined;
  const overage = value.overageStatus === "rejected" ? value.overageResetsAt : undefined;
  const timestamp = typeof main === "number" && Number.isFinite(main) && main > 0 ? main : overage;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return;
  return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
}

/** Only park an errored result when the SDK or API identifies an actual rate-limit failure. */
export function isRateLimitFailure(message: { [key: string]: unknown }): boolean {
  if (message.type !== "result" || message.is_error !== true) return false;
  if (message.error === "rate_limit") return true;
  const text = [...(Array.isArray(message.errors) ? message.errors.map(String) : []), typeof message.result === "string" ? message.result : ""].join(" ");
  return /rate[ _-]?limit|429|quota exceeded|usage limit|(?:reached|hit|exceeded|over|at) (?:your |the )?(?:usage |\d+[- ](?:hour|day) )?limit/i.test(text);
}

/** setTimeout caps delays at 2^31-1; callers re-arm when a farther reset is still in the future. */
export const MAX_RESET_TIMER_MS = 2_147_000_000;

export type ClaudeRecovery = { text: string; autonomous?: boolean; startedAt: number; time: string; base?: number };

/** A turn started by Claude Code itself can be recovered without fabricating a user prompt. */
export function rateLimitRecovery(inflight: ClaudeRecovery | undefined): ClaudeRecovery | undefined {
  return inflight && (inflight.text.length > 0 || inflight.autonomous) ? inflight : undefined;
}

/** Pre-fix parked autonomous turns have a persisted reset time but no inflight entry. */
export function restoreAutonomousRecovery(resetAt: unknown, lastActivity: string, now = Date.now()): ClaudeRecovery | undefined {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) return;
  const startedAt = Date.parse(lastActivity);
  return { text: "", autonomous: true, startedAt: Number.isFinite(startedAt) ? startedAt : now, time: lastActivity };
}

export function resetDelay(resetAt: number, now = Date.now()): number {
  return Math.min(Math.max(0, resetAt - now), MAX_RESET_TIMER_MS);
}
