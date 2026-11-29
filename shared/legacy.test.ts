import { expect, test } from "bun:test";
import { stripCutOff, stripSteers } from "./protocol";

test("old <cut-off-turn> block is stripped", () => {
  const old = '<cut-off-turn steps="2" restarted="2026-11-01T10:00:00Z">\n[someclaw] cut off\n\nTool call shell: {}\n</cut-off-turn>\n\ndo x';
  expect(stripCutOff(old)).toBe("do x");
  expect(stripCutOff("plain <cut-off-turn>")).toBe("plain <cut-off-turn>");
});

test("old <unprocessed-steers> block is stripped", () => {
  const old = '<unprocessed-steers count="2">\n[someclaw] intro\n\nMessage 1:\na\n\nMessage 2:\nb\n</unprocessed-steers>\n\nnext';
  expect(stripSteers(old)).toBe("next");
  expect(stripSteers("plain")).toBe("plain");
});
