import { expect, test } from "bun:test";
import type { GatewayEvent } from "./protocol";
import { addText, loggedSteps } from "./steps";

const text = (content: string): GatewayEvent => ({ type: "chunk", content });
const call: GatewayEvent = { type: "tool_call", id: "t1", name: "Bash", args: {} };
const result: GatewayEvent = { type: "tool_result", id: "t1", name: "Bash", output: "x" };

test("deltas join, a step in between starts new text, frames stay untouched", () => {
  const steps: GatewayEvent[] = [];
  const first = text("Let ");
  addText(steps, first);
  addText(steps, text("me look"));
  steps.push(call);
  addText(steps, text("Found"));
  expect(steps).toEqual([text("Let me look"), call, text("Found")]);
  expect(first).toEqual(text("Let "));
});

test("text between tool calls is logged, the stored reply is not", () => {
  expect(loggedSteps([text("Looking"), call, result, text("Done.")], "Done.", false)).toEqual([text("Looking"), call, result]);
  expect(loggedSteps([text("Just a reply")], "Just a reply", false)).toEqual([]);
  expect(loggedSteps([call, result, text("First. "), text("Done.")], "Done.", false)).toEqual([call, result, text("First.")]);
});

test("failed turn: trailing text stays unless the history has it", () => {
  const steps = [call, result, text("Half an ans")];
  expect(loggedSteps(steps, null, true)).toEqual(steps);
  expect(loggedSteps(steps, "[interrupted by user]", true)).toEqual(steps);
  expect(loggedSteps(steps, "Half an ans\n\n[interrupted by user]", true)).toEqual([call, result]);
});
