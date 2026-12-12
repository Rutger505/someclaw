import { describe, expect, test } from "bun:test";
import { migrateLegacy, outboxClient, outboxError, OutboxError, resetLabel, routeMissing, toUi, type GwOutbox, type Legacy } from "./outbox";
import type { UsageWindow } from "../shared/protocol";

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const windows: UsageWindow[] = [
  { key: "five_hour", label: "Session", percent: 40, resets_at: "2026-12-12T05:00:00Z" },
  { key: "seven_day", label: "Weekly", percent: 100, resets_at: "2026-12-15T09:00:00Z" },
];
const secs = (iso: string) => Date.parse(iso) / 1000;
const box = (over: Partial<GwOutbox> = {}): GwOutbox => ({ session_id: "s", paused: false, paused_error: null, paused_at: null, items: [], ...over });
const item = (id: string, send_at: number | null = null, source = "queued") => ({ id, content: `text ${id}`, send_at, source, created_at: 1 });

describe("toUi", () => {
  test("splits timed items into scheduled (sorted, reset label), keeps dispatch order of the rest", () => {
    const o = box({ items: [item("a"), item("w", secs("2026-12-15T09:00:20Z"), "scheduled"), item("s", secs("2026-12-12T05:00:20Z")), item("b", null, "steer"), item("x", secs("2026-12-13T10:00:00Z"))] });
    const ui = toUi(o, windows);
    expect(ui.outbox).toEqual({ items: [{ id: "a", text: "text a", source: "queued" }, { id: "b", text: "text b", source: "steer" }], held: null });
    expect(ui.scheduled.map((s) => [s.id, s.label, s.at])).toEqual([
      ["s", "Session", "2026-12-12T05:00:20.000Z"],
      ["x", null, "2026-12-13T10:00:00.000Z"],
      ["w", "Weekly", "2026-12-15T09:00:20.000Z"],
    ]);
  });

  test("paused: outbox shown with the error, also without plain items", () => {
    expect(toUi(box({ paused: true, paused_error: "turn failed: 500" }), windows).outbox).toEqual({ items: [], held: "turn failed: 500" });
    expect(toUi(box({ paused: true }), windows).outbox?.held).toBe("paused");
  });

  test("empty / unknown: nothing", () => {
    expect(toUi(undefined, windows)).toEqual({ outbox: null, scheduled: [] });
    expect(toUi(box(), windows)).toEqual({ outbox: null, scheduled: [] });
  });

  test("resetLabel: only near a window's reset + margin", () => {
    expect(resetLabel(Date.parse("2026-12-12T05:00:20Z"), windows)).toBe("Session");
    expect(resetLabel(Date.parse("2026-12-12T05:10:00Z"), windows)).toBeNull();
  });
});

describe("errors", () => {
  test("code + extra fields from the gateway's JSON, status kept in the message", () => {
    const e = outboxError("POST", "/api/sessions/a/outbox", 429, JSON.stringify({ error: "outbox_full", max_items: 100 }));
    expect([e.status, e.code, e.extra]).toEqual([429, "outbox_full", { max_items: 100 }]);
    expect(e.message).toBe("outbox POST /api/sessions/a/outbox: 429 outbox_full (max_items: 100)");
    expect(outboxError("GET", "/x", 502, "Bad Gateway").code).toBe("Bad Gateway");
  });

  test("routeMissing: old gateway's catch-all 404 or 405, not a missing session or item", () => {
    const err = (status: number, error: string) => outboxError("POST", "/p", status, JSON.stringify({ error, message: "m" }));
    expect(routeMissing(err(404, "not_found"))).toBe(true);
    expect(routeMissing(outboxError("POST", "/p", 405, ""))).toBe(true);
    expect(routeMissing(err(404, "Session not found"))).toBe(false);
    expect(routeMissing(err(404, "outbox_item_not_found"))).toBe(false);
    expect(routeMissing(new Error("x"))).toBe(false);
  });
});

describe("outboxClient", () => {
  test("paths, auth, bodies (send_at only when set, null patch kept)", async () => {
    const calls: { url: string; method: string; body: unknown; auth: string }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("authorization") ?? "" });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(JSON.stringify(item("i1")), { status: init.method === "POST" ? 201 : 200 });
    }) as unknown as typeof fetch;
    const c = outboxClient("http://gw", () => "tok", fetchFn);
    await c.enqueue("whatsapp_+31 6", "hi");
    await c.enqueue("abc", "later", 1234);
    await c.patch("abc", "i/1", { send_at: null });
    await c.remove("abc", "i1");
    await c.resume("abc");
    expect(calls.map((x) => [x.method, x.url, x.body])).toEqual([
      ["POST", "http://gw/api/sessions/whatsapp_%2B31%206/outbox", { content: "hi" }],
      ["POST", "http://gw/api/sessions/abc/outbox", { content: "later", send_at: 1234 }],
      ["PATCH", "http://gw/api/sessions/abc/outbox/i%2F1", { send_at: null }],
      ["DELETE", "http://gw/api/sessions/abc/outbox/i1", undefined],
      ["POST", "http://gw/api/sessions/abc/outbox/resume", undefined],
    ]);
    expect(calls.every((x) => x.auth === "Bearer tok")).toBe(true);
  });

  test("failure: OutboxError; no token: refused without a request", async () => {
    const c = outboxClient("http://gw", () => "tok", (async () => new Response(JSON.stringify({ error: "outbox_command" }), { status: 400 })) as unknown as typeof fetch);
    const e = await c.enqueue("s", "/new").catch((e) => e);
    expect(e).toBeInstanceOf(OutboxError);
    expect([e.status, e.code]).toEqual([400, "outbox_command"]);
    let called = false;
    const none = outboxClient("http://gw", () => null, (async () => ((called = true), new Response("{}"))) as unknown as typeof fetch);
    expect((await none.list().catch((e) => e)).code).toBe("no_token");
    expect(called).toBe(false);
  });
});

