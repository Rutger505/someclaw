import { expect, test } from "bun:test";
import { Pending } from "./claudequeue";

test("steers are folded into the turn, later ones start the next turn as one", () => {
  const p = new Pending();
  p.started(["prompt"]);
  p.add({ uuid: "s1", text: "steer", kind: "steer" });
  p.add({ uuid: "l1", text: "later 1", kind: "later" });
  p.add({ uuid: "l2", text: "later 2", kind: "later" });
  expect(p.consumed(["prompt"])).toEqual([]);
  expect(p.size).toBe(3);
  const { folded, next } = p.settle();
  expect(folded.map((q) => q.uuid)).toEqual(["s1"]);
  expect(next.map((q) => q.uuid)).toEqual(["l1", "l2"]);
  // the next turn's own stamps are no fold
  expect(p.consumed(["l1", "l2"])).toEqual([]);
  expect(p.settle()).toEqual({ folded: [], next: [] });
});

test("a stamped fold leaves the queue right away", () => {
  const p = new Pending();
  p.started(["prompt"]);
  p.add({ uuid: "l1", text: "later", kind: "later" });
  p.add({ uuid: "s1", text: "steer", kind: "steer" });
  expect(p.consumed(["prompt", "l1"]).map((q) => q.text)).toEqual(["later"]);
  expect(p.settle()).toEqual({ folded: [{ uuid: "s1", text: "steer", kind: "steer" }], next: [] });
});

test("clear drops everything", () => {
  const p = new Pending();
  p.add({ uuid: "x", text: "x", kind: "later" });
  expect(p.clear().length).toBe(1);
  expect(p.size).toBe(0);
});
