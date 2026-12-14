// Sidebar issues: GET /someclaw/todos (server/todos.ts). Shows the IndexedDB copy first, then the server's. The request
// can take a while (gh, up to 20 s on a refresh), so it registers with away.ts: aborted on leave, retried on back.
// Same for the issue picked as a new conversation's context (GET /someclaw/todos/issue, prefetched on pick) and for
// closing/reopening one (POST there): its answer goes to every useIssue of that issue and to the sidebar list.
// The server also pushes the list over /someclaw/events (`event: todos`, via useVersionReload → todosPushed) whenever it
// changes (rocky's gh writes, its poll); a tab coming back into view loads it again (the server refetches past its TTL).
import { useCallback, useEffect, useRef, useState } from "react";
import { dropIssue, type IssueDetail, type IssueRef, type IssueStateChange, type Todos } from "../../shared/todos";
import { onAway } from "./away";
import { cacheGet, cachePut } from "./cache";
import { useTransient } from "./autodismiss";
import { getToken, HttpError } from "./gateway";

const KEY = "todos";

type TodosListener = (t: Todos) => void;
const pushListeners = new Set<TodosListener>();
/** The list the server pushed over /someclaw/events. */
export function todosPushed(t: Todos) {
  if (!t || !Array.isArray(t.repos) || typeof t.at !== "string") return console.warn("todos: pushed list has an unexpected shape, ignored");
  console.debug(`todos: server pushed ${t.total} issue(s) (${t.at})`);
  for (const f of pushListeners) f(t);
}

export function useTodos() {
  const [todos, setTodos] = useState<Todos | null>(null);
  /** todos is the IndexedDB copy, the server's hasn't arrived yet. */
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<HttpError | Error | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  const fresh = useRef(false);
  /** `at` of the newest server list shown: an older one (a slow load racing a push) doesn't replace it. */
  const shownAt = useRef("");

  const show = useCallback((t: Todos) => {
    if (t.at < shownAt.current) return console.debug(`todos: list from ${t.at} older than the shown one, ignored`);
    shownAt.current = t.at;
    fresh.current = true;
    setTodos(t);
    setStale(false);
    setError(null);
    void cachePut(KEY, t);
  }, []);

  const load = useCallback(async (refresh = false) => {
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    setLoading(true);
    try {
      const res = await fetch(`/someclaw/todos${refresh ? "?refresh=1" : ""}`, { headers: { authorization: `Bearer ${getToken()}` }, signal: c.signal });
      if (!res.ok) throw new HttpError(res.status, `GET /someclaw/todos: ${res.status} ${await res.text()}`);
      show(await res.json());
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
  }, [show]);

  useEffect(() => {
    pushListeners.add(show);
    return () => void pushListeners.delete(show);
  }, [show]);

  // Back in view: load (the server's cache answers, or it refetches past its TTL and pushes to other pages too).
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState !== "visible" || ctrl.current) return;
      console.debug("todos: visible again, loading");
      void load();
    };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, [load]);

  // Closed here: out of the list right away (the server dropped it from its cache too); reopened: reload (server cache
  // cleared, gh search may take a moment to list it again).
  useEffect(
    () =>
      onIssueChanged((d) => {
        if (d.state === "OPEN") return void load();
        setTodos((t) => {
          const next = t && dropIssue(t, d.repo, d.number);
          if (next && next !== t) void cachePut(KEY, next);
          return next;
        });
      }),
    [load],
  );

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

/** `stale`: detail is the IndexedDB copy, the server's hasn't arrived (yet, or the fetch failed: see error). */
export type IssueState = { detail: IssueDetail | null; stale: boolean; error: Error | null; loading: boolean; retry: () => void };

/**
 * Issue details this page already has (IndexedDB copy or server's), so a new useIssue for the same issue renders it on
 * its first frame: the issue slot becomes the thread's first message on send without a loading flash. at: when the
 * server's copy arrived (absent for the IndexedDB one).
 */
const known = new Map<string, { detail: IssueDetail; at?: number }>();
type IssueListener = (d: IssueDetail) => void;
const listeners = new Set<IssueListener>();
const onIssueChanged = (f: IssueListener) => (listeners.add(f), () => void listeners.delete(f));
/** An issue as the server has it now (after a close/reopen): known + IndexedDB copy, every useIssue + list updated. */
function publishIssue(d: IssueDetail) {
  known.set(`${d.repo}#${d.number}`, { detail: d, at: Date.now() });
  void cachePut(`issue:${d.repo}#${d.number}`, d);
  for (const f of listeners) f(d);
}

/** A server copy this young is shown as is on mount, without refetching (the slot → thread switch right after send). */
const FRESH_MS = 60_000;

/**
 * The full issue (body + comments) for `ref`, fetched as soon as it's picked so sending is instant. Shows the copy this
 * page already has, else the cached one (`issue:<repo>#<n>`), right away, swaps in the server's when it arrives and
 * writes that back.
 */
