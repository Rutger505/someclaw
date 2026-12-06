import type { GatewayEvent, Parked, ProviderLimit, Resume, UsageWindow } from "./protocol";
import { joinMessages } from "./attachments";

// Per-provider rate limits (zeroclaw-patches 0020). ZeroClaw parks a turn that hits a 429 and resumes it itself; limits
// are per provider ref "<family>.<alias>". Anthropic plan windows (Claude Code's usage endpoint) only hold
// conversations on an `anthropic` provider.

/** "anthropic.opus" -> "anthropic". */
export const family = (ref: string) => ref.split(".")[0] ?? ref;

/** What holds a new message in a conversation on `provider`, or null: send now.
 * - usage: an Anthropic plan window at 100% (only for family anthropic; also for an unknown provider, null)
 * - 429: ZeroClaw's last 429 of exactly this provider, its resume_at still ahead
 * The later of both when both apply. */
export type Hold = { at: string; source: "usage" | "429"; provider: string | null; window?: string; label?: string };

export function holdFor(provider: string | null, windows: UsageWindow[], limits: ProviderLimit[], now = Date.now()): Hold | null {
  let hold: Hold | null = null;
  const later = (h: Hold) => {
    if (Date.parse(h.at) > now && (!hold || h.at > hold.at)) hold = h;
  };
  if (provider === null || family(provider) === "anthropic")
    for (const w of windows) if (w.percent >= 100 && w.resets_at) later({ at: w.resets_at, source: "usage", provider, window: w.key, label: w.label });
  if (provider !== null)
    for (const l of limits) if (l.provider === provider) later({ at: l.resume_at, source: "429", provider, ...(l.window && { window: l.window }) });
  return hold;
}

/** Usage windows (scheduled sends, extra usage) only mean something for Anthropic conversations; unknown counts as one. */
export const anthropic = (provider: string | null) => provider === null || family(provider) === "anthropic";

/** `rate_limit_wait` frame, or the `rate_limit_wait` object of a parked `attached` (turn_id then on the frame). */
export function parseParked(m: GatewayEvent | null | undefined, turnId?: unknown): Parked | null {
  if (!m || typeof m !== "object") return null;
  const turn_id = typeof m.turn_id === "string" && m.turn_id ? m.turn_id : typeof turnId === "string" ? turnId : "";
  const resume_at = typeof m.resume_at === "string" && Number.isFinite(Date.parse(m.resume_at)) ? m.resume_at : null;
  if (!turn_id || !resume_at) return null;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const window = str(m.window);
  const reset_at = str(m.reset_at);
  return {
    turn_id,
    provider: str(m.provider) ?? "?",
    resume_at,
    park: Number(m.park) || 1,
    max_parks: Number(m.max_parks) || 3,
    ...(window && { window }),
    ...(reset_at && { reset_at }),
    ...(typeof m.retry_after_secs === "number" && { retry_after_secs: m.retry_after_secs }),
  };
}

/** `providers` of GET /api/rate-limits; malformed entries dropped. */
export function parseLimits(body: unknown): ProviderLimit[] {
  const list = (body as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(list)) return [];
  return list.flatMap((p) =>
    p && typeof p.provider === "string" && typeof p.resume_at === "string" && Number.isFinite(Date.parse(p.resume_at))
      ? [{ provider: p.provider, resume_at: p.resume_at, ...(typeof p.window === "string" && p.window && { window: p.window }) }]
      : [],
  );
}

/** Older someclaw resumed rate-limited turns itself (state.resume without queuedOnly); ZeroClaw does that now. Those
 * entries go (with their queued messages back into the outbox), queued/scheduled waits stay. Mutates `resume`. */
export function dropTurnResumes(resume: Record<string, Resume>): { id: string; queued: string[] }[] {
  const dropped: { id: string; queued: string[] }[] = [];
  for (const [id, r] of Object.entries(resume)) {
    if (r?.queuedOnly) continue;
    dropped.push({ id, queued: [...(r?.queued ?? [])] });
    delete resume[id];
  }
  return dropped;
}

/** Enter at a rate-limit hold steers: `text` goes into the last message held for the reset (one turn with it). Index
 * joined into, or null when nothing is held (then it's queued as its own message). Mutates `resume`. */
export function joinHeld(resume: Resume | undefined, text: string): number | null {
  const q = resume?.queued;
  if (!q?.length) return null;
  const i = q.length - 1;
  q[i] = joinMessages(q[i]!, text);
  return i;
}
