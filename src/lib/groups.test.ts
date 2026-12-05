import { expect, test } from "bun:test";
import type { Conversation } from "../../shared/protocol";
import { groups } from "./groups";

const conv = (id: string, over: Partial<Conversation> = {}): Conversation => ({
  id, name: id, channel: null, created_at: "", last_activity: "", message_count: 1, status: "idle", error: null, preview: null,
  archived: true, unread: false, titleError: null, titleRuns: [], resume: null, outbox: null, scheduled: [], ...over,
});

test("groups: archived with activity surface above Archived, idle + read stay in it", () => {
  const list = [
    conv("a", { archived: false }),
    conv("busy", { status: "running" }),
    conv("err", { status: "error" }),
    conv("wait", { status: "waiting" }),
    conv("queued", { outbox: {} as Conversation["outbox"] }),
    conv("sched", { scheduled: [{}] as Conversation["scheduled"] }),
    conv("unread", { unread: true, channel: "whatsapp.default" }),
    conv("quiet", { channel: "whatsapp.default" }),
  ];
  const g = groups(list);
  expect(g.active.map((c) => c.id)).toEqual(["a"]);
  expect(g.surfaced.map((c) => c.id)).toEqual(["busy", "err", "wait", "queued", "sched", "unread"]);
  expect(g.archived.map((c) => c.id)).toEqual(["quiet"]);
  expect(groups(null)).toEqual({ active: [], surfaced: [], archived: [] });
});
