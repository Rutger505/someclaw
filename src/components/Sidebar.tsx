import { Archive, ArchiveRestore, Bell, BellOff, CalendarClock, ChevronRight, ListOrdered, CircleAlert, CircleCheck, CircleHelp, Clock, ExternalLink, Keyboard, Loader, MessageCircle, Plus, RefreshCw, Search as SearchIcon, SquareTerminal, X } from "lucide-react";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useReducer, useRef, useState } from "react";
import type { Conversation, Limits, SearchHit, Usage } from "../../shared/protocol";
import type { IssueRef } from "../../shared/todos";
import { DASHBOARD_URL } from "../App";
import type { Link, Search } from "../lib/broker";
import { HttpError } from "../lib/gateway";
import { groups, needsAttention, type IssueRepo } from "../lib/groups";
import { useNotifyPref } from "../lib/notify";
import { ago, until, when } from "../lib/time";
import type { useTodos } from "../lib/todos";

// Real links so Ctrl/Cmd/Shift/middle-click open a new tab/window natively; a plain click stays in-app.
const inApp = (fn: () => void) => (e: React.MouseEvent) => {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  fn();
};

export const convTitle = (c: Conversation) => c.name ?? c.preview ?? (c.channel ? c.channel : "New conversation");

/** Status as distinct shapes, not just colors: waiting on an answer (ask_user) = question mark, working = spinner, parked = clock, failed = alert, new reply = solid
 * dot, messages after this turn = numbered list (red: outbox paused), scheduled = calendar clock. `compact` (chat header):
 * no times next to the clocks. */
export function StatusIcon({ c, compact = false }: { c: Pick<Conversation, "status" | "unread" | "parked" | "error" | "outbox" | "scheduled" | "question">; compact?: boolean }) {
  const out = c.outbox?.items.length ?? 0;
  const next = c.scheduled[0];
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {c.outbox && (
        <span
          title={c.outbox.held ? `outbox paused (${out} message(s)): ${c.outbox.held}` : `${out} more message(s), one turn each after this one`}
          className={`flex items-center gap-0.5 rounded px-1 font-mono text-[10px] leading-4 ${c.outbox!.held ? "bg-err/10 text-err" : "bg-elevated text-fg-2"}`}
        >
          <ListOrdered size={11} />
          {out}
        </span>
      )}
      {next && (
        <span
          title={c.scheduled.map((s) => `${s.label ? `scheduled for the ${s.label.toLowerCase()} reset` : "scheduled"}, ${when(s.at)} (${until(s.at)})`).join("\n")}
          className="flex items-center gap-1 rounded bg-elevated px-1 font-mono text-[10px] leading-4 text-muted"
        >
          <CalendarClock size={11} />
          {!compact && when(next.at)}
          {c.scheduled.length > 1 && <span className="rounded-sm bg-line-strong px-0.5 text-fg">{c.scheduled.length}</span>}
        </span>
      )}
      {c.status === "running" && c.parked && (
        <span
          title={`waiting for ${c.parked.provider} reset, resumes ${when(c.parked.resume_at)} (${until(c.parked.resume_at)}), wait ${c.parked.park}/${c.parked.max_parks}`}
          className="flex items-center gap-1 rounded bg-info/10 px-1 font-mono text-[10px] leading-4 text-info"
        >
          <Clock size={11} />
          {!compact && when(c.parked.resume_at)}
        </span>
      )}
      {c.status === "running" && c.question && (
        <span
          title={`rocky asks: ${c.question.question}\nwaiting until ${when(c.question.deadline)}`}
          className="flex items-center gap-0.5 rounded bg-accent-glow px-1 font-mono text-[10px] leading-4 text-accent ring-1 ring-accent-dim"
        >
          <CircleHelp size={11} className="animate-pulse" />
          {!compact && "asks"}
        </span>
      )}
      {c.status === "running" && !c.parked && !c.question && (
        <span title="rocky is working">
          <Loader size={13} className="animate-spin text-warn" />
        </span>
      )}
      {c.status === "error" && (
        <span title={`turn failed: ${c.error ?? "error"}`}>
          <CircleAlert size={13} className="text-err" />
        </span>
      )}
      {c.unread && <span title="new reply" className="size-2 rounded-full bg-accent shadow-[0_0_8px] shadow-accent/60" />}
    </span>
  );
}

