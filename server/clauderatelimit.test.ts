import { expect, test } from "bun:test";
import { isRateLimitFailure, MAX_RESET_TIMER_MS, rateLimitRecovery, resetAtMs, resetDelay, restoreAutonomousRecovery } from "./clauderatelimit";

test("resetAtMs only accepts a rejected limit with a usable reset", () => {
  expect(resetAtMs({ status: "rejected", resetsAt: 1_800_000_000 })).toBe(1_800_000_000_000);
  expect(resetAtMs({ status: "rejected", resetsAt: 1_800_000_000_000 })).toBe(1_800_000_000_000);
  expect(resetAtMs({ status: "allowed", resetsAt: 1_800_000_000 })).toBeUndefined();
  expect(resetAtMs({ status: "allowed", overageStatus: "rejected", overageResetsAt: 1_800_000_000 })).toBe(1_800_000_000_000);
  expect(resetAtMs({ status: "rejected", resetsAt: 0 })).toBeUndefined();
  expect(resetAtMs({ status: "rejected", resetsAt: Number.NaN })).toBeUndefined();
  expect(resetAtMs({ status: "rejected", resetsAt: 0, overageStatus: "rejected", overageResetsAt: 1_800_000_000 })).toBe(1_800_000_000_000);
});

test("only API-error results with rate-limit details are parked", () => {
  expect(isRateLimitFailure({ type: "result", subtype: "success", is_error: true, result: "API Error: 429 rate limit" })).toBe(true);
  expect(isRateLimitFailure({ type: "result", is_error: true, error: "rate_limit" })).toBe(true);
  expect(isRateLimitFailure({ type: "result", is_error: true, errors: ["You have reached your usage limit"] })).toBe(true);
  expect(isRateLimitFailure({ type: "result", is_error: false, result: "rate limit" })).toBe(false);
  expect(isRateLimitFailure({ type: "result", is_error: true, errors: ["authentication failed"] })).toBe(false);
  expect(isRateLimitFailure({ type: "assistant", error: "rate_limit" })).toBe(false);
});

test("rate-limit recovery accepts user turns and autonomous Claude Code turns", () => {
  const user = { text: "Fix it", startedAt: 1, time: "t" };
  const autonomous = { text: "", autonomous: true, startedAt: 1, time: "t" };
  expect(rateLimitRecovery(user)).toEqual(user);
  expect(rateLimitRecovery(autonomous)).toEqual(autonomous);
  expect(rateLimitRecovery(undefined)).toBeUndefined();
  expect(rateLimitRecovery({ text: "", startedAt: 1, time: "t" })).toBeUndefined();
});

test("legacy parked autonomous turns recover from their persisted reset time", () => {
  expect(restoreAutonomousRecovery(1_800_000_000_000, "2026-12-20T17:00:54.878Z")).toEqual({
    text: "", autonomous: true, startedAt: Date.parse("2026-12-20T17:00:54.878Z"), time: "2026-12-20T17:00:54.878Z",
  });
  expect(restoreAutonomousRecovery(undefined, "2026-12-20T17:00:54.878Z")).toBeUndefined();
  expect(restoreAutonomousRecovery("later", "bad date", 123)).toBeUndefined();
});

test("resetDelay clamps expired and oversized waits", () => {
  expect(resetDelay(9_000, 10_000)).toBe(0);
  expect(resetDelay(12_500, 10_000)).toBe(2_500);
  expect(resetDelay(10_000 + MAX_RESET_TIMER_MS + 5_000, 10_000)).toBe(MAX_RESET_TIMER_MS);
});
