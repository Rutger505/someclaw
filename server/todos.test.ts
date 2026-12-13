import { expect, test } from "bun:test";
import { dropIssue } from "../shared/todos";
import { groupIssues, parseIssue, parseStateChange, withOverrides, withoutClosed, type Override } from "./todos";

const hit = (repo: string, number: number, updatedAt: string, extra: Record<string, unknown> = {}) => ({
  repository: { name: repo.split("/")[1], nameWithOwner: repo },
  number,
  title: `t${number}`,
  url: `https://github.com/${repo}/issues/${number}`,
  updatedAt,
  labels: [],
  assignees: [],
  ...extra,
});

test("groupIssues: repos by newest issue, issues newest first", () => {
  const t = groupIssues([
    hit("Rutger505/a", 1, "2026-11-01T00:00:00Z"),
    hit("Rutger505-Org/b", 7, "2026-11-20T00:00:00Z"),
    hit("Rutger505/a", 2, "2026-11-25T00:00:00Z"),
    hit("Rutger505-Org/b", 3, "2026-11-10T00:00:00Z"),
    hit("Rutger505/c", 9, "2026-10-01T00:00:00Z"),
  ], 300, new Date("2026-11-30T12:00:00Z"));
  expect(t.at).toBe("2026-11-30T12:00:00.000Z");
  expect(t.total).toBe(5);
  expect(t.truncated).toBe(false);
  expect(t.repos.map((r) => r.repo)).toEqual(["Rutger505/a", "Rutger505-Org/b", "Rutger505/c"]);
  expect(t.repos[0]!.issues.map((i) => i.number)).toEqual([2, 1]);
  expect(t.repos[0]!.updatedAt).toBe("2026-11-25T00:00:00Z");
  expect(t.repos[1]!.issues.map((i) => i.number)).toEqual([7, 3]);
});

test("groupIssues: labels, assignees, bad colors dropped", () => {
  const t = groupIssues([
    hit("Rutger505/a", 1, "2026-11-01T00:00:00Z", {
      labels: [{ name: "bug", color: "D73A4A", id: "x" }, { name: "weird", color: "red" }],
      assignees: [{ login: "Rutger505" }, {}],
    }),
  ]);
  expect(t.repos[0]!.issues[0]!.labels).toEqual([{ name: "bug", color: "d73a4a" }, { name: "weird", color: "" }]);
  expect(t.repos[0]!.issues[0]!.assignees).toEqual(["Rutger505"]);
});

test("groupIssues: limit hit, empty, bad shape", () => {
  expect(groupIssues([hit("R/a", 1, "x"), hit("R/a", 2, "y")], 2).truncated).toBe(true);
  expect(groupIssues([]).repos).toEqual([]);
  expect(() => groupIssues({ message: "nope" })).toThrow("expected an array");
  expect(() => groupIssues([{ number: 1 }])).toThrow("nameWithOwner");
});

test("parseIssue: normalizes gh issue view JSON", () => {
  const d = parseIssue({
    number: 3, title: "T", url: "u", state: "OPEN", createdAt: "2026-11-01T00:00:00Z", body: null,
    labels: [{ name: "bug", color: "x" }, { name: "ui", color: "A1B2C3" }, {}], assignees: [{ login: "Rutger505" }, {}],
    author: { login: "Rutger505", name: "Rutger" },
    comments: [{ author: { login: "x" }, createdAt: "c", body: "b", id: "1" }, { author: null }],
  }, "Rutger505/a");
  expect(d).toEqual({
    repo: "Rutger505/a", number: 3, title: "T", url: "u", state: "OPEN", stateReason: "",
    labels: [{ name: "bug", color: "" }, { name: "ui", color: "a1b2c3" }], assignees: ["Rutger505"], author: "Rutger505",
    createdAt: "2026-11-01T00:00:00Z", body: "", comments: [{ author: "x", createdAt: "c", body: "b" }, { author: "ghost", createdAt: "", body: "" }],
  });
  expect(() => parseIssue({ message: "nope" }, "R/a")).toThrow("expected an issue");
});

