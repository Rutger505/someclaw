import { expect, test } from "bun:test";
import { attachKind, interruptedCalls, queuedSteers } from "./resume";

test("attached head kinds", () => {
  expect(attachKind({ type: "attached", running: false }, undefined)).toBe("ended");
  expect(attachKind({ type: "attached", running: false, pending: true, turn_id: "t", rate_limit_wait: { resume_at: "2026-12-06T15:00:00Z" } }, undefined)).toBe("parked");
  expect(attachKind({ type: "attached", running: false, pending: true }, undefined)).toBe("ended");
  expect(attachKind({ type: "attached", running: true, pending: true, resumed: true, attempt: 1 }, undefined)).toBe("pending");
  expect(attachKind({ type: "attached", running: true, replayed: 4 }, undefined)).toBe("fresh");
  expect(attachKind({ type: "attached", running: true, resumed: true, attempt: 1 }, undefined)).toBe("resumed");
  expect(attachKind({ type: "attached", running: true, resumed: true, attempt: 1 }, 1)).toBe("again");
  expect(attachKind({ type: "attached", running: true, resumed: true, attempt: 2 }, 1)).toBe("resumed");
});

test("calls without a result are closed as interrupted", () => {
  const events = [
    { type: "tool_call", id: "a", name: "shell" },
    { type: "tool_result", id: "a", name: "shell", output: "ok" },
    { type: "tool_call", id: "b", name: "file_write" },
  ];
  expect(interruptedCalls(events)).toEqual([{ type: "tool_result", id: "b", name: "file_write", output: "interrupted by daemon restart: not re-run" }]);
  expect(interruptedCalls(events.slice(0, 2))).toEqual([]);
});

test("queued steers are the last ones sent", () => {
  expect(queuedSteers(["a", "b", "c"], 0)).toEqual([]);
  expect(queuedSteers(["a", "b", "c"], 2)).toEqual(["b", "c"]);
  expect(queuedSteers(["a"], 1)).toEqual(["a"]);
});
