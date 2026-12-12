// GitHub-like issue page (title, state, timeline of body + comments, labels/assignees column) for the new-conversation
// slot, the user message a conversation started with and a conversation's issue panel (Ctrl+Shift+1). Body and comments render with the assistant's Markdown.
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { CircleCheck, CircleDot, CircleSlash, ExternalLink, Loader, RotateCcw, X } from "lucide-react";
import type { IssueDetail, IssueMark, IssueRef, TodoLabel } from "../../shared/todos";
import { ago, when } from "../lib/time";
import { useIssue, useIssueState, type IssueState } from "../lib/todos";
import { Markdown } from "./Markdown";
import { useKeyScroll, type ScrollAction } from "../lib/scroll";

export type ScrollHandle = { scroll: (action: ScrollAction, repeat: boolean) => boolean };

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/**
 * The issue's page: `state` is useIssue's (cached copy first, small "refreshing" while the fresh one loads); `fallback`
 * (the markdown a message carried) shows when the fetch failed and nothing was cached.
 */
export function IssueView({ issue, state: { detail, stale, error, loading, retry }, fallback, onRemove }: { issue: IssueRef; state: IssueState; fallback?: string; onRemove?: () => void }) {
  const title = detail?.title ?? issue.title;
  return (
    <article className="@container flex w-full flex-col gap-4">
      <header className="flex flex-col gap-2 border-b border-line pb-4">
        <div className="flex items-start gap-2">
          <h1 className="min-w-0 flex-1 text-xl font-semibold tracking-tight wrap-anywhere text-fg @xl:text-2xl">
            {title} <span className="font-normal text-muted">#{issue.number}</span>
          </h1>
          <a href={issue.url} target="_blank" rel="noreferrer" title="Open on GitHub" className="grid size-8 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-elevated hover:text-fg">
            <ExternalLink size={16} />
          </a>
          {onRemove && (
            <button type="button" onClick={onRemove} title="Remove issue (start without it)" className="grid size-8 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-elevated hover:text-fg">
              <X size={16} />
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
          {detail && <StateBadge state={detail.state} reason={detail.stateReason} />}
          <span className="font-mono text-xs">{issue.repo}</span>
          {detail && (
            <span>
              <span className="font-medium text-fg-2">{detail.author}</span> opened this <span title={when(detail.createdAt)}>{ago(detail.createdAt)}</span> · {plural(detail.comments.length, "comment")}
            </span>
          )}
          {loading && (
            <span className="flex items-center gap-1.5 text-xs" title={detail ? "Showing the cached copy, fetching the current one" : undefined}>
              <Loader size={13} className="animate-spin" /> {detail ? "refreshing…" : "loading issue + comments…"}
            </span>
          )}
        </div>
      </header>
      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-err/30 bg-err/[0.06] px-3 py-2 text-sm">
          <p className="min-w-0 flex-1 font-mono text-xs break-words text-err">
            {stale && <span className="mr-1 font-sans text-muted">showing the cached copy:</span>}
            {error.message}
          </p>
          <button type="button" onClick={retry} disabled={loading} className="flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-xs text-fg-2 hover:bg-elevated hover:text-fg disabled:opacity-60">
            <RotateCcw size={12} /> retry
          </button>
        </div>
      )}
      {detail ? (
        <div className="flex flex-col gap-6 @xl:grid @xl:grid-cols-[minmax(0,1fr)_11rem]">
          <Side detail={detail} />
          <ol className="flex min-w-0 flex-col gap-4">
            <Comment author={detail.author} at={detail.createdAt} body={detail.body} verb="opened" />
            {detail.comments.map((c, i) => (
              <Comment key={i} author={c.author} at={c.createdAt} body={c.body} verb="commented" />
            ))}
            {(detail.state === "OPEN" || detail.state === "CLOSED") && <StateActions issue={issue} open={detail.state === "OPEN"} retry={retry} />}
          </ol>
        </div>
      ) : (
        error && fallback && (
          <div className="rounded-xl border border-line-strong px-4 py-3 text-[15px] leading-relaxed text-fg-2">
            <p className="mb-2 text-xs text-faint">as sent along with the message:</p>
            <Markdown text={fallback} />
          </div>
        )
      )}
    </article>
  );
}

