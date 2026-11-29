import { expect, test } from "bun:test";
import { truncateError } from "./gateway";

test("truncateError maps gateway codes, keeps status + code", () => {
  expect(truncateError(409, '{"error":"turn_running"}', 2, 5)).toBe("a turn is running, stop it first (409 turn_running)");
  expect(truncateError(409, '{"error":"history_changed"}', 2, 5)).toBe("history changed meanwhile (5 messages shown): reload and retry (409 history_changed)");
  expect(truncateError(400, '{"error":"keep 9 exceeds 5"}', 9, 5)).toBe("bad reset point: keep 9 of 5 (400 keep 9 exceeds 5)");
  expect(truncateError(404, '{"error":"Session not found"}', 2, 5)).toBe("session not found (404 Session not found)");
  expect(truncateError(501, '{"error":"unsupported"}', 2, 5)).toContain("can't truncate (501 unsupported)");
  expect(truncateError(500, "boom", 2, 5)).toBe("truncate failed (500 boom)");
});
