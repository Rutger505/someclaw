import type { Conversation, Engine } from "../../shared/protocol";

export const ENGINES: Engine[] = ["zeroclaw", "claude"];

export const engineLabel = (e: Engine) => (e === "claude" ? "Claude Code" : "ZeroClaw");

/**
 * Engine a conversation runs on and whether it can still be switched (server: only while it has no messages and no
 * turn runs; channel threads always zeroclaw). snap: the open conversation's snapshot, null until it arrived (cached
 * snapshots from older versions have no engine = zeroclaw).
 */
export function engineState(
  channel: string | null,
  snap: { history: unknown[]; turn: unknown[]; engine?: Engine } | null,
  conv: Pick<Conversation, "engine" | "status" | "outbox" | "scheduled"> | undefined,
): { engine: Engine; editable: boolean } {
  if (channel) return { engine: "zeroclaw", editable: false };
  const engine = snap?.engine ?? conv?.engine ?? "zeroclaw";
  const used = !snap || snap.history.length > 0 || snap.turn.length > 0 || conv?.status === "running" || !!conv?.outbox?.items.length || !!conv?.scheduled?.length;
  return { engine, editable: !used };
}
