import { expect, test } from "bun:test";
import type { Conversation } from "../../shared/protocol";
import type { Todos } from "../../shared/todos";
import { groups } from "./groups";

const conv = (id: string, over: Partial<Conversation> = {}): Conversation => ({
  id, name: id, channel: null, created_at: "", last_activity: "", message_count: 1, status: "idle", error: null, preview: null, issue: null,
  archived: true, unread: false, titleError: null, titleRuns: [], outbox: null, scheduled: [], ...over,
});

test("groups: archived with activity surface on top and are numbered first, idle + read stay in Archived", () => {
  const list = [
    conv("a", { archived: false }),
    conv("busy", { status: "running" }),
    conv("err", { status: "error", unread: true }),
    conv("err-read", { status: "error" }),
    conv("queued", { outbox: {} as Conversation["outbox"] }),
    conv("sched", { scheduled: [{}] as Conversation["scheduled"] }),
    conv("unread", { unread: true, channel: "whatsapp.default" }),
    conv("quiet", { channel: "whatsapp.default" }),
  ];
  const g = groups(list);
  expect(g.active.map((c) => c.id)).toEqual(["a"]);
  expect(g.surfaced.map((c) => c.id)).toEqual(["busy", "err", "queued", "sched", "unread"]);
  expect(g.archived.map((c) => c.id)).toEqual(["err-read", "quiet"]);
  expect(g.numbered.map((c) => c.id)).toEqual(["busy", "err", "queued", "sched", "unread", "a"]);
  expect(groups(null)).toEqual({ active: [], issues: [], threads: [], surfaced: [], archived: [], numbered: [] });
});

const ref = (repo: string, number: number) => ({ repo, number, title: `${repo} ${number}`, url: `https://github.com/${repo}/issues/${number}` });
const todo = (number: number) => ({ number, title: `t${number}`, url: "", updatedAt: "", labels: [], assignees: [] });

test("groups: issue conversations live under their issue, numbered after the active ones", () => {
  const todos: Todos = { at: "", total: 3, truncated: false, repos: [{ repo: "o/a", updatedAt: "", issues: [todo(1), todo(2)] }, { repo: "o/b", updatedAt: "", issues: [todo(7)] }] };
  const list = [
    conv("plain", { archived: false }),
    conv("b7", { archived: false, issue: ref("o/b", 7) }),
    conv("a2", { archived: false, issue: ref("o/a", 2) }),
    conv("a2-old", { archived: false, issue: ref("o/a", 2) }),
    conv("closed", { archived: false, issue: ref("o/a", 9) }),
    conv("gone", { archived: false, issue: ref("o/c", 4) }),
    conv("a1-archived", { issue: ref("o/a", 1) }),
  ];
  const g = groups(list, todos);
  expect(g.active.map((c) => c.id)).toEqual(["plain"]);
  expect(g.archived.map((c) => c.id)).toEqual(["a1-archived"]);
  expect(g.issues.map((r) => [r.repo, r.issues.map((i) => [i.ref.number, i.k, !!i.todo, i.threads.map((c) => c.id)])])).toEqual([
    ["o/a", [[2, 1, true, ["a2", "a2-old"]], [9, null, false, ["closed"]], [1, 2, true, []]]],
    ["o/b", [[7, 3, true, ["b7"]]]],
    ["o/c", [[4, null, false, ["gone"]]]],
  ]);
  expect(g.numbered.map((c) => c.id)).toEqual(["plain", "a2", "a2-old", "closed", "b7", "gone"]);
  // no todos (yet): every issue conversation still sits under its issue
  expect(groups(list, null).active.map((c) => c.id)).toEqual(["plain"]);
});

test("groups: repos and issues with the most open threads come first, archived don't count, Ctrl+Shift numbers follow", () => {
  const todos: Todos = { at: "", total: 4, truncated: false, repos: [{ repo: "o/a", updatedAt: "", issues: [todo(1), todo(2)] }, { repo: "o/b", updatedAt: "", issues: [todo(7), todo(8)] }] };
  const list = [
    conv("a1", { archived: false, issue: ref("o/a", 1), unread: true }),
    conv("a1-old", { archived: true, issue: ref("o/a", 1) }),
    conv("a1-old2", { archived: true, issue: ref("o/a", 1) }),
    conv("b8-idle", { archived: false, issue: ref("o/b", 8) }),
    conv("b8-idle2", { archived: false, issue: ref("o/b", 8) }),
    conv("b7-run", { archived: false, issue: ref("o/b", 7), status: "running" }),
  ];
  const g = groups(list, todos);
  expect(g.issues.map((r) => [r.repo, r.issues.map((i) => [i.ref.number, i.k])])).toEqual([
    ["o/b", [[8, 1], [7, 2]]],
    ["o/a", [[1, 3], [2, 4]]],
  ]);
  expect(g.numbered.map((c) => c.id)).toEqual(["b8-idle", "b8-idle2", "b7-run", "a1"]);
});
