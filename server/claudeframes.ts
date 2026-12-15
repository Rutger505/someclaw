// Claude Agent SDK messages -> ZeroClaw-shaped /ws/chat frames (shared/protocol.ts GatewayEvent), so the broker's
// onFrame/record/finish path, the tool logs and the UI work unchanged for claude-engine threads. Pure: one Translator
// per conversation, fed every SDK message of its query in order.
import type { GatewayEvent } from "../shared/protocol";

/** Loose SDK message: only the fields read here, so tests can build them by hand. */
export type SdkMsg = { type: string; [k: string]: unknown };
type Block = { type: string; [k: string]: unknown };

/** tool_result output kept per call, in chars (subagent outputs are clipped further by shared/subagent.ts). */
export const MAX_OUTPUT = 20_000;
/** Tools whose calls run a subagent: their inner steps arrive with parent_tool_use_id = the call's id. */
const AGENT_TOOLS = new Set(["Agent", "Task"]);

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const blocks = (content: unknown): Block[] => (Array.isArray(content) ? content.filter((b): b is Block => !!b && typeof b === "object" && typeof (b as Block).type === "string") : []);

/** tool_result content as one string: text blocks joined, images as [image], other blocks as [<type>]; clipped. */
export function flatten(content: unknown, max = MAX_OUTPUT): string {
  const s =
    typeof content === "string"
      ? content
      : blocks(content)
          .map((b) => (b.type === "text" ? String(b.text ?? "") : b.type === "image" ? "[image]" : `[${b.type}]`))
          .join("\n");
  return s.length > max ? `${s.slice(0, max)}\n[someclaw: ${s.length - max} more chars not kept]` : s;
}

/** Input tokens of one model call: uncached + cache reads + cache writes (TurnModel's `input` includes cached + written). */
const callInput = (u: Record<string, unknown>) => num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);

export class Translator {
  /** tool_use id -> name, for tool_result frames (they carry only the id). */
  private names = new Map<string, string>();
  /** Text streamed since the last tool call: a tool call after it drops it (chunk_reset), like ZeroClaw's narration. */
  private streamed = "";
  /** Message ids whose text arrived as stream deltas: their full text blocks are not shown again. */
  private streamedIds = new Set<string>();
  private streamingId: string | null = null;
  /** Per turn: model, first/last main call input, subagent tokens (unique message ids). */
  private model: string | null = null;
  private firstInput: number | undefined;
  private lastInput: number | undefined;
  private calls = new Set<string>();
  private subIn = 0;
  private subOut = 0;
  /** The running turn was stopped by us (interrupt): its error result is an `aborted`, not an error. */
  interrupted = false;

  /** Text of the reply so far (since the last tool call): the stored reply when a turn ends without result text. */
  get pendingText() {
    return this.streamed;
  }

  /** SDK messages that belong to a turn (system/init and the rest don't). */
  static activity(m: SdkMsg) {
    return m.type === "stream_event" || m.type === "assistant" || m.type === "user" || m.type === "result";
  }

  translate(m: SdkMsg, now = new Date()): GatewayEvent[] {
    const parent = typeof m.parent_tool_use_id === "string" && m.parent_tool_use_id ? m.parent_tool_use_id : null;
    switch (m.type) {
      case "stream_event":
        return parent ? [] : this.stream(m.event as Record<string, unknown> | undefined);
      case "assistant":
        return this.assistant(m.message as Record<string, unknown> | undefined, parent);
      case "user":
        return this.user(m.message as Record<string, unknown> | undefined, parent);
      case "result":
        return this.result(m, now);
      default:
        return [];
    }
  }

  private stream(e: Record<string, unknown> | undefined): GatewayEvent[] {
    if (!e) return [];
    if (e.type === "message_start") {
      const id = (e.message as { id?: unknown } | undefined)?.id;
      this.streamingId = typeof id === "string" ? id : null;
      return [];
    }
    const d = e.delta as { type?: unknown; text?: unknown } | undefined;
    if (e.type !== "content_block_delta" || d?.type !== "text_delta" || typeof d.text !== "string" || !d.text) return [];
    if (this.streamingId) this.streamedIds.add(this.streamingId);
    this.streamed += d.text;
    return [{ type: "chunk", content: d.text }];
  }

