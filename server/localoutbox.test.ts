import { describe, expect, test } from "bun:test";
import { due, LocalOutbox, type LocalBoxes } from "./localoutbox";
import { OutboxError, toUi } from "./outbox";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const secs = (ms: number) => Math.floor(ms / 1000);

function box() {
  const boxes: LocalBoxes = {};
  let saves = 0;
  let n = 0;
  const o = new LocalOutbox(boxes, () => saves++, () => NOW, () => `i${++n}`);
  return { o, boxes, saves: () => saves };
}

describe("LocalOutbox", () => {
  test("enqueue, patch, remove persist in the backing record", () => {
    const { o, boxes, saves } = box();
    o.enqueue("c", "one", null);
    o.enqueue("c", "two", secs(NOW + 60_000));
    expect(boxes.c!.items.map((i) => [i.id, i.content, i.send_at])).toEqual([["i1", "one", null], ["i2", "two", secs(NOW + 60_000)]]);
    expect(o.patch("c", "i1", { content: "one, edited" }).content).toBe("one, edited");
    expect(o.patch("c", "i2", { send_at: null }).send_at).toBeNull();
    o.remove("c", "i1");
    expect(o.get("c").items.map((i) => i.id)).toEqual(["i2"]);
    o.remove("c", "i2");
    expect(boxes).toEqual({});
    expect(o.ids()).toEqual([]);
    expect(saves()).toBe(6);
  });

  test("unknown items fail like ZeroClaw's outbox_item_not_found", () => {
    const { o } = box();
    expect(() => o.remove("c", "x")).toThrow(OutboxError);
    try {
      o.patch("c", "x", { content: "y" });
    } catch (e) {
      expect((e as OutboxError).code).toBe("outbox_item_not_found");
    }
  });

  test("pause only with items waiting; resume clears it; the last item leaving drops the pause", () => {
    const { o, boxes } = box();
    expect(o.pause("c", "stopped")).toBe(false);
    expect(boxes).toEqual({});
    o.enqueue("c", "one", null);
    expect(o.pause("c", "stopped")).toBe(true);
    expect(o.get("c")).toMatchObject({ paused: true, paused_error: "stopped", paused_at: secs(NOW) });
    expect(o.resume("c").paused).toBe(false);
    o.pause("c", "failed");
    o.remove("c", "i1");
    expect(o.has("c")).toBe(false);
  });

  test("maps to the browser shape like ZeroClaw's outbox", () => {
    const { o } = box();
    o.enqueue("c", "queued", null);
    o.enqueue("c", "at reset", secs(NOW + 3_600_000));
    o.pause("c", "claude: query closed mid-turn");
    const ui = toUi(o.get("c"), []);
    expect(ui.outbox).toEqual({ items: [{ id: "i1", text: "queued", source: "web" }], held: "claude: query closed mid-turn" });
    expect(ui.scheduled.map((s) => s.id)).toEqual(["i2"]);
  });
});

describe("due", () => {
  test("untimed items go first-in-order when free", () => {
    const { o } = box();
    o.enqueue("c", "later", secs(NOW + 60_000));
    o.enqueue("c", "a", null);
    o.enqueue("c", "b", null);
    expect(due(o.get("c"), NOW)).toEqual({ item: o.get("c").items[1]! });
  });

  test("timed items wait for their time, then go", () => {
    const { o } = box();
    o.enqueue("c", "x", secs(NOW + 120_000));
    o.enqueue("c", "y", secs(NOW + 60_000));
    expect(due(o.get("c"), NOW)).toEqual({ at: secs(NOW + 60_000) * 1000 });
    expect(due(o.get("c"), NOW + 60_000)).toEqual({ item: o.get("c").items[1]! });
    expect(due(o.get("c"), NOW + 120_000)).toEqual({ item: o.get("c").items[0]! });
  });

  test("paused or empty: nothing", () => {
    const { o } = box();
    expect(due(o.get("c"), NOW)).toBeNull();
    expect(due(undefined, NOW)).toBeNull();
    o.enqueue("c", "x", null);
    o.pause("c", "stopped");
    expect(due(o.get("c"), NOW)).toBeNull();
  });
});
