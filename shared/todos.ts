import { splitAttachments, withAttachments } from "./attachments";

// GET /someclaw/todos: open GitHub issues across Rutger's repos (server/todos.ts), grouped per repo, shown in the sidebar.
export type TodoLabel = { name: string; /** hex without '#', from GitHub */ color: string };

export type Todo = {
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  labels: TodoLabel[];
  assignees: string[];
};

/** Issues newest updated first; repos sorted by their newest issue. */
export type TodoRepo = { repo: string; updatedAt: string; issues: Todo[] };

export type Todos = {
  /** When gh was run (ISO). */
  at: string;
  total: number;
  /** total hit the search limit: there may be more. */
  truncated: boolean;
  repos: TodoRepo[];
};

/** An issue picked in the sidebar: attached to a new conversation as context. */
export type IssueRef = { repo: string; number: number; title: string; url: string };

/** GET /someclaw/todos/issue?repo=&number=: the full issue (gh issue view). */
export type IssueDetail = {
  repo: string;
  number: number;
  title: string;
  url: string;
  /** OPEN / CLOSED (MERGED for a PR number) as gh reports it. */
  state: string;
  /** COMPLETED / NOT_PLANNED / REOPENED / DUPLICATE or ""; absent in copies cached before it existed. */
  stateReason?: string;
  labels: TodoLabel[];
  assignees: string[];
  author: string;
  createdAt: string;
  body: string;
  comments: { author: string; createdAt: string; body: string }[];
};

/** The list without `repo#number` (repos left empty disappear, total drops), after a close (server cache, sidebar). */
export function dropIssue(t: Todos, repo: string, number: number): Todos {
  const r = t.repos.find((x) => x.repo === repo);
  if (!r?.issues.some((i) => i.number === number)) return t;
  const repos = t.repos.map((x) => (x === r ? { ...x, issues: x.issues.filter((i) => i.number !== number) } : x)).filter((x) => x.issues.length);
  return { ...t, total: t.total - 1, repos };
}

/** POST /someclaw/todos/issue: close (reason defaults to completed) or reopen; answers with the IssueDetail after it. */
export type IssueStateChange = { repo: string; number: number; state: "closed" | "open"; reason?: "completed" | "not planned" };

/** ISO → "2026-11-30 14:05 UTC": the same in every browser and in tests. */
const utc = (iso: string) => (Number.isNaN(Date.parse(iso)) ? iso || "?" : new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC");

/** Markdown block a new conversation's first message starts with; what Rutger typed follows after `---`. */
export function issueContext(i: IssueDetail): string {
  const lines = [
    `GitHub issue ${i.repo}#${i.number}: ${i.title}`,
    i.url,
    `State: ${i.state.toLowerCase()} · Labels: ${i.labels.length ? i.labels.map((l) => l.name).join(", ") : "none"} · Author: @${i.author} · Opened ${utc(i.createdAt)}`,
    "",
    i.body.trim() || "(no description)",
  ];
  if (i.comments.length) {
    lines.push("", `Comments (${i.comments.length}):`);
    for (const c of i.comments) lines.push("", `**@${c.author}**, ${utc(c.createdAt)}:`, c.body.trim() || "(empty)");
  }
  return lines.join("\n");
}

// ---------- issue block ----------
// A conversation started from an issue sends issueContext() wrapped in <issue …>…</issue> before what Rutger typed (after
// the attachment marker lines, which always lead), so the model reads it all while the UI strips the block and shows a
// "repo#n title" chip.

/** The issue a user message carries (attributes of its <issue> block) + the markdown sent along. */
export type IssueMark = { repo: string; number: number; title: string; url: string; context: string };

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unattr = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const issueUrl = (repo: string, number: number) => `https://github.com/${repo}/issues/${number}`;

const ISSUE_RE = /^<issue repo="([^"]*)" number="(\d+)" title="([^"]*)">\n([\s\S]*?)\n<\/issue>(?:\n\n|\n?$)/;

/** First message's text of a conversation started from an issue: the <issue> block, then what was typed. */
export function withIssue(i: IssueDetail, text: string): string {
  // A literal </issue> line in the body would end the block early.
  const context = issueContext(i).replace(/<\/issue>/g, "<\\/issue>");
  const block = `<issue repo="${attr(i.repo)}" number="${i.number}" title="${attr(i.title)}">\n${context}\n</issue>`;
  return text.trim() ? `${block}\n\n${text.trim()}` : block;
}

/** Leading <issue> block → its issue + the rest of the message; no block: the text as is. */
export function parseIssueBlock(content: string): { text: string; issue?: IssueMark } {
  const m = ISSUE_RE.exec(content);
  if (!m) return { text: content };
  const repo = unattr(m[1]!);
  const number = Number(m[2]);
  return { text: content.slice(m[0].length), issue: { repo, number, title: unattr(m[3]!), url: issueUrl(repo, number), context: m[4]!.replace(/<\\\/issue>/g, "</issue>") } };
}

/** parseIssueBlock on a whole user message: the block sits after its leading attachment markers, which stay. */
export function parseIssueMessage(content: string): { text: string; issue?: IssueMark } {
  const { files, text } = splitAttachments(content);
  const { text: rest, issue } = parseIssueBlock(text);
  return issue ? { text: withAttachments(rest, files), issue } : { text: content };
}

/** The issue a conversation was started from: the <issue> block of its first user message. */
export function messageIssue(content: string): IssueRef | null {
  const { issue } = parseIssueMessage(content);
  return issue ? { repo: issue.repo, number: issue.number, title: issue.title, url: issue.url } : null;
}

/** User message for previews, titles and search: the block becomes one "repo#n title" line. */
export function issueSummary(content: string): string {
  const { files, text } = splitAttachments(content);
  const { text: rest, issue } = parseIssueBlock(text);
  if (!issue) return content;
  return withAttachments([`${issue.repo}#${issue.number} ${issue.title}`, rest].filter((x) => x.trim()).join("\n"), files);
}
