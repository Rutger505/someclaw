import { describe, expect, test } from "bun:test";
import type { Conversation } from "../../shared/protocol";
import type { Snapshot } from "./broker";
import { addPatch, applyList, applySnap, failure, patchFor, reflected, unreflected, type Patch } from "./optimistic";

const conv = (o: Partial<Conversation> = {}): Conversation => ({
  id: "c", name: null, channel: null, created_at: "", last_activity: "", message_count: 1, status: "idle", error: null, preview: null, issue: null,
  archived: false, unread: false, titleError: null, titleRuns: [], outbox: null, scheduled: [], ...o,
});
const snap = (o: Partial<Snapshot> = {}): Snapshot => ({ id: "c", history: [], tools: [], turns: [], turn: [], historyError: null, model: null, engine: "zeroclaw", ...o });

describe("patchFor", () => {
  test("mutating messages get a patch, others none", () => {
    expect(patchFor({ type: "archive", id: "c", archived: true }, null, null)).toEqual({ kind: "archive", id: "c", archived: true });
    expect(patchFor({ type: "rename", id: "c", name: " x " }, null, null)).toEqual({ kind: "rename", id: "c", name: "x" });
    expect(patchFor({ type: "abort", id: "c" }, null, null)).toBeNull();
    expect(patchFor({ type: "send", id: "c", text: "  " }, null, null)).toBeNull();
  });

  test("send counts the matching messages already there", () => {
    const s = snap({ history: [{ role: "user", content: "[CURRENT DATE & TIME: x] hi", created_at: "" }] });
    const p = patchFor({ type: "send", id: "c", text: "hi" }, [conv()], s, new Date(0));
    expect(p).toEqual({ kind: "send", id: "c", text: "hi", time: new Date(0).toISOString(), seen: 1 });
  });
});

describe("addPatch", () => {
  test("a later patch of the same field supersedes the earlier one", () => {
    let m = addPatch(new Map(), "1", { kind: "archive", id: "c", archived: true });
    m = addPatch(m, "2", { kind: "rename", id: "c", name: "x" });
    m = addPatch(m, "3", { kind: "archive", id: "c", archived: false });
    expect([...m.keys()]).toEqual(["2", "3"]);
  });

  test("unqueues and sends add up", () => {
    let m = addPatch(new Map(), "1", { kind: "unqueue", id: "c", item: "a" });
    m = addPatch(m, "2", { kind: "unqueue", id: "c", item: "b" });
    expect(m.size).toBe(2);
  });
});

describe("overlay", () => {
  test("archive, rename and unqueue patch the list", () => {
    const list = [conv({ outbox: { items: [{ id: "a", text: "x", source: "web" }], held: null }, scheduled: [{ id: "s", text: "y", source: "web", at: "", label: null }] }), conv({ id: "d" })];
    const out = applyList(list, [
      { kind: "archive", id: "c", archived: true },
      { kind: "rename", id: "c", name: "new" },
      { kind: "unqueue", id: "c", item: "a" },
      { kind: "unqueue", id: "c", item: "s" },
    ])!;
    expect(out[0]).toMatchObject({ archived: true, name: "new", outbox: null, scheduled: [] });
    expect(out[1]).toBe(list[1]!);
  });

  test("held outbox stays when emptied", () => {
    const list = [conv({ outbox: { items: [{ id: "a", text: "x", source: "web" }], held: "failed" } })];
    expect(applyList(list, [{ kind: "unqueue", id: "c", item: "a" }])![0]!.outbox).toEqual({ items: [], held: "failed" });
  });

  test("model, engine and a pending bubble patch the open snapshot only", () => {
    const s = snap();
    const out = applySnap(s, [
      { kind: "model", id: "c", ref: "anthropic.opus" },
      { kind: "engine", id: "c", engine: "claude" },
      { kind: "send", id: "c", text: "hi", time: "t", seen: 0 },
    ])!;
    expect(out).toMatchObject({ model: "anthropic.opus", engine: "claude", turn: [{ type: "user", content: "hi", time: "t", pending: true }] });
    expect(applySnap(s, [{ kind: "model", id: "other", ref: "x.y" }])).toBe(s);
  });
});

describe("reflected", () => {
  test("by field value", () => {
    const list = [conv({ archived: true, name: "n" })];
    expect(reflected({ kind: "archive", id: "c", archived: true }, list, null)).toBe(true);
    expect(reflected({ kind: "rename", id: "c", name: "m" }, list, null)).toBe(false);
    expect(reflected({ kind: "model", id: "c", ref: "a.b" }, null, snap({ model: "a.b" }))).toBe(true);
    expect(reflected({ kind: "model", id: "c", ref: "a.b" }, null, snap({ id: "x", model: "a.b" }))).toBe(false);
  });

  test("unqueue once the item is gone", () => {
    const p: Patch = { kind: "unqueue", id: "c", item: "a" };
    expect(reflected(p, [conv({ outbox: { items: [{ id: "a", text: "x", source: "web" }], held: null } })], null)).toBe(false);
    expect(reflected(p, [conv()], null)).toBe(true);
  });

  test("send once one more matching message shows up (turn, history or outbox)", () => {
    const p: Patch = { kind: "send", id: "c", text: "hi", time: "t", seen: 1 };
    const old = { role: "user", content: "hi", created_at: "" };
    expect(reflected(p, [conv()], snap({ history: [old] }))).toBe(false);
    expect(reflected(p, [conv()], snap({ history: [old], turn: [{ type: "user", content: "hi" }] }))).toBe(true);
    expect(reflected(p, [conv({ outbox: { items: [{ id: "a", text: "hi", source: "web" }], held: null } })], snap({ history: [old] }))).toBe(true);
  });

  test("unreflected keeps only what still differs", () => {
    const m = new Map<string, Patch>([["1", { kind: "archive", id: "c", archived: true }], ["2", { kind: "rename", id: "c", name: "x" }]]);
    expect(unreflected(m, [conv({ archived: true })], null)).toEqual([{ kind: "rename", id: "c", name: "x" }]);
  });
});

test("failure text", () => {
  expect(failure("archive", "boom")).toBe("archive failed: boom");
  expect(failure("send", "boom")).toBe("send not sent (boom): put back in the composer");
});
