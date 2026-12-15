import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { ClaudeStore } from "./claudestore";
import type { ClaudeMeta } from "./state";

const io = {
  read<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return fallback;
    }
  },
  write(file: string, data: string) {
    writeFileSync(`${file}.tmp`, data);
    renameSync(`${file}.tmp`, file);
  },
};

function store() {
  const meta: Record<string, ClaudeMeta> = {};
  let saves = 0;
  const s = new ClaudeStore(mkdtempSync(`${tmpdir()}/claudestore-`), meta, io, () => saves++);
  return { s, meta, saves: () => saves };
}

test("append keeps gateway-shaped history and list metadata", () => {
  const { s, meta, saves } = store();
  expect(s.history("a")).toEqual([]);
  expect(s.append("a", "user", "hi", "2026-01-01T00:00:00.000Z")).toBe(1);
  expect(s.append("a", "assistant", "hello", "2026-01-01T00:00:05.000Z")).toBe(2);
  expect(s.history("a")).toEqual([
    { role: "user", content: "hi", created_at: "2026-01-01T00:00:00.000Z" },
    { role: "assistant", content: "hello", created_at: "2026-01-01T00:00:05.000Z" },
  ]);
  expect(meta.a).toEqual({ created_at: "2026-01-01T00:00:00.000Z", last_activity: "2026-01-01T00:00:05.000Z", message_count: 2 });
  expect(saves()).toBe(2);
});

test("update patches metadata, ensure keeps it", () => {
  const { s, meta } = store();
  s.update("a", { name: "Title", started: true });
  expect(s.ensure("a").name).toBe("Title");
  expect(meta.a!.started).toBe(true);
  expect(s.ids()).toEqual(["a"]);
});

test("search matches every term case-insensitively in visible text, newest first", () => {
  const { s } = store();
  s.append("a", "user", "Fix the Outbox bug", "2026-01-01T00:00:00.000Z");
  s.append("a", "assistant", "outbox bug fixed", "2026-01-01T00:00:01.000Z");
  s.append("b", "user", "[IMAGE:/x/outbox.png]\nbug report", "2026-01-02T00:00:00.000Z");
  s.append("c", "user", "outbox bug", "2026-01-03T00:00:00.000Z");
  const r = s.search("OUTBOX bug", new Set(["a", "b"]));
  expect(r.map((x) => x.id)).toEqual(["b", "a"]);
  expect(r[1]!.hits.map((h) => [h.at, h.role])).toEqual([[1, "assistant"], [0, "user"]]);
  expect(r[1]!.total).toBe(2);
  expect(s.search("  ", new Set(["a"]))).toEqual([]);
});
