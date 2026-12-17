import { expect, test } from "bun:test";
import { brief } from "./toolbrief";

test("brief: ZeroClaw tools keep the generic fields", () => {
  expect(brief("shell", { command: "ls -la" })).toBe("ls -la");
  expect(brief("file_read", { path: "/tmp/x" })).toBe("/tmp/x");
  expect(brief("whatever", { a: 1 })).toBe('{"a":1}');
  expect(brief("x", null)).toBe("null");
});

test("brief: Claude Code tools", () => {
  expect(brief("Bash", { command: "echo hi", description: "Say hi" })).toBe("Say hi");
  expect(brief("Bash", { command: "echo hi" })).toBe("echo hi");
  expect(brief("Read", { file_path: "/a.ts" })).toBe("/a.ts");
  expect(brief("Read", { file_path: "/a.ts", offset: 10, limit: 50 })).toBe("/a.ts:10-59");
  expect(brief("Read", { file_path: "/a.ts", offset: 10 })).toBe("/a.ts:10-");
  expect(brief("Read", { file_path: "/a.ts", limit: 20 })).toBe("/a.ts:1-20");
  expect(brief("Write", { file_path: "/b", content: "x" })).toBe("/b");
  expect(brief("Edit", { file_path: "/c", old_string: "a", new_string: "b" })).toBe("/c");
  expect(brief("MultiEdit", { file_path: "/d", edits: [{}, {}] })).toBe("/d · 2 edits");
  expect(brief("Grep", { pattern: "foo", path: "src" })).toBe("foo in src");
  expect(brief("Grep", { pattern: "foo", glob: "*.ts" })).toBe("foo (*.ts)");
  expect(brief("Glob", { pattern: "**/*.rs" })).toBe("**/*.rs");
  expect(brief("WebFetch", { url: "https://x.y", prompt: "summarize" })).toBe("https://x.y");
  expect(brief("WebSearch", { query: "bun test" })).toBe("bun test");
  expect(brief("Skill", { skill: "finance" })).toBe("finance");
  expect(brief("Task", { description: "Explore repo", prompt: "long", subagent_type: "Explore" })).toBe("Explore: Explore repo");
  expect(brief("Agent", { description: "Fix bug", prompt: "long" })).toBe("Fix bug");
  expect(brief("TodoWrite", { todos: [{ content: "a", status: "completed", activeForm: "A" }, { content: "b", status: "pending", activeForm: "B" }] })).toBe("2 todos · 1 done");
  expect(brief("AskUserQuestion", { questions: [{ question: "Which?" }, { question: "And?" }] })).toBe("Which? (+1)");
});

test("brief: Claude Code tool with unexpected args falls back to the generic summary", () => {
  expect(brief("Read", { path: "/x" })).toBe("/x");
  expect(brief("Agent", { prompt: "do it" })).toBe("do it");
  expect(brief("TodoWrite", {})).toBe("{}");
});
