// Sidebar issues: GET /someclaw/todos (server/todos.ts). Shows the IndexedDB copy first, then the server's. The request
// can take a while (gh, up to 20 s on a refresh), so it registers with away.ts: aborted on leave, retried on back.
// Same for the issue picked as a new conversation's context (GET /someclaw/todos/issue, prefetched on pick).
import { useCallback, useEffect, useRef, useState } from "react";
import type { IssueDetail, IssueRef, Todo, Todos } from "../../shared/todos";
import { onAway } from "./away";
import { cacheGet, cachePut } from "./cache";
import { getToken, HttpError } from "./gateway";

const KEY = "todos";

export function useTodos() {
  const [todos, setTodos] = useState<Todos | null>(null);
  /** todos is the IndexedDB copy, the server's hasn't arrived yet. */
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<HttpError | Error | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  const fresh = useRef(false);

  const load = useCallback(async (refresh = false) => {
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    setLoading(true);
    try {
      const res = await fetch(`/someclaw/todos${refresh ? "?refresh=1" : ""}`, { headers: { authorization: `Bearer ${getToken()}` }, signal: c.signal });
      if (!res.ok) throw new HttpError(res.status, `GET /someclaw/todos: ${res.status} ${await res.text()}`);
      const t: Todos = await res.json();
      fresh.current = true;
      setTodos(t);
      setStale(false);
      setError(null);
      void cachePut(KEY, t);
    } catch (e) {
      if (c.signal.aborted) return; // left the page or a newer load: that one reports
      console.warn("todos: load failed:", e);
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      if (ctrl.current === c) {
        ctrl.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    let live = true;
    void cacheGet<Todos>(KEY).then((t) => {
      if (!live || !t || fresh.current) return;
      setTodos(t);
      setStale(true);
    });
    void load();
    let interrupted = false;
    const off = onAway({
      leave: () => {
        if (!ctrl.current) return;
        interrupted = true;
        ctrl.current.abort();
      },
      back: () => {
        if (interrupted) void load();
        interrupted = false;
      },
    });
    return () => {
      live = false;
      off();
      ctrl.current?.abort();
    };
  }, [load]);

  // No-op while a load runs (button is disabled then; the shortcut must not abort it and start over).
  const refresh = useCallback(() => {
    if (ctrl.current) {
      console.debug("todos: refresh skipped, load already running");
      return;
    }
    console.info("todos: refresh (skipping server cache)");
    void load(true);
  }, [load]);

  return { todos, stale, loading, error, refresh };
}

/** Issues in sidebar order (repos newest activity first, then their issues): position i is Ctrl+Shift+(i+1). */
export const flatIssues = (t: Todos | null): (Todo & { repo: string })[] => t?.repos.flatMap((r) => r.issues.map((i) => ({ ...i, repo: r.repo }))) ?? [];

export type IssueState = { detail: IssueDetail | null; error: Error | null; loading: boolean; retry: () => void };

/** The full issue (body + comments) for `ref`, fetched as soon as it's picked so sending is instant. */
export function useIssue(ref: IssueRef | null): IssueState {
  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const key = ref ? `${ref.repo}#${ref.number}` : "";

  useEffect(() => {
    setDetail(null);
    setError(null);
    if (!ref) return void setLoading(false);
    let ctrl: AbortController | null = null;
    let interrupted = false;
    const load = async () => {
      const c = (ctrl = new AbortController());
      setLoading(true);
      try {
        const path = `/someclaw/todos/issue?repo=${encodeURIComponent(ref.repo)}&number=${ref.number}`;
        const res = await fetch(path, { headers: { authorization: `Bearer ${getToken()}` }, signal: c.signal });
        if (!res.ok) throw new HttpError(res.status, `GET ${path}: ${res.status} ${await res.text()}`);
        setDetail(await res.json());
        setError(null);
      } catch (e) {
        if (c.signal.aborted) return;
        console.warn(`todos: issue ${key} load failed:`, e);
        setError(e instanceof Error ? e : new Error(String(e)));
      } finally {
        if (ctrl === c) {
          ctrl = null;
          setLoading(false);
        }
      }
    };
    void load();
    const off = onAway({
      leave: () => {
        if (!ctrl) return;
        interrupted = true;
        ctrl.abort();
      },
      back: () => {
        if (interrupted) void load();
        interrupted = false;
      },
    });
    return () => {
      off();
      ctrl?.abort();
    };
  }, [key, attempt]);

  return { detail: detail && `${detail.repo}#${detail.number}` === key ? detail : null, error, loading, retry: () => setAttempt((n) => n + 1) };
}