export function useIssue(ref: IssueRef | null): IssueState {
  const key = ref ? `${ref.repo}#${ref.number}` : "";
  const [detail, setDetail] = useState<IssueDetail | null>(() => known.get(key)?.detail ?? null);
  const [stale, setStale] = useState(() => !!known.get(key) && !known.get(key)!.at);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Detail survives a retry (attempt): only a different issue replaces it.
  const shown = useRef("");

  useEffect(() => {
    setError(null);
    const changed = shown.current !== key;
    const have = known.get(key);
    if (changed) {
      shown.current = key;
      setDetail(have?.detail ?? null);
      setStale(!!have && !have.at);
    }
    if (!ref) return void setLoading(false);
    if (changed && have?.at && Date.now() - have.at < FRESH_MS) {
      console.debug(`todos: issue ${key} fetched ${Date.now() - have.at} ms ago, not refetching`);
      return void setLoading(false);
    }
    let live = true;
    let fresh = false;
    if (changed && !have)
      void cacheGet<IssueDetail>(`issue:${key}`).then((d) => {
        if (!live || fresh || !d) return;
        console.debug(`todos: issue ${key} from cache`);
        if (!known.get(key)?.at) known.set(key, { detail: d });
        setDetail(d);
        setStale(true);
      });
    let ctrl: AbortController | null = null;
    let interrupted = false;
    const load = async () => {
      const c = (ctrl = new AbortController());
      setLoading(true);
      try {
        const path = `/someclaw/todos/issue?repo=${encodeURIComponent(ref.repo)}&number=${ref.number}`;
        const res = await fetch(path, { headers: { authorization: `Bearer ${getToken()}` }, signal: c.signal });
        if (!res.ok) throw new HttpError(res.status, `GET ${path}: ${res.status} ${await res.text()}`);
        const d: IssueDetail = await res.json();
        fresh = true;
        known.set(key, { detail: d, at: Date.now() });
        setDetail(d);
        setStale(false);
        setError(null);
        void cachePut(`issue:${key}`, d);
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
      live = false;
      off();
      ctrl?.abort();
    };
  }, [key, attempt]);

  useEffect(
    () =>
      onIssueChanged((d) => {
        if (`${d.repo}#${d.number}` !== shown.current) return;
        setDetail(d);
        setStale(false);
        setError(null);
      }),
    [],
  );

  // ref changed, effect not run yet: the known copy of the new issue, not the old one's (nor a blank frame)
  const own = detail && `${detail.repo}#${detail.number}` === key;
  const have = own ? null : known.get(key);
  const mine = own ? detail : (have?.detail ?? null);
  return { detail: mine, stale: own ? stale : !!have && !have.at, error, loading, retry: () => setAttempt((n) => n + 1) };
}

export type IssueStateAction = {
  /** The change running, null when idle. */
  busy: IssueStateChange["state"] | null;
  error: Error | null;
  change: (state: IssueStateChange["state"], reason?: IssueStateChange["reason"]) => void;
};

/**
 * Close / reopen `ref` (POST /someclaw/todos/issue); the issue as it is afterwards goes out via publishIssue. Leaving
 * the page aborts the request (away.ts; gh may still finish server-side): on back, `retry` refetches the issue so the
 * state shown is the real one.
 */
export function useIssueState(ref: IssueRef, retry: () => void): IssueStateAction {
  const [busy, setBusy] = useState<IssueStateChange["state"] | null>(null);
  const [error, setError] = useTransient<Error>("todos");
  const ctrl = useRef<AbortController | null>(null);
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const key = `${ref.repo}#${ref.number}`;

  useEffect(() => {
    let interrupted = false;
    const off = onAway({
      leave: () => {
        if (!ctrl.current) return;
        interrupted = true;
        ctrl.current.abort();
      },
      back: () => {
        if (interrupted) retryRef.current();
        interrupted = false;
      },
    });
    return () => {
      off();
      ctrl.current?.abort();
    };
  }, []);
  // another issue in the same view: its own state
  useEffect(() => {
    ctrl.current?.abort();
    setBusy(null);
    setError(null);
  }, [key]);

  const change = useCallback(
    async (state: IssueStateChange["state"], reason?: IssueStateChange["reason"]) => {
      if (ctrl.current) return;
      const c = (ctrl.current = new AbortController());
      const body: IssueStateChange = { repo: ref.repo, number: ref.number, state, ...(reason ? { reason } : {}) };
      console.info(`todos: ${state === "closed" ? `closing ${key} as ${reason ?? "completed"}` : `reopening ${key}`}`);
      setBusy(state);
      setError(null);
      try {
        const res = await fetch("/someclaw/todos/issue", {
          method: "POST",
          headers: { authorization: `Bearer ${getToken()}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: c.signal,
        });
        if (!res.ok) throw new HttpError(res.status, `POST /someclaw/todos/issue (${state} ${key}): ${res.status} ${await res.text()}`);
        const d: IssueDetail = await res.json();
        console.info(`todos: ${key} is ${d.state} now`);
        publishIssue(d);
      } catch (e) {
        if (c.signal.aborted) return;
        console.warn(`todos: ${state} ${key} failed:`, e);
        setError(e instanceof Error ? e : new Error(String(e)));
        // A 502 after the change went through (refetch failed): show what the issue really is.
        retryRef.current();
      } finally {
        if (ctrl.current === c) {
          ctrl.current = null;
          setBusy(null);
        }
      }
    },
    [ref.repo, ref.number, key],
  );

  return { busy, error, change: (state, reason) => void change(state, reason) };
}
