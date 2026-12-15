import { expect, test } from "bun:test";
import { flatten, MAX_OUTPUT, Translator } from "./claudeframes";
import { doneUsage } from "../shared/frames";

const now = new Date("2026-01-01T00:00:00.000Z");
const delta = (text: string, parent: string | null = null) => ({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
const start = (id: string) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id } } });
const usage = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 5 };
const assistant = (id: string, content: unknown[], parent: string | null = null, model = "claude-opus-4-7") => ({ type: "assistant", parent_tool_use_id: parent, message: { id, model, content, usage } });
const toolResult = (id: string, content: unknown, parent: string | null = null, is_error = false) => ({ type: "user", parent_tool_use_id: parent, message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });

test("streamed text, tool call drops narration, result becomes done with usage", () => {
  const t = new Translator();
  const f = (m: object) => t.translate(m as never, now);
  expect(f(start("m1"))).toEqual([]);
  expect(f(delta("Let me look"))).toEqual([{ type: "chunk", content: "Let me look" }]);
  expect(f(assistant("m1", [{ type: "text", text: "Let me look" }]))).toEqual([]); // already streamed
  expect(f(assistant("m1", [{ type: "thinking", thinking: "hmm" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }]))).toEqual([
    { type: "chunk_reset" },
    { type: "tool_call", id: "t1", name: "Bash", args: { command: "ls" } },
  ]);
  expect(f(toolResult("t1", [{ type: "text", text: "a" }, { type: "image", source: {} }, { type: "text", text: "b" }]))).toEqual([{ type: "tool_result", id: "t1", name: "Bash", output: "a\n[image]\nb" }]);
  expect(f(start("m2"))).toEqual([]);
  // second call without narration: no chunk_reset
  expect(f(assistant("m2", [{ type: "tool_use", id: "t2", name: "Read", input: {} }]))).toEqual([{ type: "tool_call", id: "t2", name: "Read", args: {} }]);
  expect(f(start("m3"))).toEqual([]);
  f(delta("Done"));
  expect(t.pendingText).toBe("Done");
  const [done] = f({ type: "result", subtype: "success", is_error: false, result: "Done", usage: { input_tokens: 30, cache_read_input_tokens: 3000, cache_creation_input_tokens: 600, output_tokens: 15 }, modelUsage: { "claude-haiku-4-5": {} }, duration_ms: 1234, num_turns: 3 });
  expect(done).toMatchObject({ type: "done", full_response: "Done", time: now.toISOString(), provider: "claude-code", model: "claude-opus-4-7", input_tokens: 3630, output_tokens: 15, first_input_tokens: 1210, last_input_tokens: 1210 });
  expect(doneUsage(done!)).toMatchObject({ provider: "claude-code", model: "claude-opus-4-7", input: 3630, cached: 3000, written: 600, output: 15, first: 1210, last: 1210 });
  expect(t.pendingText).toBe("");
});

test("text not streamed shows from the full block", () => {
  const t = new Translator();
  expect(t.translate(assistant("x", [{ type: "text", text: "hi" }]) as never)).toEqual([{ type: "chunk", content: "hi" }]);
  expect(t.pendingText).toBe("hi");
});

test("TodoWrite also becomes a plan", () => {
  const t = new Translator();
  const todos = [{ content: "a", activeForm: "doing a", status: "in_progress" }];
  expect(t.translate(assistant("m", [{ type: "tool_use", id: "t", name: "TodoWrite", input: { todos } }]) as never)).toEqual([
    { type: "tool_call", id: "t", name: "TodoWrite", args: { todos } },
    { type: "plan", entries: todos },
  ]);
});

test("subagent steps nest under the Agent call, ending with subagent_end", () => {
  const t = new Translator();
  t.translate(assistant("m", [{ type: "tool_use", id: "a1", name: "Agent", input: { prompt: "x" } }]) as never);
  expect(t.translate(delta("sub text", "a1") as never)).toEqual([]);
  expect(t.translate(assistant("s1", [{ type: "tool_use", id: "s", name: "Grep", input: { pattern: "p" } }], "a1") as never)).toEqual([
    { type: "subagent_event", parent_call_id: "a1", event: { type: "tool_call", id: "s", name: "Grep", args: { pattern: "p" } } },
  ]);
  expect(t.translate(toolResult("s", "found", "a1") as never)).toEqual([{ type: "subagent_event", parent_call_id: "a1", event: { type: "tool_result", id: "s", name: "Grep", output: "found" } }]);
  expect(t.translate(toolResult("a1", "report", null, true) as never)).toEqual([
    { type: "tool_result", id: "a1", name: "Agent", output: "report", is_error: true },
    { type: "subagent_event", parent_call_id: "a1", event: { type: "subagent_end", success: false, error: "report" } },
  ]);
  const [done] = t.translate({ type: "result", subtype: "success", result: "ok", usage: {} } as never);
  expect(done).toMatchObject({ subagent_input_tokens: 1210, subagent_output_tokens: 5 });
});

test("error results: our interrupt is aborted, anything else an error", () => {
  const t = new Translator();
  const err = { type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom", "bang"] };
  expect(t.translate(err as never)).toEqual([{ type: "error", code: "error_during_execution", message: "boom; bang" }]);
  t.interrupted = true;
  expect(t.translate(err as never)).toEqual([{ type: "aborted" }]);
  expect(t.interrupted).toBe(false);
  expect(t.translate({ type: "result", subtype: "success", is_error: true, result: "API Error: 529" } as never)).toEqual([{ type: "error", code: "success", message: "API Error: 529" }]);
});

test("flatten clips long outputs", () => {
  const out = flatten("x".repeat(MAX_OUTPUT + 5));
  expect(out.length).toBeLessThan(MAX_OUTPUT + 60);
  expect(out.endsWith("[someclaw: 5 more chars not kept]")).toBe(true);
  expect(flatten([{ type: "document" }])).toBe("[document]");
});

test("activity: turn messages only", () => {
  expect(Translator.activity({ type: "system" })).toBe(false);
  expect(Translator.activity({ type: "assistant" })).toBe(true);
});