/** Search box handle: Ctrl+K opens + focuses it. */
export type SidebarHandle = { search: () => void };

type Props = {
  usage: Usage | null;
  limits: Limits | null;
  found: Search | null;
  onSearch: (q: string) => void;
  /** Opens a conversation scrolled to history[at] (a search hit). */
  onJump: (id: string, at: number) => void;
  list: Conversation[] | null;
  listError: string | null;
  link: Link;
  openId: string;
  onOpen: (id: string) => void;
  onNew: () => void;
  onArchive: (id: string, archived: boolean) => void;
  onHelp: () => void;
  todos: ReturnType<typeof useTodos>;
  /** Issue attached to the open new conversation (highlighted). */
  issueOpen: IssueRef | null;
  onIssue: (ref: IssueRef) => void;
};

export const Sidebar = forwardRef<SidebarHandle, Props>(function Sidebar({ usage, limits, found, onSearch, onJump, list, listError, link, openId, onOpen, onNew, onArchive, onHelp, todos, issueOpen, onIssue }, ref) {
  const [showArchived, setShowArchived] = useState(false);
  const [q, setQ] = useState("");
  // Search box hidden until Ctrl+K or the Search button; autoFocus focuses it on open.
  const [searchOpen, setSearchOpen] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  const focusSearch = () => (searchOpen ? (box.current?.focus(), box.current?.select()) : setSearchOpen(true));
  const closeSearch = () => (query(""), setSearchOpen(false));
  useImperativeHandle(ref, () => ({ search: focusSearch }));
  const { active, issues, surfaced, archived, numbered } = groups(list, todos.todos);
  const num = (c: Conversation) => {
    const i = numbered.indexOf(c);
    return i < 0 ? null : i + 1;
  };
  const query = (v: string) => (setQ(v), onSearch(v));
  const searching = q.trim().length > 0;
  const matches = useMemo(() => (searching ? searchList(list ?? [], q, found) : []), [list, q, found, searching]);

  return (
    <nav className="flex h-full w-68 shrink-0 flex-col border-r border-line bg-surface">
      <div className="flex h-14 items-center gap-2.5 px-4">
        <img src="/rocky-192.png" alt="" className="size-7 rounded-md ring-1 ring-accent-dim" />
        <span className="font-semibold tracking-tight">Rocky</span>
        <span
          title={`broker ${link}`}
          className={`ml-auto size-1.5 rounded-full ${link === "open" ? "bg-ok" : link === "connecting" ? "animate-pulse bg-warn" : "bg-err"}`}
        />
      </div>

      <div className="flex gap-1 px-3 pb-2">
        <button
          // mousedown would blur an empty box (closing it) before the click toggles it.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => (searchOpen ? closeSearch() : focusSearch())}
          title="Search conversations (Ctrl+K)"
          aria-expanded={searchOpen}
          className="flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-line-strong px-2 text-[13px] text-fg-2 transition-colors hover:border-accent-dim hover:bg-accent-glow hover:text-accent-light"
        >
          <SearchIcon size={16} className="shrink-0" />
          <span className="truncate">Search</span>
        </button>
        <a
          href={location.pathname}
          onClick={inApp(onNew)}
          title="New conversation (Ctrl+O)"
          className="flex h-9 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-line-strong px-2 text-[13px] text-fg-2 transition-colors hover:border-accent-dim hover:bg-accent-glow hover:text-accent-light"
        >
          <Plus size={16} className="shrink-0" />
          <span className="truncate">New conversation</span>
        </a>
      </div>

      {searchOpen && (
      <div className="px-3 pb-2">
        <div className="flex h-8 origin-top items-center gap-2 rounded-md bg-input px-2.5 ring-1 ring-line transition-[opacity,scale] duration-150 ease-out focus-within:ring-accent-dim motion-reduce:transition-none starting:scale-y-75 starting:opacity-0">
          <SearchIcon size={14} className="shrink-0 text-muted" />
          <input
            ref={box}
            autoFocus
            value={q}
            onChange={(e) => query(e.target.value)}
            onBlur={() => !q.trim() && closeSearch()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                if (q) query("");
                else closeSearch();
              } else if (e.key === "Enter" && matches[0]) {
                const m = matches[0];
                if (m.hits[0]) onJump(m.c.id, m.hits[0].at);
                else onOpen(m.c.id);
              }
            }}
            placeholder="Search titles + messages"
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-faint"
          />
          {q && (
            <button onMouseDown={(e) => e.preventDefault()} onClick={() => (query(""), box.current?.focus())} title="Clear (Esc)" className="text-muted hover:text-fg">
              <X size={14} />
            </button>
          )}
        </div>
      </div>
      )}

      <div className="flex-1 overflow-y-auto px-3 pb-3">
        {listError && <p className="mb-2 rounded-md bg-err/10 px-2.5 py-2 font-mono text-xs break-words text-err">{listError}</p>}
        {list === null && !listError && <p className="px-2.5 py-1.5 text-sm text-muted">Loading…</p>}
        {searching ? (
          <Results q={q} found={found} matches={matches} openId={openId} onOpen={onOpen} onJump={onJump} />
        ) : (
        <>
        <div className="flex flex-col gap-0.5">
          {active.map((c) => (
            <Row key={c.id} c={c} n={num(c)} open={c.id === openId} onOpen={onOpen} onArchive={onArchive} />
          ))}
        </div>
        <Issues todos={todos} issues={issues} open={issueOpen} onIssue={onIssue} thread={(c) => <Row key={c.id} c={c} n={num(c)} open={c.id === openId} onOpen={onOpen} onArchive={onArchive} />} />
        {surfaced.length > 0 && (
          <div className="mt-4 flex flex-col gap-0.5">
            {surfaced.map((c) => (
              <Row key={c.id} c={c} n={null} open={c.id === openId} onOpen={onOpen} onArchive={onArchive} />
            ))}
          </div>
        )}
        {archived.length > 0 && (
          <>
            <button
              onClick={() => setShowArchived((x) => !x)}
              className="mt-4 mb-1 flex w-full items-center gap-1 px-2.5 text-xs font-medium text-muted transition-colors hover:text-fg-2"
            >
              <ChevronRight size={14} className={`transition-transform duration-150 ${showArchived ? "rotate-90" : ""}`} />
              Archived
              <span className="ml-auto text-faint">{archived.length}</span>
            </button>
            {showArchived && (
              <div className="flex flex-col gap-0.5">
                {archived.map((c) => (
                  <Row key={c.id} c={c} n={null} open={c.id === openId} onOpen={onOpen} onArchive={onArchive} />
                ))}
              </div>
            )}
          </>
        )}
        </>
        )}
      </div>

      {usage && <UsagePanel usage={usage} limits={limits} />}

      <div className="flex items-center gap-1 border-t border-line p-3">
        <a
          href={DASHBOARD_URL}
          target="_blank"
          rel="noreferrer"
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 text-sm whitespace-nowrap text-fg-2 transition-colors hover:bg-elevated hover:text-fg"
        >
          <ExternalLink size={15} className="shrink-0" />
          ZeroClaw dashboard
        </a>
        <NotifyToggle />
        <IconButton onClick={onHelp} title="Shortcuts (Ctrl+/)">
          <Keyboard size={16} />
        </IconButton>
      </div>
    </nav>
  );
});

