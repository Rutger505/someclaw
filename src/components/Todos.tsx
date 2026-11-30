import { CircleAlert, ExternalLink, ListTodo, PanelLeft, RefreshCw } from "lucide-react";
import { useEffect, useReducer } from "react";
import type { Todo, TodoLabel, TodoRepo } from "../../shared/todos";
import { HttpError } from "../lib/gateway";
import { ago, when } from "../lib/time";
import { useTodos } from "../lib/todos";
import { IconButton } from "./Sidebar";

/** Open GitHub issues across Rutger's repos, grouped per repo (newest activity first). */
export function Todos({ onToggleSidebar }: { onToggleSidebar: () => void }) {
  const { todos, stale, loading, error, refresh } = useTodos();
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const t = setInterval(tick, 60_000); // keep "5m ago" current
    return () => clearInterval(t);
  }, []);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3">
        <IconButton onClick={onToggleSidebar} title="Sidebar (Ctrl+B)">
          <PanelLeft size={18} />
        </IconButton>
        <ListTodo size={18} className="shrink-0 text-muted" />
        <p className="font-medium">Todos</p>
        {todos && <span className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-xs text-fg-2">{todos.total}{todos.truncated ? "+" : ""}</span>}
        {todos && (
          <span className="ml-auto truncate text-xs text-faint" title={`gh search ran ${when(todos.at)}`}>
            {stale ? "cached · " : ""}
            {ago(todos.at)}
          </span>
        )}
        <IconButton onClick={refresh} disabled={loading} title="Refresh (skips the server's 1 min cache)" className={todos ? "" : "ml-auto"}>
          <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
        </IconButton>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-3 py-4 sm:px-6">
          {error && (
            <div className="flex gap-2.5 rounded-xl border border-err/30 bg-err/10 px-3.5 py-2.5">
              <CircleAlert size={16} className="mt-0.5 shrink-0 text-err" />
              <p className="min-w-0 flex-1 font-mono text-xs break-words whitespace-pre-wrap text-err/90">
                {error instanceof HttpError ? "" : "request failed: "}
                {error.message}
              </p>
            </div>
          )}
          {!todos && loading && <p className="px-1 text-sm text-muted">Loading…</p>}
          {todos?.truncated && <p className="px-1 text-xs text-warn">Showing the first {todos.total}: gh search limit reached.</p>}
          {todos && todos.repos.length === 0 && <p className="px-1 text-sm text-muted">No open issues.</p>}
          {todos?.repos.map((r) => <Repo key={r.repo} r={r} />)}
        </div>
      </div>
    </div>
  );
}

function Repo({ r }: { r: TodoRepo }) {
  const [owner, name] = r.repo.split("/");
  return (
    <section className="flex flex-col gap-0.5">
      <a
        href={`https://github.com/${r.repo}/issues`}
        target="_blank"
        rel="noreferrer"
        className="group flex items-center gap-2 px-1 pb-1 text-sm"
      >
        <span className="min-w-0 truncate">
          <span className="text-muted">{owner}/</span>
          <span className="font-medium text-fg group-hover:text-accent-light">{name}</span>
        </span>
        <span className="rounded-md bg-elevated px-1.5 font-mono text-[11px] leading-5 text-fg-2">{r.issues.length}</span>
        <ExternalLink size={12} className="shrink-0 text-faint opacity-0 transition-opacity group-hover:opacity-100" />
      </a>
      {r.issues.map((i) => <Issue key={i.number} i={i} />)}
    </section>
  );
}

function Issue({ i }: { i: Todo }) {
  return (
    <a
      href={i.url}
      target="_blank"
      rel="noreferrer"
      className="flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-md px-2 py-2 text-sm text-fg-2 transition-colors hover:bg-elevated hover:text-fg"
    >
      <span className="shrink-0 font-mono text-xs text-faint">#{i.number}</span>
      <span className="min-w-0 flex-1 basis-48 break-words">{i.title}</span>
      <span className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
        {i.labels.map((l) => <Label key={l.name} l={l} />)}
        {i.assignees.length > 0 && <span className="text-[11px] text-faint" title={`assigned: ${i.assignees.join(", ")}`}>@{i.assignees.join(", @")}</span>}
        <span className="text-xs whitespace-nowrap text-faint" title={new Date(i.updatedAt).toLocaleString()}>
          {ago(i.updatedAt)}
        </span>
      </span>
    </a>
  );
}

/** Neutral chip; GitHub's label color only as a dot (it's picked for GitHub's themes, as text it can vanish on ours). */
function Label({ l }: { l: TodoLabel }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-line-strong px-1.5 text-[11px] leading-4 text-fg-2">
      {l.color && <span style={{ "--label": `#${l.color}` } as React.CSSProperties} className="size-2 rounded-full bg-(--label)" />}
      {l.name}
    </span>
  );
}
