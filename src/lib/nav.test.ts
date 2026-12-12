import { expect, test } from "bun:test";
import { initialNav, nav, type Nav } from "./nav";

const ref = { repo: "Rutger505/someclaw", number: 7, title: "t", url: "https://github.com/Rutger505/someclaw/issues/7" };

test("nav: new conversation on the issue slot drops the issue (route was already null)", () => {
  const s = nav(initialNav(null), { type: "issue", ref });
  expect(s).toEqual({ route: null, issue: ref, issueView: null });
  expect(nav(s, { type: "new" })).toEqual(initialNav(null));
});

test("nav: new conversation from a conversation with its issue panel open closes the panel", () => {
  const s: Nav = { route: "c1", issue: null, issueView: "c1" };
  expect(nav(s, { type: "new" })).toEqual(initialNav(null));
});

test("nav: new on a blank slot keeps the same state object (no re-render)", () => {
  const s = initialNav(null);
  expect(nav(s, { type: "new" })).toBe(s);
});

test("nav: picking an issue from a conversation goes to the slot", () => {
  expect(nav(initialNav("c1"), { type: "issue", ref })).toEqual({ route: null, issue: ref, issueView: null });
});

test("nav: opening a conversation drops the picked issue, open(null) keeps it", () => {
  const s = nav(initialNav(null), { type: "issue", ref });
  expect(nav(s, { type: "open", id: "c1" })).toEqual({ route: "c1", issue: null, issueView: null });
  expect(nav(s, { type: "open", id: null })).toBe(s);
});

test("nav: sent from the slot becomes that conversation without the issue; sent in a conversation changes nothing", () => {
  const s = nav(initialNav(null), { type: "issue", ref });
  expect(nav(s, { type: "sent", id: "slot" })).toEqual({ route: "slot", issue: null, issueView: null });
  const c = initialNav("c1");
  expect(nav(c, { type: "sent", id: "c1" })).toBe(c);
});

test("nav: issue panel + remove", () => {
  const s = nav(initialNav("c1"), { type: "issue-view", id: "c1" });
  expect(s.issueView).toBe("c1");
  expect(nav(s, { type: "issue-view", id: null }).issueView).toBeNull();
  expect(nav(nav(initialNav(null), { type: "issue", ref }), { type: "issue-remove" }).issue).toBeNull();
});
