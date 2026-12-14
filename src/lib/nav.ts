// What the main pane shows: the open conversation (route, in the URL hash; null = the new-conversation slot), the issue
// picked as the new conversation's context (only on the slot) and the conversation whose issue panel is open.
// One reducer so "new conversation" resets all of it: route alone is already null on the issue slot, so a plain
// route change left the picked issue's page up.
import type { IssueRef } from "../../shared/todos";

export type Nav = { route: string | null; issue: IssueRef | null; issueView: string | null };

export type NavAction =
  /** A conversation (null: the slot, keeping a picked issue); also back/forward and hash changes. */
  | { type: "open"; id: string | null }
  /** New-conversation button / shortcut: a blank slot, no issue page, no issue panel. */
  | { type: "new" }
  /** Sidebar issue: the slot with that issue as context. */
  | { type: "issue"; ref: IssueRef }
  | { type: "issue-remove" }
  /** Issue panel of conversation `id` (null: closed). */
  | { type: "issue-view"; id: string | null }
  /** First message sent from the slot `id`: it becomes that conversation. */
  | { type: "sent"; id: string }
  /** A conversation got archived: leave it when it's the open one (it's gone from the sidebar). */
  | { type: "archived"; id: string };

/**
 * External thread id → someclaw's conversation id (the gateway `session_id`, a bare uuid). Agents take ids from
 * `sessions_current`, which returns the full gateway session key `gw_<uuid>`; opened as-is that's a second conversation
 * (duplicate sidebar row, broker state under the bogus id). Strips one leading `gw_`; channel ids (`whatsapp_…`) pass.
 */
export const normalizeThreadId = (id: string): string => (id.startsWith("gw_") ? id.slice(3) : id);

/** Conversation id from a URL hash (`#<id>`, `#gw_<id>`); null: no hash, the new-conversation slot. */
export const routeFromHash = (hash: string): string | null => normalizeThreadId(decodeURIComponent(hash.replace(/^#/, ""))) || null;

export const initialNav = (route: string | null): Nav => ({ route, issue: null, issueView: null });

export function nav(s: Nav, a: NavAction): Nav {
  switch (a.type) {
    case "open": {
      // A picked issue only lives on the slot.
      const issue = a.id ? null : s.issue;
      return a.id === s.route && issue === s.issue ? s : { ...s, route: a.id, issue };
    }
    case "new":
      return s.route === null && !s.issue && !s.issueView ? s : initialNav(null);
    case "issue":
      return { ...s, route: null, issue: a.ref };
    case "issue-remove":
      return s.issue ? { ...s, issue: null } : s;
    case "issue-view":
      return s.issueView === a.id ? s : { ...s, issueView: a.id };
    case "sent":
      return s.route ? s : { ...s, route: a.id, issue: null };
    case "archived":
      return s.route === a.id ? initialNav(null) : s;
  }
}
