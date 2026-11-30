// Todos view data: GET /someclaw/todos (server/todos.ts). Shows the IndexedDB copy first, then the server's. The request
// can take a while (gh, up to 20 s on a refresh), so it registers with away.ts: aborted on leave, retried on back.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Todos } from "../../shared/todos";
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

  return { todos, stale, loading, error, refresh: () => load(true) };
}
