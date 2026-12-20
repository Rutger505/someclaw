import { expect, test } from "bun:test";
import { buildOptions, systemAppend, userContent } from "./claude";

test("system append: the engine note, empty when it can't be read", () => {
  expect(systemAppend((p) => (p === "/note.md" ? "# someclaw\n\n- note\n" : null), "/note.md")).toBe("# someclaw\n\n- note");
  expect(systemAppend(() => null, "/note.md")).toBe("");
});

test("options: new session with the conversation id, resume later", () => {
  const base = { id: "c1", append: "x", canUseTool: async () => ({ behavior: "allow" as const }), abort: new AbortController(), model: "haiku", cwd: "/src" };
  const o = buildOptions({ ...base, resume: false });
  expect(o).toMatchObject({ sessionId: "c1", model: "haiku", cwd: "/src", settingSources: ["user", "project", "local"], permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, includePartialMessages: true });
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
