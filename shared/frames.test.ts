import { describe, expect, test } from "bun:test";
import { doneUsage, errorText, rateLimited, runningPrompt } from "./frames";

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

describe("doneUsage", () => {
  test("sums cached + written over providers, keeps the last call's input", () => {
    const u = doneUsage({
      type: "done",
      provider_ref: "anthropic.opus",
      model: "claude",
      input_tokens: 300,
      output_tokens: 20,
      last_input_tokens: 120,
      first_input_tokens: 40,
      usage_by_provider: [{ cached_input_tokens: 100, cache_creation_input_tokens: 30 }, { cached_input_tokens: 50, cache_creation_input_tokens: 0 }],
    });
    expect(u).toMatchObject({ provider: "anthropic.opus", model: "claude", input: 300, cached: 150, written: 30, last: 120, first: 40, output: 20 });
  });
  test("missing usage stays undefined (old ZeroClaw / channel turns)", () => {
    expect(doneUsage({ type: "done" })).toMatchObject({ input: undefined, cached: undefined, written: undefined, last: undefined, first: undefined });
  });
});

test("runningPrompt: prompt + normalized time, null without a prompt (older ZeroClaw)", () => {
  expect(runningPrompt({ prompt: "hi", prompt_at: "2026-12-12T16:43:05.407206582+00:00" })).toEqual({ text: "hi", time: "2026-12-12T16:43:05.407Z" });
  expect(runningPrompt({ prompt: "hi", prompt_at: "nope" })).toEqual({ text: "hi", time: null });
  expect(runningPrompt({ prompt: "hi" })).toEqual({ text: "hi", time: null });
  expect(runningPrompt({ prompt: "" })).toBeNull();
  expect(runningPrompt({})).toBeNull();
});
