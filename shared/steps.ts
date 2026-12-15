import type { GatewayEvent } from "./protocol";

/** Adds a streamed text delta to the turn's steps, joined with the text right before it. */
export function addText(steps: GatewayEvent[], chunk: GatewayEvent) {
  const last = steps.at(-1);
  if (last?.type === "chunk") last.content = String(last.content ?? "") + String(chunk.content ?? "");
  else steps.push({ ...chunk });
}

/** A finished turn's steps for its tool log. Text after the last tool call is the reply: left out when the history has
 * it, kept when it doesn't (failed turn). `reply`: the stored reply, null without one. */
export function loggedSteps(steps: GatewayEvent[], reply: string | null, failed: boolean): GatewayEvent[] {
  if (reply === null) return steps;
  const from = steps.findLastIndex((e) => e.type === "tool_call") + 1;
  const isReplyText = (e: GatewayEvent, i: number) => i >= from && e.type === "chunk";
  const text = steps.filter(isReplyText).map((e) => String(e.content ?? "")).join("").trim();
  const stored = reply.trim();
  if (failed && !stored.includes(text)) return steps;
  const kept = steps.filter((e, i) => !isReplyText(e, i));
  // several messages without a tool call in between: only the last one is stored as the reply
  const before = stored && text.endsWith(stored) ? text.slice(0, -stored.length).trim() : "";
  return before ? [...kept, { type: "chunk", content: before }] : kept;
}
