import { expect, test } from "bun:test";
import { Pending } from "./claudequeue";

test("steers left at the result count as folded into the turn", () => {
  const p = new Pending();
  p.started(["prompt"]);
  p.add({ uuid: "s1", text: "steer 1" });
  p.add({ uuid: "s2", text: "steer 2" });
  expect(p.consumed(["prompt"])).toEqual([]);
  expect(p.size).toBe(2);
  expect(p.settle().map((q) => q.uuid)).toEqual(["s1", "s2"]);
  expect(p.settle()).toEqual([]);
});

test("a stamped fold leaves right away", () => {
  const p = new Pending();
  p.started(["prompt"]);
  p.add({ uuid: "s1", text: "first" });
  p.add({ uuid: "s2", text: "second" });
  expect(p.consumed(["prompt", "s1"]).map((q) => q.text)).toEqual(["first"]);
  expect(p.settle()).toEqual([{ uuid: "s2", text: "second" }]);
});

test("clear drops everything", () => {
  const p = new Pending();
  p.add({ uuid: "x", text: "x" });
  expect(p.clear().length).toBe(1);
  expect(p.size).toBe(0);
});
