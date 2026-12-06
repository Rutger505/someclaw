import { describe, expect, test } from "bun:test";
import { joinMessages, splitAttachments } from "./attachments";

describe("joinMessages", () => {
  test("texts joined with a blank line, in order", () => {
    expect(joinMessages("first", "second")).toBe("first\n\nsecond");
  });

  test("attachments of both up front, in order, so they stay attachments", () => {
    const a = "[IMAGE:/u/a.png]\nlook at this";
    const b = "[Document: notes.txt] /u/notes.txt\n[IMAGE:/u/b.png]\nand this";
    const joined = joinMessages(a, b);
    expect(joined).toBe("[IMAGE:/u/a.png]\n[Document: notes.txt] /u/notes.txt\n[IMAGE:/u/b.png]\nlook at this\n\nand this");
    const { files, text } = splitAttachments(joined);
    expect(files.map((f) => f.path)).toEqual(["/u/a.png", "/u/notes.txt", "/u/b.png"]);
    expect(text).toBe("look at this\n\nand this");
  });

  test("attachment-only messages", () => {
    expect(joinMessages("[IMAGE:/u/a.png]", "text")).toBe("[IMAGE:/u/a.png]\ntext");
    expect(joinMessages("text", "[IMAGE:/u/a.png]")).toBe("[IMAGE:/u/a.png]\ntext");
    expect(joinMessages("[IMAGE:/u/a.png]", "[IMAGE:/u/b.png]")).toBe("[IMAGE:/u/a.png]\n[IMAGE:/u/b.png]");
  });

  test("markers inside the text stay text", () => {
    expect(joinMessages("see\n[IMAGE:/u/a.png]", "ok")).toBe("see\n[IMAGE:/u/a.png]\n\nok");
  });
});
