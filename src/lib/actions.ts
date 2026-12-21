// Delivered client messages across socket losses: which to settle, keep, resend or give up on.
import type { ClientMsg, Delivered } from "../../shared/protocol";

/** No answer this long after the socket dropped: given up (acked = the broker has it, resolved; else rejected). */
export const GIVE_UP_MS = 30_000;
/** A patch stays this long after done when no push reflected it yet (the list push is debounced). */
export const GRACE_MS = 3_000;

/** retry: resent with the same nonce after a reconnect (drafts: no, they're resent from their own dirty state).
 * lostAt: when its socket dropped without an answer (null: in flight on the current one). */
export type Action = { acked: boolean; retry: boolean; lostAt: number | null };

export type Settle = { resolve: string[]; reject: string[] };

/** Socket lost: non-retried ones settle like before (acked resolves, unacked rejects), the rest wait for a resend. */
export function onLost(actions: ReadonlyMap<string, Action>, now: number): Settle & { kept: string[] } {
  const out = { resolve: [] as string[], reject: [] as string[], kept: [] as string[] };
  for (const [nonce, a] of actions) {
    if (a.retry) {
      a.lostAt ??= now;
      out.kept.push(nonce);
    } else (a.acked ? out.resolve : out.reject).push(nonce);
  }
  return out;
}

/** Lost longer than GIVE_UP_MS without an answer. */
export function expired(actions: ReadonlyMap<string, Action>, now: number): Settle {
  const out: Settle = { resolve: [], reject: [] };
  for (const [nonce, a] of actions) if (a.lostAt !== null && now - a.lostAt >= GIVE_UP_MS) (a.acked ? out.resolve : out.reject).push(nonce);
  return out;
}

/** Ms until the oldest lost one expires (null: none lost). */
export function nextExpiry(actions: ReadonlyMap<string, Action>, now: number): number | null {
  let at: number | null = null;
  for (const a of actions.values()) if (a.lostAt !== null) at = Math.min(at ?? Infinity, a.lostAt + GIVE_UP_MS);
  return at === null ? null : Math.max(0, at - now);
}

/** Same nonce again; acked before: replay, so a broker that forgot it (restart) doesn't run it twice. */
export const resendMsg = <M extends ClientMsg & Delivered>(m: M, nonce: string, acked: boolean): M => ({ ...m, nonce, ...(acked && { replay: true as const }) });
