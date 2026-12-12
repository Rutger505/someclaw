import { describe, expect, test } from "bun:test";
import { collect } from "./search";

const hit = (session_id: string, index: number, role: "user" | "assistant", content: string) => ({ session_id, index, role, content, snippet: "" });

describe("collect", () => {
  test("groups per listed conversation, keeps gateway index, max 3 hits but counts all", () => {
    const hits = [1, 2, 3, 4].map((i) => hit("a", 10 - i, "assistant", `deploy number ${i}`));
    const [res] = collect([...hits, hit("unlisted", 0, "user", "deploy")], ["deploy"], new Set(["a"]));
    expect(res).toEqual({ id: "a", total: 4, hits: hits.slice(0, 3).map((h) => ({ at: h.index, role: "assistant", snippet: h.content })) });
  });

  test("every term must be in the visible text, case-insensitive", () => {
    const ids = new Set(["a"]);
    expect(collect([hit("a", 0, "user", "Foo BAR baz")], ["foo", "bar"], ids)).toHaveLength(1);
    expect(collect([hit("a", 0, "user", "foo only")], ["foo", "bar"], ids)).toHaveLength(0);
  });

  test("markdown marks stripped from snippet", () => {
    const [res] = collect([hit("a", 2, "assistant", "**bold** `code` match")], ["match"], new Set(["a"]));
    expect(res!.hits[0]!.snippet).toBe("bold code match");
  });
});
