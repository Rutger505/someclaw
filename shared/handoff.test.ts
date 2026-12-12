import { describe, expect, test } from "bun:test";
import { parseHandoff } from "./protocol";

describe("parseHandoff", () => {
  test("Claude Code handoff without source thread", () => {
    expect(parseHandoff('<handoff from="claude-code" host="laptop">\nfix it\n</handoff>')).toEqual({
      text: "fix it",
      handoff: { from: "claude-code", host: "laptop" },
    });
  });

  test("rocky handoff links its source thread", () => {
    expect(parseHandoff('<handoff from="rocky" host="zeroclaw" thread="abc-123">\ndo X\n</handoff>')).toEqual({
      text: "do X",
      handoff: { from: "rocky", host: "zeroclaw", thread: "abc-123" },
    });
  });

  test("plain text is no handoff", () => {
    expect(parseHandoff("hello")).toEqual({ text: "hello" });
  });
});
