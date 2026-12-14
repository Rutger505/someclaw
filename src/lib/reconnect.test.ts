import { expect, test } from "bun:test";
import { ACK_MS, BACKOFF_MAX_MS, closeReason, connectTimeout, PING_ACK_MS, PING_MS, retryDelay } from "./reconnect";

test("connect timeout escalates 2 → 4 → 8 s and stays there", () => {
  expect([0, 1, 2, 3, 10].map(connectTimeout)).toEqual([2000, 4000, 8000, 8000, 8000]);
  expect(connectTimeout(-1)).toBe(2000);
});

test("retry: immediate, a few fast ones, then jittered backoff capped", () => {
  expect(retryDelay(1)).toBe(0);
  expect([2, 3, 4].map((a) => retryDelay(a))).toEqual([250, 250, 250]);
  // rand 1 = top of the jitter range: the base itself
  expect([5, 6, 7, 8, 9, 50].map((a) => retryDelay(a, () => 1))).toEqual([500, 1000, 2000, 4000, 4000, 4000]);
  // rand 0 = half the base
  expect([5, 8, 50].map((a) => retryDelay(a, () => 0))).toEqual([250, 2000, 2000]);
  for (let a = 1; a < 100; a++) expect(retryDelay(a)).toBeLessThanOrEqual(BACKOFF_MAX_MS);
});

test("liveness: dead socket noticed within ~9 s, acks never faster than pings", () => {
  expect(PING_MS + PING_ACK_MS).toBeLessThanOrEqual(9000);
  expect(PING_ACK_MS).toBeGreaterThanOrEqual(4000);
  expect(ACK_MS).toBeGreaterThanOrEqual(PING_ACK_MS);
});

test("close reason", () => {
  expect(closeReason(1006, "")).toBe("close 1006 abnormal (no close frame)");
  expect(closeReason(4000, "ping timeout")).toBe("close 4000: ping timeout");
});
