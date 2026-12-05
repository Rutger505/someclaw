import { expect, test } from "bun:test";
import { matchAction } from "./shortcuts";

const key = (code: string, mods: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean } = {}, key = "") => ({
  code,
  key,
  ctrlKey: !!mods.ctrl,
  metaKey: !!mods.meta,
  shiftKey: !!mods.shift,
  altKey: !!mods.alt,
});

test("Ctrl+Shift+digit opens an issue by physical key, whatever the layout makes of e.key", () => {
  expect(matchAction(key("Digit1", { ctrl: true, shift: true }, "!"))).toBe("issue-n");
  expect(matchAction(key("Digit9", { ctrl: true, shift: true }, "("))).toBe("issue-n");
  expect(matchAction(key("Digit7", { meta: true, shift: true }, "&"))).toBe("issue-n");
});

test("Ctrl+digit stays a conversation, other digit combos match nothing", () => {
  expect(matchAction(key("Digit1", { ctrl: true }, "1"))).toBe("open-n");
  expect(matchAction(key("Digit0", { ctrl: true, shift: true }, ")"))).toBeNull();
  expect(matchAction(key("Digit1", { ctrl: true, shift: true, alt: true }, "!"))).toBeNull();
  expect(matchAction(key("Digit1", { shift: true }, "!"))).toBeNull();
  expect(matchAction(key("Numpad1", { ctrl: true, shift: true }, "1"))).toBeNull();
});

test("existing bindings unchanged", () => {
  expect(matchAction(key("KeyO", { ctrl: true }, "o"))).toBe("new");
  expect(matchAction(key("KeyK", { ctrl: true }, "k"))).toBe("search");
  expect(matchAction(key("KeyE", { ctrl: true, shift: true }, "E"))).toBe("archive");
});

test("Alt+R refreshes issues; reload keys stay with the browser", () => {
  expect(matchAction(key("KeyR", { alt: true }, "r"))).toBe("refresh-issues");
  expect(matchAction(key("KeyR", { alt: true }, "®"))).toBe("refresh-issues");
  expect(matchAction(key("KeyR", { ctrl: true }, "r"))).toBeNull();
  expect(matchAction(key("KeyR", { ctrl: true, shift: true }, "R"))).toBeNull();
  expect(matchAction(key("KeyR", { alt: true, shift: true }, "R"))).toBeNull();
  expect(matchAction(key("F5", {}, "F5"))).toBeNull();
});

test("Alt+S stops the turn by physical key, Esc only closes", () => {
  expect(matchAction(key("KeyS", { alt: true }, "ß"))).toBe("abort");
  expect(matchAction(key("KeyS", { alt: true, shift: true }, "S"))).toBeNull();
  expect(matchAction(key("Escape", {}, "Escape"))).toBe("close");
});
