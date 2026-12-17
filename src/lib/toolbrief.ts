// One-line summary of a tool call's args, next to its name in tool groups. ZeroClaw tools (shell, file_read, ...) use
// the generic fields; Claude Code tools (claude engine) get their own.

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function generic(a: Record<string, unknown>, args: unknown) {
  const main = a.command ?? a.path ?? a.pattern ?? a.query ?? a.url ?? a.prompt;
  return typeof main === "string" ? main : JSON.stringify(args);
}

export function brief(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return JSON.stringify(args) ?? "";
  const a = args as Record<string, unknown>;
  const path = str(a.file_path) ?? str(a.notebook_path) ?? str(a.path);
  const where = (s: string) => (str(a.path) ? `${s} in ${a.path}` : s);
  switch (name) {
    case "Bash":
      return str(a.description) ?? str(a.command) ?? generic(a, args);
    case "Read": {
      if (!path) break;
      const offset = num(a.offset);
      const limit = num(a.limit);
      if (offset === undefined && limit === undefined) return path;
      const from = offset ?? 1;
      return limit === undefined ? `${path}:${from}-` : `${path}:${from}-${from + limit - 1}`;
    }
    case "Write":
    case "Edit":
    case "NotebookEdit":
      return path ?? generic(a, args);
    case "MultiEdit": {
      if (!path) break;
      const n = Array.isArray(a.edits) ? a.edits.length : 0;
      return n ? `${path} · ${n} edit${n === 1 ? "" : "s"}` : path;
    }
    case "Grep":
      if (str(a.pattern)) return where(str(a.glob) ? `${a.pattern} (${a.glob})` : String(a.pattern));
      break;
    case "Glob":
      if (str(a.pattern)) return where(String(a.pattern));
      break;
    case "WebFetch":
      return str(a.url) ?? generic(a, args);
    case "WebSearch":
      return str(a.query) ?? generic(a, args);
    case "Skill":
      if (str(a.skill)) return str(a.args) ? `${a.skill} ${a.args}` : String(a.skill);
      break;
    case "Agent":
    case "Task": {
      const d = str(a.description);
      if (d) return str(a.subagent_type) ? `${a.subagent_type}: ${d}` : d;
      break;
    }
    case "TodoWrite":
      if (Array.isArray(a.todos)) {
        const done = a.todos.filter((t) => (t as { status?: unknown } | null)?.status === "completed").length;
        return `${a.todos.length} todo${a.todos.length === 1 ? "" : "s"} · ${done} done`;
      }
      break;
    case "AskUserQuestion":
      if (Array.isArray(a.questions)) {
        const q = str((a.questions[0] as { question?: unknown } | undefined)?.question);
        if (q) return a.questions.length > 1 ? `${q} (+${a.questions.length - 1})` : q;
      }
      break;
  }
  return generic(a, args);
}