test("parseStateChange: close (reason defaults to completed), reopen, rejects the rest", () => {
  expect(parseStateChange({ repo: "Rutger505/a", number: 3, state: "closed" })).toEqual({ repo: "Rutger505/a", number: 3, state: "closed", reason: "completed" });
  expect(parseStateChange({ repo: "Rutger505-Org/b", number: 1, state: "closed", reason: "not planned" })).toEqual({ repo: "Rutger505-Org/b", number: 1, state: "closed", reason: "not planned" });
  expect(parseStateChange({ repo: "Rutger505/a", number: 3, state: "open" })).toEqual({ repo: "Rutger505/a", number: 3, state: "open" });
  expect(parseStateChange(null)).toBe("body must be a JSON object");
  expect(parseStateChange({ repo: "someone/a", number: 3, state: "closed" })).toContain("repo must be");
  expect(parseStateChange({ repo: "Rutger505/a", number: 0, state: "closed" })).toContain("repo must be");
  expect(parseStateChange({ repo: "Rutger505/a", number: "3", state: "closed" })).toContain("repo must be");
  expect(parseStateChange({ repo: "Rutger505/a", number: 3, state: "merged" })).toContain("state must be");
  expect(parseStateChange({ repo: "Rutger505/a", number: 3, state: "closed", reason: "duplicate" })).toContain("reason must be");
  expect(parseStateChange({ repo: "Rutger505/a", number: 3, state: "open", reason: "completed" })).toContain("reason only");
});

test("withoutClosed: hides issues closed here until they expire", () => {
  const closed = new Map([["rutger505/a#1", 1_000], ["rutger505/a#2", 0]]);
  const raw = [hit("Rutger505/a", 1, "x"), hit("Rutger505/a", 2, "x"), hit("Rutger505/a", 3, "x")];
  const out = withoutClosed(raw, closed, 10 * 60_000 + 500) as typeof raw;
  expect(out.map((r) => r.number)).toEqual([2, 3]);
  expect([...closed.keys()]).toEqual(["rutger505/a#1"]);
  expect(withoutClosed(raw, new Map())).toBe(raw);
});

test("dropIssue: removes the issue, empty repos and one from total", () => {
  const t = groupIssues([hit("Rutger505/a", 1, "2026-11-02T00:00:00Z"), hit("Rutger505/b", 2, "2026-11-01T00:00:00Z"), hit("Rutger505/b", 3, "2026-11-01T00:00:00Z")]);
  const one = dropIssue(t, "Rutger505/a", 1);
  expect(one.total).toBe(2);
  expect(one.repos.map((r) => r.repo)).toEqual(["Rutger505/b"]);
  expect(dropIssue(one, "Rutger505/b", 2).repos[0]!.issues.map((i) => i.number)).toEqual([3]);
  expect(dropIssue(t, "Rutger505/a", 9)).toBe(t);
});

const override = (repo: string, number: number, updatedAt: string, at: number, extra: Record<string, unknown> = {}): [string, Override] =>
  [`${repo.toLowerCase()}#${number}`, { at, hit: hit(repo, number, updatedAt, extra) }];

test("withOverrides: edit replaces an older hit, create is added, caught-up and expired ones dropped", () => {
  const over = new Map([
    override("Rutger505/a", 1, "2026-12-13T14:00:00Z", 1_000, { title: "edited" }), // search still has the old title
    override("Rutger505/a", 5, "2026-12-13T14:00:00Z", 1_000, { title: "new" }), // created, not in search yet
    override("Rutger505/a", 2, "2026-12-13T13:00:00Z", 1_000, { title: "mine" }), // search caught up
    override("Rutger505/a", 9, "2026-12-13T14:00:00Z", 0), // expired
  ]);
  const raw = [hit("Rutger505/a", 1, "2026-12-13T12:00:00Z"), hit("Rutger505/a", 2, "2026-12-13T13:00:00Z"), hit("Rutger505/a", 3, "2026-12-13T12:00:00Z")];
  const out = withOverrides(raw, over, 10 * 60_000 + 500) as typeof raw;
  expect(out.map((r) => [r.number, r.title])).toEqual([[1, "edited"], [2, "t2"], [3, "t3"], [5, "new"]]);
  expect([...over.keys()]).toEqual(["rutger505/a#1", "rutger505/a#5"]);
  const t = groupIssues(out);
  expect(t.total).toBe(4);
  expect(t.repos[0]!.issues.map((i) => i.number)).toEqual([5, 1, 2, 3]);
  expect(withOverrides(raw, new Map())).toBe(raw);
});

test("withOverrides then withoutClosed: closed wins", () => {
  const over = new Map([override("Rutger505/a", 1, "2026-12-13T14:00:00Z", 1_000)]);
  const out = withoutClosed(withOverrides([hit("Rutger505/a", 2, "x")], over, 2_000), new Map([["rutger505/a#1", 1_000]]), 2_000) as any[];
  expect(out.map((r) => r.number)).toEqual([2]);
});
