import type { Outbox } from "../../shared/protocol";

/**
 * Why ZeroClaw's untimed outbox items (send_at null) wait, so the list labels them by it: "next" only means something
 * after a running turn. A message typed while the conversation's provider is rate limited (429 hold, broker
 * holdMessage) is such an item too, also the first one of a new conversation with no turn at all.
 */
export type OutboxWait =
  /** ZeroClaw paused the outbox after a failed/stopped turn: Resume sends on. */
  | { kind: "paused" }
  /** After the running turn, one turn each. */
  | { kind: "turn" }
  /** Idle, provider limited: held until the limit resets (label: "anthropic.opus rate", "5h", ...). */
  | { kind: "limit"; label: string; at: string }
  /** Idle, nothing limits it: ZeroClaw sends them right away. */
  | { kind: "free" };

/** full: the conversation's current hold (Chat's holdFor result), null when its provider isn't limited. */
export function outboxWait(outbox: Outbox, running: boolean, full: { label: string; at: string } | null): OutboxWait {
  if (outbox.held) return { kind: "paused" };
  if (running) return { kind: "turn" };
  if (full) return { kind: "limit", label: full.label, at: full.at };
  return { kind: "free" };
}

/** Label of the i-th item (0-based); the reset time of a limit is added by the caller (local time, live countdown). */
export function outboxItemLabel(i: number, source: string, wait: OutboxWait): string {
  const late = source === "steer" ? " · late steer" : "";
  if (wait.kind === "limit") return `${i === 0 ? "held" : `held #${i + 1}`} · ${wait.label} limit full · own turn${late}`;
  return `${i === 0 ? "next" : `#${i + 1}`} · own turn${late}`;
}
