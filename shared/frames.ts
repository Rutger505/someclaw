// Gateway /ws/chat frames the broker and UI both interpret: error texts, what's retryable.
import type { GatewayEvent, TurnModel } from "./protocol";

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

/** Model + tokens of a done frame (cache writes: zeroclaw-patches 0018, first call's input: 0027; undefined before). Served ref/model differ from the configured one on a fallback. */
export function doneUsage(done: GatewayEvent): Omit<TurnModel, "at" | "ms"> {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const usage = Array.isArray(done.usage_by_provider) ? (done.usage_by_provider as Record<string, unknown>[]) : [];
  const total = (key: string) => usage.reduce<number | undefined>((sum, u) => (num(u[key]) === undefined ? sum : (sum ?? 0) + num(u[key])!), undefined);
  return {
    provider: String(done.last_serving_provider_ref ?? done.provider_ref ?? done.provider ?? ""),
    model: String(done.last_serving_model ?? done.model ?? ""),
    input: num(done.input_tokens),
    cached: total("cached_input_tokens"),
    written: total("cache_creation_input_tokens"),
    last: num(done.last_input_tokens),
    first: num(done.first_input_tokens),
    output: num(done.output_tokens),
    subInput: num(done.subagent_input_tokens),
    subOutput: num(done.subagent_output_tokens),
  };
}

/** Prompt of a running turn from a `/api/sessions/running` entry (zeroclaw-patches 0026): `prompt` + `prompt_at`.
 * Null when the gateway doesn't know it (older ZeroClaw, journal off). Time: prompt_at, else null. */
export function runningPrompt(r: { prompt?: unknown; prompt_at?: unknown }): { text: string; time: string | null } | null {
  if (typeof r.prompt !== "string" || !r.prompt) return null;
  const at = typeof r.prompt_at === "string" && !Number.isNaN(Date.parse(r.prompt_at)) ? new Date(r.prompt_at).toISOString() : null;
  return { text: r.prompt, time: at };
}