describe("migrateLegacy", () => {
  const NOW = Date.parse("2026-12-12T01:00:00Z");
  const legacy = (): Legacy => ({
    resume: {
      a: { at: "2026-12-12T05:00:20Z", reason: "five_hour usage at 100%", attempt: 0, queued: ["held1", "held2"], queuedOnly: true, source: "usage" },
      b: { at: "2026-12-12T01:30:00Z", reason: "429", attempt: 0, queued: ["held429"], queuedOnly: true, source: "429" },
      old: { at: "2026-12-12T00:00:00Z", reason: "turn resume", attempt: 1 },
    },
    outbox: { a: { items: ["out1"], held: null }, c: { items: ["waits"], held: null, wait: "CHANNEL_SESSION_UNKNOWN" } },
    scheduled: { a: [{ text: "sched1", at: "2026-12-15T09:00:20.000Z", window: "seven_day", label: "Weekly" }] },
  });
  type Call = { id: string; content: string; sendAt: number | null };

  test("all taken: holds (usage keeps its time, 429 when free), then outbox, then scheduled; state emptied", async () => {
    const calls: Call[] = [];
    const l = legacy();
    const r = await migrateLegacy(l, { enqueue: async (id, content, sendAt = null) => (calls.push({ id, content, sendAt }), item(`i${calls.length}`)) }, quiet, NOW);
    expect(calls).toEqual([
      { id: "a", content: "held1", sendAt: secs("2026-12-12T05:00:20Z") },
      { id: "a", content: "held2", sendAt: secs("2026-12-12T05:00:20Z") },
      { id: "a", content: "out1", sendAt: null },
      { id: "a", content: "sched1", sendAt: secs("2026-12-15T09:00:20Z") },
      { id: "b", content: "held429", sendAt: null },
      { id: "c", content: "waits", sendAt: null },
    ]);
    expect(r).toEqual({ migrated: 6, kept: 0, missing: false, error: null });
    expect(l).toEqual({ resume: {}, outbox: {}, scheduled: {} });
  });

  test("a failure keeps that message and the rest of its session (order), other sessions go on", async () => {
    const l = legacy();
    const r = await migrateLegacy(l, {
      enqueue: async (id, content) => {
        if (content === "out1") throw outboxError("POST", "/p", 503, JSON.stringify({ error: "outbox_unavailable" }));
        return item(id);
      },
    }, quiet, NOW);
    expect(r).toEqual({ migrated: 4, kept: 2, missing: false, error: "a: 503 outbox_unavailable" });
    expect(l.resume.a).toBeUndefined(); // both held ones taken
    expect(l.outbox.a?.items).toEqual(["out1"]);
    expect(l.scheduled.a?.map((s) => s.text)).toEqual(["sched1"]);
    expect(l.resume.b).toBeUndefined();
    expect(l.outbox.c).toBeUndefined();
  });

  test("session not found: kept (never lost), not a missing route", async () => {
    const l = legacy();
    const r = await migrateLegacy(l, { enqueue: async (id) => { if (id === "c") throw outboxError("POST", "/p", 404, JSON.stringify({ error: "Session not found" })); return item(id); } }, quiet, NOW);
    expect([r.missing, r.kept]).toEqual([false, 1]);
    expect(l.outbox.c?.items).toEqual(["waits"]);
  });

  test("gateway without the routes: nothing removed, everything counted as kept", async () => {
    const l = legacy();
    const before = structuredClone(l);
    const r = await migrateLegacy(l, { enqueue: async () => { throw outboxError("POST", "/p", 404, JSON.stringify({ error: "not_found", message: "No backend route matched this path." })); } }, quiet, NOW);
    expect([r.missing, r.migrated, r.kept]).toEqual([true, 0, 6]);
    delete before.resume.old; // a turn resume without queued messages: nothing to send, dropped
    expect(l).toEqual(before);
  });

  test("passed usage hold: when free", async () => {
    const calls: Call[] = [];
    const l: Legacy = { resume: { a: { at: "2026-12-11T00:00:00Z", reason: "r", attempt: 0, queued: ["x"], queuedOnly: true } }, outbox: {}, scheduled: {} };
    await migrateLegacy(l, { enqueue: async (id, content, sendAt = null) => (calls.push({ id, content, sendAt }), item("i")) }, quiet, NOW);
    expect(calls).toEqual([{ id: "a", content: "x", sendAt: null }]);
  });
});
