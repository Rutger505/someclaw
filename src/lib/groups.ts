import type { Conversation } from "../../shared/protocol";

/** Something to see: running, failed, rate limited/queued, scheduled or unread. Same check as the Row status icon (minus channel). */
export const needsAttention = (c: Conversation) => c.status !== "idle" || c.unread || !!c.outbox || c.scheduled.length > 0;

/**
 * Sidebar sections in display order. `surfaced`: archived but needs attention, shown right above the Archived section
 * (still archived, no Ctrl+N number); drops back into `archived` once idle + read.
 */
export function groups(list: Conversation[] | null) {
  const active: Conversation[] = [];
  const surfaced: Conversation[] = [];
  const archived: Conversation[] = [];
  for (const c of list ?? []) (!c.archived ? active : needsAttention(c) ? surfaced : archived).push(c);
  return { active, surfaced, archived };
}
