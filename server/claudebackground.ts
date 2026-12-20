// Background tasks of a Claude Code query (run_in_background shells, background subagents, monitors). They live in the
// claude process: closing it (idle, restart) kills them, and with them the turn Claude would start when they finish.

/** Idle query without background tasks: closed after this. */
export const IDLE_MS = 5 * 60_000;
/** Idle query with background tasks: kept this long at most (Bash caps run_in_background at 2 h). */
export const BACKGROUND_MAX_MS = 3 * 60 * 60_000;

type Task = { description?: unknown; ambient?: unknown };

/** Descriptions of the live, non-ambient background tasks in a background_tasks_changed message; null for other messages. */
export function liveBackground(m: { type?: unknown; subtype?: unknown; tasks?: unknown }): string[] | null {
  if (m.type !== "system" || m.subtype !== "background_tasks_changed" || !Array.isArray(m.tasks)) return null;
  return (m.tasks as Task[]).filter((t) => !t.ambient).map((t) => (typeof t.description === "string" && t.description ? t.description : "unnamed task"));
}

export function idleDelay(background: number): number {
  return background > 0 ? BACKGROUND_MAX_MS : IDLE_MS;
}

const list = (tasks: string[]) => tasks.map((t) => `"${t}"`).join(", ");

/** Continue prompt after a restart killed the claude process; mentions the background tasks that died with it. */
export function resumePrompt(background: string[] = [], midTurn = true): string {
  if (!midTurn) return `[someclaw restarted and killed your process while background tasks were running: ${list(background)}. They are gone and will not notify you. Check their state and output, rerun what is needed, and continue the task]`;
  const base = "[someclaw restarted mid-turn and killed your process; continue where you left off. Tool calls in progress may or may not have completed: check their effect";
  return background.length ? `${base}. Background tasks were killed too and will not notify you: ${list(background)}; rerun what is needed]` : `${base}]`;
}
