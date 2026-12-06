import type { GatewayEvent } from "./protocol";

// Pure helpers for following turns ZeroClaw resumes after a daemon restart and steers it queues (zeroclaw-patches 0013).

/** What an `attached` frame means for the turn the broker follows.
 * - ended: no turn running (finished in between, or not resumable)
 * - parked: turn parked on a provider 429 (zeroclaw-patches 0020): the socket stays attached, `attached` with running
 *   follows once ZeroClaw resumes it
 * - pending: killed turn waiting to resume; its frames (no replay count) follow once it starts
 * - resumed: resumed turn, first sight of this attempt: keep the killed run's steps, replay = the resumed run's
 * - again: resumed turn of an attempt already followed: drop what came after its mark, the replay has it all
 * - fresh: turn that never died: the replay has every step */
export type AttachKind = "ended" | "parked" | "pending" | "resumed" | "again" | "fresh";

export function attachKind(head: GatewayEvent, markedAttempt: number | undefined): AttachKind {
  if (!head.running) return head.pending && head.rate_limit_wait ? "parked" : "ended";
  if (head.pending) return "pending";
  if (!head.resumed) return "fresh";
  return markedAttempt === Number(head.attempt) ? "again" : "resumed";
}

/** tool_calls without a tool_result: cut off by a daemon restart. ZeroClaw never reruns them (the model gets an
 * "interrupted" result); the broker closes them the same way so they don't show as running forever. */
export function interruptedCalls(events: GatewayEvent[]): GatewayEvent[] {
  const done = new Set(events.filter((e) => e.type === "tool_result").map((e) => String(e.id ?? "")));
  return events
    .filter((e) => e.type === "tool_call" && !done.has(String(e.id ?? "")))
    .map((e) => ({ type: "tool_result", id: e.id, name: e.name, output: "interrupted by daemon restart: not re-run" }));
}

/** Steers that run as next turns: each `steer_queued` frame answers one steer, and once a turn's steering closes every
 * later steer queues too, so the queued ones are always the last `count` sent. */
export const queuedSteers = (steers: string[], count: number) => (count > 0 ? steers.slice(-count) : []);