  private usage(msg: Record<string, unknown>, parent: string | null) {
    const id = typeof msg.id === "string" ? msg.id : null;
    const u = msg.usage as Record<string, unknown> | undefined;
    if (!id || !u || this.calls.has(id)) return;
    this.calls.add(id);
    if (parent) {
      this.subIn += callInput(u);
      this.subOut += num(u.output_tokens);
      return;
    }
    if (typeof msg.model === "string" && msg.model) this.model = msg.model;
    this.firstInput ??= callInput(u);
    this.lastInput = callInput(u);
  }

  private assistant(msg: Record<string, unknown> | undefined, parent: string | null): GatewayEvent[] {
    if (!msg) return [];
    this.usage(msg, parent);
    const out: GatewayEvent[] = [];
    for (const b of blocks(msg.content)) {
      if (b.type === "text" && !parent) {
        // not streamed (partial messages off, or a synthetic message): shown from the full block
        if (typeof msg.id === "string" && this.streamedIds.has(msg.id)) continue;
        const text = String(b.text ?? "");
        if (!text) continue;
        this.streamed += text;
        out.push({ type: "chunk", content: text });
      }
      if (b.type !== "tool_use") continue; // thinking: not shown
      const id = String(b.id ?? "");
      const name = String(b.name ?? "?");
      const args = b.input ?? {};
      this.names.set(id, name);
      const call: GatewayEvent = { type: "tool_call", id, name, args };
      if (parent) {
        out.push({ type: "subagent_event", parent_call_id: parent, event: call });
        continue;
      }
      if (this.streamed) out.push({ type: "chunk_reset" });
      this.streamed = "";
      out.push(call);
      const todos = (args as { todos?: unknown }).todos;
      if (name === "TodoWrite" && Array.isArray(todos)) out.push({ type: "plan", entries: todos });
    }
    return out;
  }

  private user(msg: Record<string, unknown> | undefined, parent: string | null): GatewayEvent[] {
    const out: GatewayEvent[] = [];
    for (const b of blocks(msg?.content)) {
      if (b.type !== "tool_result") continue;
      const id = String(b.tool_use_id ?? "");
      const name = this.names.get(id) ?? "?";
      const output = flatten(b.content);
      const result: GatewayEvent = { type: "tool_result", id, name, output, ...(b.is_error === true && { is_error: true }) };
      if (parent) {
        out.push({ type: "subagent_event", parent_call_id: parent, event: result });
        continue;
      }
      out.push(result);
      if (AGENT_TOOLS.has(name)) {
        const failed = b.is_error === true;
        out.push({ type: "subagent_event", parent_call_id: id, event: { type: "subagent_end", success: !failed, ...(failed && { error: output.slice(0, 500) }) } });
      }
    }
    return out;
  }

  private result(m: SdkMsg, now: Date): GatewayEvent[] {
    const interrupted = this.interrupted;
    const turn = { model: this.model, first: this.firstInput, last: this.lastInput, subIn: this.subIn, subOut: this.subOut };
    this.reset();
    if (m.subtype === "success" && m.is_error !== true) {
      const u = (m.usage ?? {}) as Record<string, unknown>;
      const model = turn.model ?? Object.keys((m.modelUsage ?? {}) as object)[0] ?? "";
      return [
        {
          type: "done",
          full_response: typeof m.result === "string" ? m.result : "",
          time: now.toISOString(),
          provider: "claude-code",
          model,
          input_tokens: callInput(u),
          output_tokens: num(u.output_tokens),
          usage_by_provider: [{ cached_input_tokens: num(u.cache_read_input_tokens), cache_creation_input_tokens: num(u.cache_creation_input_tokens) }],
          ...(turn.first !== undefined && { first_input_tokens: turn.first }),
          ...(turn.last !== undefined && { last_input_tokens: turn.last }),
          ...(turn.subIn || turn.subOut ? { subagent_input_tokens: turn.subIn, subagent_output_tokens: turn.subOut } : {}),
          duration_ms: num(m.duration_ms),
          num_turns: num(m.num_turns),
        },
      ];
    }
    if (interrupted) return [{ type: "aborted" }];
    const errors = Array.isArray(m.errors) ? m.errors.map(String).filter(Boolean) : [];
    const message = errors.join("; ") || (typeof m.result === "string" && m.result) || String(m.subtype ?? "error");
    return [{ type: "error", code: String(m.subtype ?? "error"), message }];
  }

  /** Per-turn state: cleared at each result (the query runs on with the next turn). */
  reset() {
    this.names.clear();
    this.streamed = "";
    this.streamedIds.clear();
    this.streamingId = null;
    this.model = null;
    this.firstInput = this.lastInput = undefined;
    this.calls.clear();
    this.subIn = this.subOut = 0;
    this.interrupted = false;
  }
}
