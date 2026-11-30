import { expect, test } from "bun:test";
import { errorText, rateLimited } from "./frames";

test("turn_timeout: shown with its budget, never retried", () => {
  const m = { type: "error", code: "turn_timeout", budget_secs: 1800 };
  expect(errorText(m)).toBe("turn_timeout: turn hit the 1800 s wall clock");
  expect(rateLimited(m)).toBe(false);
  // even when its text mentions a rate limit (e.g. a channel turn's history marker)
  expect(rateLimited({ type: "error", code: "turn_timeout", message: "timed out after rate limit retries" })).toBe(false);
});

test("channel turn_timeout without budget: code + marker", () => {
  expect(errorText({ type: "error", code: "turn_timeout", message: "[timed out]" })).toBe("turn_timeout: [timed out]");
});

test("rate limits stay retryable", () => {
  expect(rateLimited({ type: "error", code: "PROVIDER_ERROR", message: "429 rate limit exceeded" })).toBe(true);
  expect(rateLimited({ type: "error", code: "RATE_LIMITED" })).toBe(true);
  expect(rateLimited({ type: "error", code: "AGENT_ERROR", message: "boom" })).toBe(false);
});

test("error text: code + message, message only, raw frame", () => {
  expect(errorText({ type: "error", code: "failed", message: "tool loop broke" })).toBe("failed: tool loop broke");
  expect(errorText({ type: "error", message: "boom" })).toBe("boom");
  expect(errorText({ type: "error", code: "X", message: "X: already prefixed" })).toBe("X: already prefixed");
  expect(errorText({ type: "error" })).toBe('{"type":"error"}');
});