/** Browser notifications for rocky's questions (src/lib/notify.ts): permission asked on this click, never on load. */
function NotifyToggle() {
  const [pref, toggle] = useNotifyPref();
  const title =
    pref === "unsupported"
      ? "Notifications not supported in this browser"
      : pref === "denied"
        ? "Notifications blocked in the browser's site settings"
        : pref === "on"
          ? "Notify when rocky asks a question: on (click to turn off)"
          : "Notify when rocky asks a question: off (click to turn on)";
  return (
    <IconButton onClick={() => void toggle()} disabled={pref === "unsupported"} title={title} aria-pressed={pref === "on"}>
      {pref === "on" ? <Bell size={16} className="text-accent" /> : <BellOff size={16} />}
    </IconButton>
  );
}

type Match = { c: Conversation; title: boolean; hits: SearchHit[]; total: number };

/** Title matches (in the browser, instant) + message hits (server), title matches first, then newest activity. */
function searchList(list: Conversation[], q: string, found: Search | null): Match[] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const byId = new Map((found?.results ?? []).map((r) => [r.id, r]));
  const out: Match[] = [];
  for (const c of list) {
    const title = terms.every((t) => convTitle(c).toLowerCase().includes(t));
    const r = byId.get(c.id);
    if (title || r) out.push({ c, title, hits: r?.hits ?? [], total: r?.total ?? 0 });
  }
  return out.sort((a, b) => Number(b.title) - Number(a.title) || b.c.last_activity.localeCompare(a.c.last_activity));
}

