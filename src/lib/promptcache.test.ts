import { describe, expect, test } from "bun:test";
import { cacheState, parseSent, ttlSecs } from "./promptcache";
import type { Item } from "./items";

describe("ttlSecs", () => {
  test("parses config values", () => {
    expect(ttlSecs("5m")).toBe(300);
    expect(ttlSecs("1h")).toBe(3600);
    expect(ttlSecs("90s")).toBe(90);
  });
  test("unset or junk is null", () => {
    expect(ttlSecs("<unset>")).toBeNull();
    expect(ttlSecs(null)).toBeNull();
    expect(ttlSecs("1d")).toBeNull();
  });
});

describe("cacheState", () => {
  const sent = "2026-12-05T10:00:00.123456789Z";
  const at = parseSent(sent);
  test("expires one TTL after the last reply, tokens from its turn", () => {
    const turn = { at: 1, provider: "anthropic.opus", model: "m", input: 900_000, last: 130_000 };
    const older = { at: 0, provider: "p", model: "m", last: 1 };
    const items: Item[] = [
      { kind: "user", text: "hi", at: 0 },
      { kind: "agent", text: "yo", at: 1, sent, turn },
      { kind: "user", text: "next", at: 2 },
    ];
    expect(cacheState(items, [older, turn], 3600)).toEqual({ expires: at + 3_600_000, tokens: 130_000, basis: "last" });
  });
  test("first call known: first + reply, not the tool-heavy last call", () => {
    const turn = { at: 1, provider: "anthropic.opus", model: "m", last: 79_000, first: 20_000 };
    const items: Item[] = [{ kind: "agent", text: "x".repeat(400), at: 1, sent, turn }];
    expect(cacheState(items, [turn], 300)).toEqual({ expires: at + 300_000, tokens: 20_100, basis: "first" });
  });
  test("claude engine keeps tool output in context: last call + reply", () => {
    const turn = { at: 1, provider: "claude-code", model: "m", last: 113_418, first: 25_660 };
    const items: Item[] = [{ kind: "agent", text: "x".repeat(400), at: 1, sent, turn }];
    expect(cacheState(items, [turn], 3600)).toEqual({ expires: at + 3_600_000, tokens: 113_518, basis: "full" });
  });
  test("running turn: cache warm, no state", () => {
    const items: Item[] = [{ kind: "agent", text: "old", at: 1, sent }, { kind: "user", text: "go", sent }, { kind: "agent", text: "stream", live: true }];
    expect(cacheState(items, [], 300)).toBeNull();
  });
  test("message sent after the last reply within TTL: no state", () => {
    const now = new Date().toISOString();
    const items: Item[] = [{ kind: "agent", text: "old", at: 1, sent }, { kind: "user", text: "go", sent: now }];
    expect(cacheState(items, [], 3600)).toBeNull();
  });
  test("reply without own turn info falls back to the latest turn with tokens", () => {
    const items: Item[] = [{ kind: "agent", text: "from whatsapp", at: 5, sent }];
    const turns = [
      { at: 1, provider: "p", model: "m", last: 10 },
      { at: 3, provider: "p", model: "m", last: 30 },
      { at: 4, provider: "p", model: "m" },
    ];
    expect(cacheState(items, turns, 300)).toEqual({ expires: at + 300_000, tokens: 30, basis: "last" });
  });
  test("old turns without last: no token estimate", () => {
    const items: Item[] = [{ kind: "agent", text: "x", at: 1, sent, turn: { at: 1, provider: "p", model: "m", input: 5 } }];
    expect(cacheState(items, [], 300)).toEqual({ expires: at + 300_000 });
  });
  test("no reply yet: null", () => {
    expect(cacheState([{ kind: "user", text: "hi", at: 0 }], [], 300)).toBeNull();
  });
});
