import { expect, test } from "bun:test";
import { outboxItemLabel, outboxWait } from "./outbox";

const box = (held: string | null = null) => ({ items: [{ id: "a", text: "hi", source: "web" }], held });
const full = { label: "anthropic.opus rate", at: "2026-12-12T15:10:20Z" };

test("outboxWait: idle at a hold (new conversation's first message too) is held until the reset, not next", () => {
  const wait = outboxWait(box(), false, full);
  expect(wait).toEqual({ kind: "limit", label: "anthropic.opus rate", at: full.at });
  expect(outboxItemLabel(0, "web", wait)).toBe("held · anthropic.opus rate limit full · own turn");
  expect(outboxItemLabel(1, "web", wait)).toBe("held #2 · anthropic.opus rate limit full · own turn");
  expect(outboxItemLabel(0, "web", wait)).not.toContain("next");
});

test("outboxWait: running turn keeps next / #n, paused wins over everything", () => {
  const turn = outboxWait(box(), true, full);
  expect(turn).toEqual({ kind: "turn" });
  expect(outboxItemLabel(0, "web", turn)).toBe("next · own turn");
  expect(outboxItemLabel(2, "steer", turn)).toBe("#3 · own turn · late steer");
  expect(outboxWait(box("turn failed"), false, full)).toEqual({ kind: "paused" });
  expect(outboxWait(box("turn failed"), true, null)).toEqual({ kind: "paused" });
});

test("outboxWait: idle without a hold is free", () => {
  const wait = outboxWait(box(), false, null);
  expect(wait).toEqual({ kind: "free" });
  expect(outboxItemLabel(0, "web", wait)).toBe("next · own turn");
});
