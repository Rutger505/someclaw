import type { Conversation } from "../../shared/protocol";
import type { IssueRef, Todo, Todos } from "../../shared/todos";

/** Something to see: running, failed, queued (outbox), scheduled or unread. Same check as the Row status icon (minus channel). */
export const needsAttention = (c: Conversation) => c.status !== "idle" || c.unread || !!c.outbox || c.scheduled.length > 0;

/** One issue line in the sidebar. `todo`: open issue from the todos list; null: not in it (closed, or the list isn't
 * loaded), shown only because conversations were started from it. `k`: Ctrl+Shift+k (listed issues 1-9). */
export type IssueEntry = { ref: IssueRef; todo: Todo | null; k: number | null; threads: Conversation[] };
export type IssueRepo = { repo: string; issues: IssueEntry[] };

const issueKey = (repo: string, number: number) => `${repo}#${number}`;

/**
 * Sidebar sections in display order: `active`, the Issues section (`issues`, with each issue's non-archived conversations
 * under it, `threads` = those in that order), `surfaced`, Archived (`archived`). Conversations started from an issue never
 * show in `active`; archived ones follow the archive like any other. `surfaced`: archived but needs attention, shown right
 * above the Archived section (still archived, no Ctrl+N number); drops back into `archived` once idle + read.
 * `numbered`: Ctrl+1-9 targets, active first, then the issue conversations.
 */
export function groups(list: Conversation[] | null, todos: Todos | null = null) {
  const active: Conversation[] = [];
  const surfaced: Conversation[] = [];
  const archived: Conversation[] = [];
  const byIssue = new Map<string, Conversation[]>();
  const refs = new Map<string, IssueRef>();
  for (const c of list ?? []) {
    // ?.: IndexedDB cache from before conversations carried their issue
    if (c.issue && !c.archived) {
      const key = issueKey(c.issue.repo, c.issue.number);
      byIssue.set(key, [...(byIssue.get(key) ?? []), c]);
      refs.set(key, c.issue);
    } else (!c.archived ? active : needsAttention(c) ? surfaced : archived).push(c);
  }

  // Listed issues in todos order; issues that only have conversations go after them, in their repo (or a new one).
  const repos = new Map<string, IssueEntry[]>();
  for (const r of todos?.repos ?? [])
    repos.set(
      r.repo,
      r.issues.map((i) => {
        const key = issueKey(r.repo, i.number);
        refs.delete(key);
        return { ref: { repo: r.repo, number: i.number, title: i.title, url: i.url }, todo: i, k: null, threads: byIssue.get(key) ?? [] };
      }),
    );
  for (const [key, ref] of refs) {
    const entries = repos.get(ref.repo) ?? [];
    entries.push({ ref, todo: null, k: null, threads: byIssue.get(key)! });
    repos.set(ref.repo, entries);
  }
  // Busiest first: repos by active-thread count, issues within a repo too; stable sort keeps the todos order on ties.
  const busy = (e: IssueEntry) => e.threads.filter(needsAttention).length;
  const repoBusy = (r: IssueRepo) => r.issues.reduce((n, e) => n + busy(e), 0);
  const issues: IssueRepo[] = [...repos]
    .map(([repo, list]) => ({ repo, issues: [...list].sort((a, b) => busy(b) - busy(a)) }))
    .sort((a, b) => repoBusy(b) - repoBusy(a));
  // Ctrl+Shift+1-9 follow the displayed order (listed issues only)
  let k = 0;
  for (const r of issues) for (const e of r.issues) if (e.todo) e.k = ++k <= 9 ? k : null;
  const threads = issues.flatMap((r) => r.issues.flatMap((i) => i.threads));
  return { active, issues, threads, surfaced, archived, numbered: [...active, ...threads].slice(0, 9) };
}