function Mark({ text, q }: { text: string; q: string }) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return <>{text}</>;
  const esc = (t: string) => t.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  const re = new RegExp(`(${terms.map(esc).join("|")})`, "gi");
  return (
    <>
      {text.split(re).map((part, i) => (i % 2 ? <mark key={i} className="rounded-sm bg-accent/25 text-fg">{part}</mark> : part))}
    </>
  );
}

function Results({ q, found, matches, openId, onOpen, onJump }: { q: string; found: Search | null; matches: Match[]; openId: string; onOpen: (id: string) => void; onJump: (id: string, at: number) => void }) {
  return (
    <div className="flex flex-col gap-1">
      {found?.error && <p className="rounded-md bg-err/10 px-2.5 py-2 font-mono text-xs break-words text-err">search: {found.error}</p>}
      {q.trim().length < 2 && <p className="px-2.5 py-1 text-xs text-faint">Titles only below 2 characters</p>}
      {matches.map((m) => (
        <div key={m.c.id} className={`rounded-md ${m.c.id === openId ? "bg-elevated" : ""}`}>
          <a
            href={`#${encodeURIComponent(m.c.id)}`}
            onClick={inApp(() => onOpen(m.c.id))}
            className="flex h-8 items-center gap-2 rounded-md px-2.5 text-sm text-fg-2 hover:bg-elevated/60 hover:text-fg"
          >
            <span className={`flex-1 truncate ${m.c.unread ? "font-medium text-fg" : ""}`}>
              <Mark text={convTitle(m.c)} q={m.title ? q : ""} />
            </span>
            {m.c.archived && <Archive size={12} className="shrink-0 text-faint" />}
            {m.c.channel ? <MessageCircle size={13} className="shrink-0 text-muted" /> : <StatusIcon c={m.c} />}
          </a>
          {m.hits.map((h) => (
            <a
              key={h.at}
              href={`#${encodeURIComponent(m.c.id)}`}
              onClick={inApp(() => onJump(m.c.id, h.at))}
              className="mb-0.5 ml-2.5 block rounded-md border-l-2 border-line px-2 py-1 text-xs leading-snug text-muted hover:border-accent-dim hover:bg-elevated/60 hover:text-fg-2"
            >
              <span className="line-clamp-2">
                <span className="mr-1 font-medium text-faint">{h.role === "user" ? "you" : "rocky"}</span>
                <Mark text={h.snippet} q={q} />
              </span>
            </a>
          ))}
          {m.total > m.hits.length && <p className="mb-1 ml-5 text-[11px] text-faint">+{m.total - m.hits.length} more</p>}
        </div>
      ))}
      {!matches.length && !found?.loading && <p className="px-2.5 py-1.5 text-sm text-muted">No results found.</p>}
      {found?.loading && <p className="px-2.5 py-1 text-xs text-faint">Searching messages…</p>}
    </div>
  );
}

