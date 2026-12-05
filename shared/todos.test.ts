import { expect, test } from "bun:test";
import { withAttachments } from "./attachments";
import { issueContext, issueSummary, messageIssue, parseIssueBlock, parseIssueMessage, withIssue, type IssueDetail } from "./todos";

const issue = (extra: Partial<IssueDetail> = {}): IssueDetail => ({
  repo: "Rutger505/someclaw",
  number: 12,
  title: "Sidebar issues",
  url: "https://github.com/Rutger505/someclaw/issues/12",
  state: "OPEN",
  labels: [{ name: "enhancement", color: "a2eeef" }, { name: "ui", color: "" }],
  assignees: [],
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

test("withIssue: <issue> block, blank line, typed text; block alone when nothing typed", () => {
  const block = `<issue repo="Rutger505/someclaw" number="12" title="Sidebar issues">\n${issueContext(issue())}\n</issue>`;
  expect(withIssue(issue(), "  fix this  ")).toBe(`${block}\n\nfix this`);
  expect(withIssue(issue(), " \n")).toBe(block);
});

test("parseIssueBlock: round trip, attribute escaping, literal </issue> in the body", () => {
  const i = issue({ title: 'Quote " & <b>', body: "a\n</issue>\nb" });
  const { text, issue: m } = parseIssueBlock(withIssue(i, "fix it\n\nplease"));
  expect(text).toBe("fix it\n\nplease");
  expect(m).toEqual({ repo: "Rutger505/someclaw", number: 12, title: 'Quote " & <b>', url: "https://github.com/Rutger505/someclaw/issues/12", context: issueContext(i) });
  expect(parseIssueBlock(withIssue(i, "")).text).toBe("");
  expect(parseIssueBlock(withIssue(i, "")).issue?.number).toBe(12);
});

test("parseIssueBlock: only a leading block counts", () => {
  expect(parseIssueBlock("hi")).toEqual({ text: "hi" });
  const later = `see:\n${withIssue(issue(), "x")}`;
  expect(parseIssueBlock(later)).toEqual({ text: later });
  expect(parseIssueBlock('<issue repo="a/b" number="1" title="t">\nunclosed')).toEqual({ text: '<issue repo="a/b" number="1" title="t">\nunclosed' });
});

test("parseIssueMessage: block after leading attachment markers, markers kept", () => {
  const sent = withAttachments(withIssue(issue(), "look"), [{ name: "x.png", path: "/tmp/x.png", image: true }, { name: "a.txt", path: "/tmp/a.txt", image: false }]);
  expect(parseIssueMessage(sent)).toEqual({ text: "[IMAGE:/tmp/x.png]\n[Document: a.txt] /tmp/a.txt\nlook", issue: parseIssueBlock(withIssue(issue(), "")).issue });
  expect(parseIssueMessage("[IMAGE:/tmp/x.png]\nhi")).toEqual({ text: "[IMAGE:/tmp/x.png]\nhi" });
  expect(issueSummary(sent)).toBe("[IMAGE:/tmp/x.png]\n[Document: a.txt] /tmp/a.txt\nRutger505/someclaw#12 Sidebar issues\nlook");
});

test("issueSummary: block becomes one line before the typed text", () => {
  expect(issueSummary(withIssue(issue(), "fix this"))).toBe("Rutger505/someclaw#12 Sidebar issues\nfix this");
  expect(issueSummary(withIssue(issue(), ""))).toBe("Rutger505/someclaw#12 Sidebar issues");
  expect(issueSummary("plain")).toBe("plain");
});

test("messageIssue: the ref of a message's <issue> block (after attachment markers), null without one", () => {
  const i = issue();
  expect(messageIssue(withAttachments(withIssue(i, "go"), [{ name: "a.png", path: "/tmp/a.png", image: true }]))).toEqual({ repo: i.repo, number: i.number, title: i.title, url: `https://github.com/${i.repo}/issues/${i.number}` });
  expect(messageIssue("just text")).toBeNull();
});
