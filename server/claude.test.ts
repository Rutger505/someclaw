import { expect, test } from "bun:test";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildOptions, ensurePlugin, systemAppend, userContent } from "./claude";

test("system append: engine note, then workspace files under headings, missing ones skipped", () => {
  const files: Record<string, string> = { "/note.md": "# Engine\n\n- note", "/ws/SOUL.md": "soul\n", "/ws/AGENTS.md": "agents" };
  expect(systemAppend((p) => files[p] ?? null, "/ws", "/note.md")).toBe("# Engine\n\n- note\n\n# SOUL.md\n\nsoul\n\n# AGENTS.md\n\nagents");
});

test("plugin dir: manifest + skills symlink, idempotent", () => {
  const dir = mkdtempSync(`${tmpdir()}/claude-plugin-`);
  const p = ensurePlugin(dir, "/ws");
  expect(JSON.parse(readFileSync(`${p}/.claude-plugin/plugin.json`, "utf8"))).toEqual({ name: "rocky", version: "0.0.0" });
  expect(lstatSync(`${p}/skills`).isSymbolicLink()).toBe(true);
  expect(readlinkSync(`${p}/skills`)).toBe("/ws/skills");
  expect(ensurePlugin(dir, "/other")).toBe(p);
  expect(readlinkSync(`${p}/skills`)).toBe("/other/skills");
});

test("options: new session with the conversation id, resume later", () => {
  const base = { id: "c1", append: "x", plugin: "/p", canUseTool: async () => ({ behavior: "allow" as const }), abort: new AbortController(), model: "haiku", cwd: "/src" };
  const o = buildOptions({ ...base, resume: false });
  expect(o).toMatchObject({ sessionId: "c1", model: "haiku", cwd: "/src", settingSources: ["project"], permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, includePartialMessages: true });
  expect(o.resume).toBeUndefined();
  expect(o.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "x", excludeDynamicSections: true });
  expect(buildOptions({ ...base, resume: true })).toMatchObject({ resume: "c1" });
  expect(buildOptions({ ...base, resume: true }).sessionId).toBeUndefined();
});

test("user content: image markers become image blocks, documents and unreadable images stay text", () => {
  expect(userContent("plain")).toBe("plain");
  const read = (p: string) => (p === "/u/a.png" ? Buffer.from("img") : null);
  expect(userContent("[IMAGE:/u/a.png]\n[IMAGE:/u/gone.jpg]\n[Document: r.pdf] /u/r.pdf\nlook", read)).toEqual([
    { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("img").toString("base64") } },
    { type: "text", text: "[IMAGE:/u/gone.jpg]\n[Document: r.pdf] /u/r.pdf\nlook" },
  ]);
  expect(userContent("[IMAGE:/u/a.png]", read)).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: "aW1n" } }]);
});
