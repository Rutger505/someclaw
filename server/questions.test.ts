import { expect, test } from "bun:test";
import type { GatewayEvent, PendingQuestion } from "../shared/protocol";
import { DEFAULT_ASK_TIMEOUT_SECS, EXPIRE_GRACE_MS, openAsk, Questions, questionEvent } from "./questions";

const T0 = Date.parse("2026-12-12T15:00:00Z");
const ask = (id: string, extra: Record<string, unknown> = {}): GatewayEvent => ({ type: "ask_user", request_id: id, question: "Which one?", choices: ["a", "b"], ...extra });

test("stamp: deadline from the frame's timeout_secs", () => {
  const e = new Questions().stamp(ask("r1", { timeout_secs: 60 }), T0);
  expect(e.timeout_secs).toBe(60);
  expect(e.timeout).toBe("gateway");
  expect(e.asked_at).toBe(new Date(T0).toISOString());
  expect(e.deadline).toBe(new Date(T0 + 60_000).toISOString());
});

test("stamp: no timeout_secs assumes ask_user's default", () => {
  const e = new Questions().stamp(ask("r1"), T0);
  expect(e.timeout_secs).toBe(DEFAULT_ASK_TIMEOUT_SECS);
  expect(e.timeout).toBe("default");
  expect(e.deadline).toBe(new Date(T0 + DEFAULT_ASK_TIMEOUT_SECS * 1000).toISOString());
});

test("stamp: a replayed frame keeps its first deadline; other events untouched", () => {
  const q = new Questions();
  const first = q.stamp(ask("r1", { timeout_secs: 60 }), T0);
  const replayed = q.stamp(ask("r1", { timeout_secs: 60 }), T0 + 20_000);
  expect(replayed.deadline).toBe(first.deadline);
  expect(q.stamp(first, T0 + 99_000)).toBe(first);
  const chunk = { type: "chunk", content: "x" };
  expect(q.stamp(chunk, T0)).toBe(chunk);
});

test("openAsk: closed by its answer or the ask_user tool result, a newer question replaces it", () => {
  expect(openAsk([{ type: "user" }, ask("r1")])?.request_id).toBe("r1");
  expect(openAsk([ask("r1"), { type: "ask_user_answered", request_id: "r1", answer: "a" }])).toBeNull();
  expect(openAsk([ask("r1"), { type: "ask_user_answered", request_id: "other", answer: "a" }])?.request_id).toBe("r1");
  expect(openAsk([ask("r1"), { type: "tool_result", name: "ask_user", output: "timeout" }])).toBeNull();
  expect(openAsk([ask("r1"), { type: "tool_result", name: "shell", output: "" }])?.request_id).toBe("r1");
  expect(openAsk([ask("r1"), { type: "tool_result", name: "ask_user" }, ask("r2")])?.request_id).toBe("r2");
  expect(openAsk([])).toBeNull();
});

test("questionEvent", () => {
  expect(questionEvent(ask("r"))).toBe(true);
  expect(questionEvent({ type: "ask_user_answered" })).toBe(true);
  expect(questionEvent({ type: "tool_result", name: "ask_user" })).toBe(true);
  expect(questionEvent({ type: "tool_result", name: "shell" })).toBe(false);
  expect(questionEvent({ type: "chunk" })).toBe(false);
});

test("pending: the open question, clipped; gone after deadline + grace", () => {
  const q = new Questions();
  const turn = [q.stamp(ask("r1", { timeout_secs: 60, question: "x".repeat(500) }), T0)];
  const p = q.pending(turn, T0 + 1000)!;
  expect(p).toMatchObject({ request_id: "r1", timeout_secs: 60, timeout: "gateway", deadline: new Date(T0 + 60_000).toISOString() });
  expect(p.question.length).toBe(200);
  expect(q.pending(turn, T0 + 60_000 + EXPIRE_GRACE_MS)).not.toBeNull();
  expect(q.pending(turn, T0 + 60_000 + EXPIRE_GRACE_MS + 1)).toBeNull();
  expect(q.pending([...turn, { type: "ask_user_answered", request_id: "r1", answer: "a" }], T0)).toBeNull();
});

test("pending: an unstamped frame gets its deadline from first sight", () => {
  const q = new Questions();
  expect(q.pending([ask("r1")], T0)!.deadline).toBe(new Date(T0 + DEFAULT_ASK_TIMEOUT_SECS * 1000).toISOString());
  expect(q.pending([ask("r1")], T0 + 5000)!.deadline).toBe(new Date(T0 + DEFAULT_ASK_TIMEOUT_SECS * 1000).toISOString());
});

test("observe: asked / cleared / replaced per conversation, nothing when unchanged", () => {
  const q = new Questions();
  const p = (id: string, deadline = "2026-12-12T15:05:00.000Z"): PendingQuestion => ({ request_id: id, question: "?", asked_at: "2026-12-12T15:00:00.000Z", deadline, timeout_secs: 300, timeout: "gateway" });
  expect(q.observe(new Map([["a", p("r1")]]))).toEqual([{ id: "a", kind: "asked", q: p("r1") }]);
  expect(q.observe(new Map([["a", p("r1")]]))).toEqual([]);
  expect(q.nextExpiry()).toBe(Date.parse("2026-12-12T15:05:00.000Z") + EXPIRE_GRACE_MS);
  expect(q.observe(new Map([["a", p("r2")], ["b", p("r3", "2026-12-12T15:01:00.000Z")]]))).toEqual([
    { id: "a", kind: "cleared", q: p("r1") },
    { id: "a", kind: "asked", q: p("r2") },
    { id: "b", kind: "asked", q: p("r3", "2026-12-12T15:01:00.000Z") },
  ]);
  expect(q.nextExpiry()).toBe(Date.parse("2026-12-12T15:01:00.000Z") + EXPIRE_GRACE_MS);
  expect(q.observe(new Map())).toEqual([
    { id: "a", kind: "cleared", q: p("r2") },
    { id: "b", kind: "cleared", q: p("r3", "2026-12-12T15:01:00.000Z") },
  ]);
  expect(q.nextExpiry()).toBeNull();
});
