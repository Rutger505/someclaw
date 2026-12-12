import { expect, test } from "bun:test";
import { fieldKeepsPageKeys, scrollDelta, scrollTarget } from "./scroll";
import { matchAction } from "./shortcuts";

const key = (code: string, key: string, mods: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean } = {}) => ({
  code,
  key,
  ctrlKey: !!mods.ctrl,
  metaKey: !!mods.meta,
  shiftKey: !!mods.shift,
  altKey: !!mods.alt,
});

test("Ctrl+U/D scroll half a view, PageUp/Down a view minus 10% overlap", () => {
  expect(scrollDelta("scroll-half-up", 800)).toBe(-400);
  expect(scrollDelta("scroll-half-down", 801)).toBe(401);
  expect(scrollDelta("scroll-page-up", 800)).toBe(-720);
  expect(scrollDelta("scroll-page-down", 800)).toBe(720);
});

test("targets stay inside the box", () => {
  expect(scrollTarget(100, -400, 2000)).toBe(0);
  expect(scrollTarget(1900, 400, 2000)).toBe(2000);
  expect(scrollTarget(1000, 400, 2000)).toBe(1400);
  // content shorter than the box: nothing to scroll
  expect(scrollTarget(0, 400, -50)).toBe(0);
});

test("repeated presses accumulate from the previous target", () => {
  let top = 0;
  for (let i = 0; i < 3; i++) top = scrollTarget(top, scrollDelta("scroll-half-down", 600), 5000);
  expect(top).toBe(900);
});

test("scroll keys match only without extra modifiers", () => {
  expect(matchAction(key("KeyU", "u", { ctrl: true }))).toBe("scroll-half-up");
  expect(matchAction(key("KeyD", "d", { ctrl: true }))).toBe("scroll-half-down");
  expect(matchAction(key("PageUp", "PageUp"))).toBe("scroll-page-up");
  expect(matchAction(key("PageDown", "PageDown"))).toBe("scroll-page-down");
  expect(matchAction(key("KeyU", "U", { ctrl: true, shift: true }))).toBeNull();
  expect(matchAction(key("KeyU", "u", { meta: true }))).toBeNull();
  expect(matchAction(key("KeyD", "d", { ctrl: true, alt: true }))).toBeNull();
  expect(matchAction(key("PageDown", "PageDown", { shift: true }))).toBeNull();
  expect(matchAction(key("PageUp", "PageUp", { ctrl: true }))).toBeNull();
  expect(matchAction(key("KeyU", "u"))).toBeNull();
});

test("PageUp/Down stay with form fields, not with the composer", () => {
  expect(fieldKeepsPageKeys({ tagName: "INPUT" })).toBe(true);
  expect(fieldKeepsPageKeys({ tagName: "TEXTAREA" })).toBe(true);
  expect(fieldKeepsPageKeys({ tagName: "SELECT" })).toBe(true);
  expect(fieldKeepsPageKeys({ tagName: "DIV" })).toBe(false);
  expect(fieldKeepsPageKeys({ tagName: "BODY" })).toBe(false);
  expect(fieldKeepsPageKeys(null)).toBe(false);
});