function StateBadge({ state, reason }: { state: string; reason?: string }) {
  const open = state === "OPEN";
  const notPlanned = state === "CLOSED" && reason === "NOT_PLANNED";
  return (
    <span className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-sm font-medium text-base ${open ? "bg-ok" : notPlanned ? "bg-muted" : "bg-done"}`}>
      {open ? <CircleDot size={15} /> : notPlanned ? <CircleSlash size={15} /> : <CircleCheck size={15} />}
      {open ? "Open" : notPlanned ? "Closed as not planned" : state === "CLOSED" ? "Closed" : state.charAt(0) + state.slice(1).toLowerCase()}
    </span>
  );
}

const ACTION = "flex h-8 items-center gap-1.5 rounded-md border border-line-strong px-3 text-sm text-fg-2 transition-colors hover:bg-elevated hover:text-fg disabled:opacity-60";

/** Close (completed / not planned) or reopen, under the timeline like GitHub; gh's error as is when it fails. */
function StateActions({ issue, open, retry }: { issue: IssueRef; open: boolean; retry: () => void }) {
  const { busy, error, change } = useIssueState(issue, retry);
  const [clicked, setClicked] = useState<"completed" | "not planned">();
  const spin = <Loader size={15} className="animate-spin" />;
  return (
    <li className="flex flex-col items-end gap-2 @md:pl-11">
      <div className="flex flex-wrap justify-end gap-2">
        {open ? (
          <>
            <button type="button" onClick={() => { setClicked("not planned"); change("closed", "not planned"); }} disabled={!!busy} title="gh issue close --reason 'not planned'" className={ACTION}>
              {busy && clicked === "not planned" ? spin : <CircleSlash size={15} />} Close as not planned
            </button>
            <button type="button" onClick={() => { setClicked("completed"); change("closed", "completed"); }} disabled={!!busy} title="gh issue close --reason completed" className={ACTION}>
              {busy && clicked === "completed" ? spin : <CircleCheck size={15} className="text-done" />} Close issue
            </button>
          </>
        ) : (
          <button type="button" onClick={() => change("open")} disabled={!!busy} title="gh issue reopen" className={ACTION}>
            {busy ? spin : <CircleDot size={15} className="text-ok" />} Reopen issue
          </button>
        )}
      </div>
      {error && <p className="max-w-full font-mono text-xs break-words text-err">{error.message}</p>}
    </li>
  );
}

/** Body or comment box: avatar initial, "author verb <ago>" header, markdown. */
function Comment({ author, at, body, verb }: { author: string; at: string; body: string; verb: string }) {
  return (
    <li className="flex min-w-0 gap-3">
      <span className="hidden size-8 shrink-0 place-items-center rounded-full bg-elevated text-sm font-semibold text-fg-2 uppercase ring-1 ring-line-strong @md:grid" title={author}>
        {author.charAt(0) || "?"}
      </span>
      <div className="min-w-0 flex-1 overflow-hidden rounded-xl border border-line-strong">
        <p className="flex flex-wrap items-baseline gap-x-1 border-b border-line-strong bg-elevated/60 px-3 py-2 text-sm text-muted">
          <span className="font-medium text-fg">{author}</span> {verb} <span title={when(at)}>{ago(at)}</span>
        </p>
        <div className="px-4 py-3 text-[15px] leading-relaxed text-fg-2">
          {body.trim() ? <Markdown text={body} /> : <p className="text-muted italic">No description provided.</p>}
        </div>
      </div>
    </li>
  );
}

/** Assignees + labels: GitHub's right column on wide screens, above the timeline on narrow ones. */
function Side({ detail }: { detail: IssueDetail }) {
  return (
    <aside className="flex flex-wrap gap-x-8 gap-y-3 text-sm @xl:order-last @xl:flex-col @xl:gap-0 @xl:divide-y @xl:divide-line">
      <section className="@xl:pb-3">
        <h2 className="mb-1 text-xs font-medium text-muted">Assignees</h2>
        {detail.assignees.length ? <p className="text-fg-2">{detail.assignees.join(", ")}</p> : <p className="text-faint">No one</p>}
      </section>
      <section className="@xl:pt-3">
        <h2 className="mb-1 text-xs font-medium text-muted">Labels</h2>
        {detail.labels.length ? (
          <div className="flex flex-wrap gap-1">
            {detail.labels.map((l) => <Label key={l.name} l={l} />)}
          </div>
        ) : (
          <p className="text-faint">None yet</p>
        )}
      </section>
    </aside>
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

/** A user message's issue, rendered exactly like the new-conversation slot (useIssue: cached, then fresh); the markdown the message carried when that fails uncached. */
export function MessageIssue({ mark }: { mark: IssueMark }) {
  const ref: IssueRef = { repo: mark.repo, number: mark.number, title: mark.title, url: mark.url };
  return <IssueView issue={ref} state={useIssue(ref)} fallback={mark.context} />;
}

/**
 * The issue a conversation was started from, over its messages (Ctrl+Shift+1 / header button). Opens at the bottom (the
 * newest comments) and stays there while the fresh copy and markdown load, until scrolled up.
 */
export function IssuePanel({ issue, column, ref }: { issue: IssueRef; column: string; ref?: Ref<ScrollHandle> }) {
  const state = useIssue(issue);
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const scroll = useKeyScroll(box, stick);
  useImperativeHandle(ref, () => ({ scroll }), [scroll]);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, []);
  useEffect(() => {
    const el = box.current;
    if (!el || !body.current) return;
    const follow = new ResizeObserver(() => stick.current && (el.scrollTop = el.scrollHeight));
    follow.observe(body.current);
    return () => follow.disconnect();
  }, []);
  return (
    <div
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      className="absolute inset-0 z-10 overflow-y-auto bg-base"
    >
      <div ref={body} className={`${column} py-8`}>
        <IssueView issue={issue} state={state} />
      </div>
    </div>
  );
}