/** Anthropic plan usage (polled by the broker every 5 min while a browser is open). */
function UsagePanel({ usage, limits }: { usage: Usage; limits: Limits | null }) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const t = setInterval(tick, 60_000); // keep "in 2h 5m" current between polls
    return () => clearInterval(t);
  }, []);
  const updated = usage.at ? `updated ${when(usage.at)}` : "never loaded";
  const extra = usage.extra;
  const money = (n: number) => n.toLocaleString(undefined, { style: "currency", currency: extra?.currency || "EUR" });
  return (
    <div className="flex flex-col gap-2 border-t border-line px-4 py-3" title={`Claude plan usage (same account as ZeroClaw), ${updated}. A full window only holds conversations on an anthropic.* provider`}>
      {usage.windows.map((w) => {
        const tone = w.percent >= 100 ? "bg-err" : w.percent >= 80 ? "bg-warn" : "bg-accent";
        return (
          <div key={w.key} className="flex flex-col gap-1" title={w.resets_at ? `${w.label}: ${w.percent}%, resets ${new Date(w.resets_at).toLocaleString()}` : `${w.label}: ${w.percent}%, not started`}>
            <div className="flex items-baseline gap-2 text-xs">
              <span className="text-fg-2">{w.label}</span>
              <span className={`font-mono ${w.percent >= 100 ? "text-err" : w.percent >= 80 ? "text-warn" : "text-muted"}`}>{Math.round(w.percent)}%</span>
              <span className="ml-auto truncate text-faint">{w.resets_at ? `${when(w.resets_at)} · ${until(w.resets_at)}` : "not started"}</span>
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-elevated">
              <div className={`h-full rounded-full ${tone}`} style={{ width: `${Math.min(100, Math.max(0, w.percent))}%` }} />
            </div>
          </div>
        );
      })}
      {extra && (
        <p className="text-xs text-faint" title={extra.blocked ?? "Turns past a full plan limit run on extra usage"}>
          Extra usage {extra.available ? "on" : !extra.enabled ? "off" : `blocked (${extra.blocked})`} · {money(extra.used)}
          {extra.limit !== null && ` of ${money(extra.limit)}`} this month
        </p>
      )}
      {usage.windows.some((w) => w.percent >= 100) && <p className="text-[11px] text-faint">Full Anthropic window: only anthropic.* conversations wait</p>}
      {usage.error && <p className="font-mono text-[11px] break-words text-err">usage: {usage.error}</p>}
      {limits?.providers
        .filter((l) => Date.parse(l.resume_at) > Date.now())
        .map((l) => (
          <p key={l.provider} className="flex gap-2 text-xs" title={`ZeroClaw got a 429 from ${l.provider}${l.window ? ` (${l.window})` : ""}: only conversations on it wait`}>
            <span className="truncate text-fg-2">{l.provider}</span>
            <span className="font-mono text-err">429</span>
            <span className="ml-auto shrink-0 text-faint">{when(l.resume_at)} · {until(l.resume_at)}</span>
          </p>
        ))}
      {limits?.error && <p className="font-mono text-[11px] break-words text-err">rate limits: {limits.error}</p>}
    </div>
  );
}

/**
 * Open GitHub issues per repo, one line each (position 1-9 across the section = Ctrl+Shift+1-9), the conversations started
 * from an issue indented below it. Issues no longer in the open list stay while they have conversations.
 */
