import { expect, test } from "bun:test";
import { issueContext, withIssue, type IssueDetail } from "./todos";

const issue = (extra: Partial<IssueDetail> = {}): IssueDetail => ({
  repo: "Rutger505/someclaw",
  number: 12,
  title: "Sidebar issues",
  url: "https://github.com/Rutger505/someclaw/issues/12",
  state: "OPEN",
  labels: ["enhancement", "ui"],
  author: "Rutger505",
  createdAt: "2026-11-30T14:05:09Z",
  body: "Show issues in the sidebar.\n",
  comments: [],
  ...extra,
});

test("issueContext: header, meta, body; no comments section without comments", () => {
  expect(issueContext(issue())).toBe(
    [
      "GitHub issue Rutger505/someclaw#12: Sidebar issues",
      "https://github.com/Rutger505/someclaw/issues/12",
      "State: open · Labels: enhancement, ui · Author: @Rutger505 · Opened 2026-11-30 14:05 UTC",
      "",
      "Show issues in the sidebar.",
    ].join("\n"),
  );
});

test("issueContext: comments with author + date, empty body and labels", () => {
  const t = issueContext(issue({
    labels: [],
    body: "  ",
    comments: [
      { author: "a", createdAt: "2026-12-01T08:00:00Z", body: "first\n\nsecond para" },
      { author: "b", createdAt: "bad", body: "" },
    ],
  }));
  expect(t).toContain("Labels: none");
  expect(t).toContain("\n\n(no description)\n\nComments (2):\n\n**@a**, 2026-12-01 08:00 UTC:\nfirst\n\nsecond para\n\n**@b**, bad:\n(empty)");
});

test("withIssue: context, separator, typed text; context alone when nothing typed", () => {
  expect(withIssue(issue(), "  fix this  ")).toBe(`${issueContext(issue())}\n\n---\n\nfix this`);
  expect(withIssue(issue(), " \n")).toBe(issueContext(issue()));
});
