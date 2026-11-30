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
  labels: string[];
  author: string;
  createdAt: string;
  body: string;
  comments: { author: string; createdAt: string; body: string }[];
};

/** ISO → "2026-11-30 14:05 UTC": the same in every browser and in tests. */
const utc = (iso: string) => (Number.isNaN(Date.parse(iso)) ? iso || "?" : new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC");

/** Markdown block a new conversation's first message starts with; what Rutger typed follows after `---`. */
export function issueContext(i: IssueDetail): string {
  const lines = [
    `GitHub issue ${i.repo}#${i.number}: ${i.title}`,
    i.url,
    `State: ${i.state.toLowerCase()} · Labels: ${i.labels.length ? i.labels.join(", ") : "none"} · Author: @${i.author} · Opened ${utc(i.createdAt)}`,
    "",
    i.body.trim() || "(no description)",
  ];
  if (i.comments.length) {
    lines.push("", `Comments (${i.comments.length}):`);
    for (const c of i.comments) lines.push("", `**@${c.author}**, ${utc(c.createdAt)}:`, c.body.trim() || "(empty)");
  }
  return lines.join("\n");
}

/** First message of a conversation started from an issue. */
export const withIssue = (i: IssueDetail, text: string) => (text.trim() ? `${issueContext(i)}\n\n---\n\n${text.trim()}` : issueContext(i));
