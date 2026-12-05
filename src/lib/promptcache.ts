// Prompt-cache state of a conversation: has the provider's cache of its prefix likely expired since the last model call?
import type { TurnModel } from "../../shared/protocol";
import type { Item } from "./items";

/** Anthropic's default cache lifetime: used when the provider has no cache_ttl set (or config couldn't be read). */
export const DEFAULT_TTL_SECS = 300;

/** A cache_ttl config value ("5m", "1h", "90s") in seconds; null when unset ("<unset>") or unparseable. */
export function ttlSecs(v: unknown): number | null {
  const m = typeof v === "string" ? /^(\d+)\s*([smh])$/.exec(v.trim()) : null;
  return m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as "s" | "m" | "h"] : null;
}

/** Gateway timestamps carry nanoseconds; Firefox can't parse those. NaN when unparseable. */
export const parseSent = (iso: string) => Date.parse(iso.replace(/(\.\d{3})\d+/, "$1"));

export type CacheState = {
  /** ms epoch the cache expires (last model call + TTL). */
  expires: number;
  /** Input tokens of the last model call: the prefix the next send re-sends. Absent for turns saved before it was stored. */
  tokens?: number;
};

/**
 * Cache state after the conversation's last reply, or null without one (nothing cached yet).
 * Last model call ≈ the last reply's stored time (it ends the turn); tokens from that reply's turn, else the latest turn with them.
 */
export function cacheState(items: Item[], turns: TurnModel[], ttl: number): CacheState | null {
  // a turn is running: its model calls keep the cache warm
  if (items.some((it) => (it.kind === "agent" || it.kind === "tools") && it.live)) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    // sent after the last reply and picked up: its turn's first model call refreshed the cache
    if (it.kind === "user" && it.sent && !it.unprocessed && !it.steer) {
      const at = parseSent(it.sent);
      if (!isNaN(at) && at + ttl * 1000 > Date.now()) return null;
    }
    if (it.kind !== "agent" || !it.sent) continue;
    const at = parseSent(it.sent);
    if (isNaN(at)) return null;
    const own = it.turn?.last;
    const latest = [...turns].sort((a, b) => b.at - a.at).find((t) => t.last !== undefined)?.last;
    const tokens = own ?? latest;
    return { expires: at + ttl * 1000, ...(tokens !== undefined && { tokens }) };
  }
  return null;
}