function Issues({ todos: { todos, stale, loading, error, refresh }, issues, open, onIssue, thread }: { todos: ReturnType<typeof useTodos>; issues: IssueRepo[]; open: IssueRef | null; onIssue: (ref: IssueRef) => void; thread: (c: Conversation) => React.ReactNode }) {
  return (
    <section className="mt-4">
      <div className="mb-1 flex items-center gap-1 px-2.5 text-xs font-medium text-muted">
        <span>Issues</span>
        {todos && <span className="text-faint">{todos.total}{todos.truncated ? "+" : ""}</span>}
        <button
          onClick={refresh}
          disabled={loading}
          title={`Refresh (Alt+R, skips the server's 1 min cache)${todos ? `\ngh search ran ${when(todos.at)} (${ago(todos.at)})${stale ? ", cached copy" : ""}` : ""}`}
          className="ml-auto grid size-6 place-items-center rounded text-faint transition-colors hover:bg-elevated hover:text-fg disabled:opacity-60"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
        </button>
      </div>
      {error && (
        <p className="mb-1 px-2.5 font-mono text-[11px] break-words text-err">
          {error instanceof HttpError ? "" : "request failed: "}
          {error.message}
        </p>
      )}
      {!todos && loading && <p className="px-2.5 text-xs text-faint">Loading…</p>}
      {todos && todos.repos.length === 0 && <p className="px-2.5 text-xs text-faint">No open issues.</p>}
      {todos?.truncated && <p className="px-2.5 text-[11px] text-warn">First {todos.total} only: gh search limit</p>}
      {issues.map((r) => (
        <div key={r.repo} className="mb-1">
          <p className="truncate px-2.5 pt-1 text-[11px] text-faint" title={r.repo}>{r.repo.split("/")[1]}</p>
          {r.issues.map(({ ref, todo, k, threads }) => {
            const isOpen = open?.repo === ref.repo && open.number === ref.number;
            const labels = todo?.labels.length ? `\n${todo.labels.map((l) => l.name).join(", ")}` : "";
            return (
              <div key={ref.number}>
                <a
                  href={ref.url}
                  onClick={inApp(() => onIssue(ref))}
                  title={`${ref.repo}#${ref.number}: ${ref.title}${labels}${todo ? "" : "\nnot in the open issues list (closed, or the list isn't loaded)"}\nclick: new conversation about it${k ? ` (Ctrl+Shift+${k})` : ""} · Ctrl+click: GitHub`}
                  className={`relative flex h-7 items-center gap-2 rounded-md px-2.5 text-[13px] transition-colors ${
                    isOpen ? "bg-elevated text-fg" : `${todo ? "text-fg-2" : "text-muted"} hover:bg-elevated/60 hover:text-fg`
                  }`}
                >
                  {isOpen && <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-accent" />}
                  <span className="w-4 shrink-0 font-mono text-[10px] text-faint">{k && `#${k}`}</span>
                  <span className="min-w-0 flex-1 truncate">{todo?.title ?? ref.title}</span>
                  {!todo && <CircleCheck size={12} className="shrink-0 text-faint" />}
                </a>
                {threads.length > 0 && <div className="mb-1 ml-4 flex flex-col gap-0.5 border-l border-line pl-1">{threads.map(thread)}</div>}
              </div>
            );
          })}
        </div>
      ))}
    </section>
  );
}

function Row({ c, n, open, onOpen, onArchive }: { c: Conversation; n: number | null; open: boolean; onOpen: (id: string) => void; onArchive: (id: string, archived: boolean) => void }) {
  return (
    <a
      href={`#${encodeURIComponent(c.id)}`}
      onClick={inApp(() => onOpen(c.id))}
      title={c.error ?? c.titleError ?? undefined}
      className={`group relative flex h-9 cursor-pointer items-center gap-2 rounded-md px-2.5 text-sm transition-colors ${
        open ? "bg-elevated text-fg" : "text-fg-2 hover:bg-elevated/60 hover:text-fg"
      }`}
    >
      {open && <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-accent" />}
      <span className="w-2.5 shrink-0 text-right font-mono text-[11px] text-faint" title={n !== null ? `Ctrl+${n}` : undefined}>
        {n}
      </span>
      <span className={`flex-1 truncate ${c.unread ? "font-medium text-fg" : ""}`}>{convTitle(c)}</span>
      {(c.channel || c.engine === "claude" || needsAttention(c)) && (
        <span className="flex shrink-0 items-center gap-1.5 group-hover:hidden">
          {c.channel && <MessageCircle size={14} className="text-muted" />}
          {c.engine === "claude" && <SquareTerminal size={13} className="text-faint" aria-label="Claude Code" />}
          <StatusIcon c={c} />
        </span>
      )}
      <button
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onArchive(c.id, !c.archived);
        }}
        title={c.archived ? "Unarchive (Ctrl+Shift+E)" : "Archive (Ctrl+Shift+E)"}
        className="-mr-1 hidden size-6 place-items-center rounded text-muted group-hover:grid hover:bg-line-strong hover:text-fg"
      >
        {c.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
      </button>
    </a>
  );
}

export function Kbd({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <kbd className={`rounded border border-line-strong bg-base/60 px-1.5 font-mono text-[10px] leading-4 text-muted ${className}`}>{children}</kbd>;
}

export function IconButton({ children, className = "", ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className={`grid size-8 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-elevated hover:text-fg disabled:opacity-40 ${className}`}
    >
      {children}
    </button>
  );
}
