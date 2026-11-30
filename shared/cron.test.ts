import { expect, test } from "bun:test";
import { grownIdle } from "./frames";
import { parseCron, parseCronJob } from "./protocol";

test("cron run appended by ZeroClaw: badge data + prompt", () => {
  expect(parseCronJob("[cron:abc123 nightly report] Summarise the logs")).toEqual({ text: "Summarise the logs", cronJob: { job: "abc123", name: "nightly report" } });
  expect(parseCronJob("[cron:abc123] multi\nline")).toEqual({ text: "multi\nline", cronJob: { job: "abc123", name: null } });
  expect(parseCronJob("[cron] not one")).toEqual({ text: "[cron] not one" });
  expect(parseCronJob("plain")).toEqual({ text: "plain" });
});

test("old <cron-run> message posted by someclaw still parses", () => {
  const old = '<cron-run job="j1" name="ping" run="7" status="ok" at="2026-11-01T10:00:00Z">\n[someclaw] Run result of cron job "ping" (j1).\n\npong\n</cron-run>';
  expect(parseCron(old)).toEqual({ text: "pong", cron: { job: "j1", name: "ping", run: 7, status: "ok", at: "2026-11-01T10:00:00Z" } });
});

test("history grown outside a turn: snapshot pushed once, not for busy or first-seen sessions", () => {
  const counts = new Map<string, number>();
  const s = (session_id: string, message_count: number) => ({ session_id, message_count });
  expect(grownIdle(counts, [s("a", 2), s("b", 4)], () => false)).toEqual([]);
  expect(grownIdle(counts, [s("a", 4), s("b", 6)], (id) => id === "b")).toEqual(["a"]);
  expect(grownIdle(counts, [s("a", 4), s("b", 6)], () => false)).toEqual([]);
});
