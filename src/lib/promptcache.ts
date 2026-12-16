// Prompt-cache state of a conversation: has the provider's cache of its prefix likely expired since the last model call?
import { CLAUDE_PROVIDER, type TurnModel } from "../../shared/protocol";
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
  /** Prefix the next send re-sends, in tokens. Absent for turns saved before last_input_tokens was stored. */
  tokens?: number;
  /** full: the reply's turn's last model call + the reply (Claude Code: tool calls and results stay in context).
   * first: its first model call + the reply (ZeroClaw: history keeps only user messages + final answers).
   * last: input of a turn's last model call (zeroclaw before patch 0027, channel turns); includes that turn's tool output. */
  basis?: "full" | "first" | "last";
};

/** Rough tokens of a text: ~4 chars per token. */
export const textTokens = (text: string) => Math.ceil(text.length / 4);

/**
 * Cache state after the conversation's last reply, or null without one (nothing cached yet).
 * Last model call ≈ the last reply's stored time (it ends the turn). Tokens: that reply's turn's first call
 * (Claude Code: last call) + the reply; else its last call; else the latest turn's last call.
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
    const expires = at + ttl * 1000;
    if (it.turn?.provider === CLAUDE_PROVIDER && it.turn.last !== undefined) return { expires, tokens: it.turn.last + textTokens(it.text), basis: "full" };
    if (it.turn?.first !== undefined) return { expires, tokens: it.turn.first + textTokens(it.text), basis: "first" };
    const latest = [...turns].sort((a, b) => b.at - a.at).find((t) => t.last !== undefined)?.last;
    const tokens = it.turn?.last ?? latest;
    return { expires, ...(tokens !== undefined && { tokens, basis: "last" as const }) };
  }
  return null;
}
