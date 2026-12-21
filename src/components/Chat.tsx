import { Archive, ArchiveRestore, ArrowUp, CalendarClock, Check, CircleAlert, CircleDot, CircleHelp, Clock, Copy, ListOrdered, Pencil, Send, Upload, CornerDownRight, GitBranch, ImagePlus, Info, ListPlus, MessageCircle, PanelLeft, Paperclip, Pin, RotateCcw, Square, Terminal, X } from "lucide-react";
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { previewText, splitAttachments, withAttachments, type Attachment } from "../../shared/attachments";
import { channelCommand, webCommand } from "../../shared/commands";
import { CLAUDE_PROVIDER, type ClientMsg, type Conversation, type Limits, type Outbox, type Parked, type Scheduled, type TitleRun, type TurnModel, type Usage } from "../../shared/protocol";
import { anthropic, engineHold } from "../../shared/limits";
import { countdown, stamp, until, when } from "../lib/time";
import type { Snapshot } from "../lib/broker";
import { uploadFile } from "../lib/gateway";
import { buildItems, type Item } from "../lib/items";
import { outboxItemLabel, outboxWait } from "../lib/outbox";
import { Markdown } from "./Markdown";
import { convTitle, IconButton, StatusIcon } from "./Sidebar";
import { Plan, ToolGroup } from "./Tools";
import { ModelSelector } from "./ModelSelector";
import { EngineBadge, EngineSelector } from "./EngineSelector";
import { engineState } from "../lib/engine";
import { useModels } from "../lib/pushed";
import { cacheState, DEFAULT_TTL_SECS, ttlSecs } from "../lib/promptcache";
import { clipboardFiles, Editor, type EditorHandle } from "./Editor";
import { AttachmentChip } from "./Attachments";
import { editDraft, editDraftElsewhere, getDraft, onDraft } from "../lib/drafts";
import type { IssueState } from "../lib/todos";
import { issueSummary, withIssue, type IssueRef } from "../../shared/todos";
import { IssuePanel, IssueView, MessageIssue, type ScrollHandle } from "./Issue";
import { useKeyScroll, type ScrollAction } from "../lib/scroll";
import { normalizeThreadId } from "../lib/nav";

/** stop: stops the running turn (ZeroClaw pauses its outbox: the messages after it wait). */
export type ChatHandle = { focus: () => void; rename: () => void; stop: () => void; scroll: (action: ScrollAction, repeat: boolean) => boolean };

type Props = {
  id: string;
  conv: Conversation | undefined;
  snap: Snapshot | null;
  /** Rejects when the broker refused it or never got it (composer messages: the composer gets it back). */
  deliver: (m: ClientMsg) => Promise<void>;
  onDraft: (empty: boolean) => void;
  onToggleSidebar: () => void;
  /** A message went out (the new-conversation slot moves to its own #id). */
  onSent: () => void;
  /** `/new` or `/clear` in a gateway conversation: open a new one. */
  onNew: () => void;
  usage: Usage | null;
  /** ZeroClaw's per-provider 429 limits (null: not loaded / older server). */
  limits: Limits | null;
  /** Search hit: scroll to history[at] once loaded. */
  jump: { at: number; n: number } | null;
  /** Files were dropped anywhere on the page (into this composer). */
  onDropped: () => void;
  /** New conversation from a sidebar issue: its full text goes before the first message. */
  issue: (IssueState & { ref: IssueRef }) | null;
  onIssueRemove: () => void;
  /** Conversation started from an issue: that issue shown over the messages (Ctrl+Shift+1). */
  issueView: boolean;
  onIssueView: (open: boolean) => void;
};

/** One content width for messages and composer, so their edges line up. */
const COLUMN = "mx-auto w-full max-w-3xl px-6";

/** A composer attachment: uploads as soon as it's added, sent as a media marker once done. local: added in this
 * browser (absent: from the synced draft). */
type Pending = { key: string; name: string; image: boolean; local?: File; file?: Attachment; error?: string };
const synced = (file: Attachment): Pending => ({ key: file.path, name: file.name, image: file.image, file });
const uploaded = (fs: Pending[]) => fs.flatMap((f) => (f.file ? [f.file] : []));

export const Chat = forwardRef<ChatHandle, Props>(function Chat({ id, conv, snap, deliver, onDraft: onDraftEmpty, onToggleSidebar, onSent, onNew, usage, limits, jump, onDropped, issue, onIssueRemove, issueView, onIssueView }, ref) {
  /** Failures toast and roll back inside deliver. */
  const act = (m: ClientMsg) => void deliver(m).catch(() => {});
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<Pending[]>([]);
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  // accept=image/* makes Android open its photo picker / gallery chooser (Google Photos); the plain picker only offers files.
  const photoPicker = useRef<HTMLInputElement>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const input = useRef<EditorHandle>(null);
  const log = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // follow new output only while scrolled to the bottom
  const items = useMemo(() => (snap?.id === id ? buildItems(snap) : []), [snap, id]);
  const running = conv?.status === "running";
  /** Running turn ZeroClaw parked on a 429: resumes itself; Enter still steers (delivered at the resume). */
  const parked = running ? (conv?.parked ?? null) : null;
  /** rocky waits on an ask_user answer: the composer answers it. */
  const asking = running && items.some((x) => x.kind === "ask" && x.open);
  const historyLen = snap?.id === id ? snap.history.length : 0;
  /** Channel thread (WhatsApp): messages go into it, replies stay here (zeroclaw-patches 0016). */
  const channel = conv?.channel ?? null;
  /** claude: runs on Claude Code inside someclaw: someclaw's own outbox (sent by someclaw), no reset or model pick (the server refuses them). */
  const { engine, editable: engineEditable } = engineState(channel, snap?.id === id ? snap : null, conv);
  const claude = engine === "claude";
  const sender = claude ? "someclaw" : "ZeroClaw";
  const scrollLog = useKeyScroll(log, stick);
  const issuePanel = useRef<ScrollHandle>(null);

  useImperativeHandle(ref, () => ({
    // the issue panel covers the messages while open: the keys scroll what's visible
    scroll: (action, repeat) => issuePanel.current?.scroll(action, repeat) ?? scrollLog(action, repeat),
    stop,
    focus: () => input.current?.focus(true),
    rename: () => conv && setRenaming(conv.name ?? ""),
  }));

  // Drafts per conversation (text + uploaded attachments), synced to the server: same composer on every device.
  useEffect(() => {
    const saved = getDraft(id);
    setDraft(saved.text);
    setFiles(saved.files.map(synced));
    setRenaming(null);
    stick.current = true;
    input.current?.focus();
    // Changed on another device: theirs, keeping uploads still running here.
    return onDraft(id, (d) => {
      setDraft(d.text);
      setFiles((fs) => [...d.files.map((f) => fs.find((p) => p.file?.path === f.path) ?? synced(f)), ...fs.filter((p) => !p.file)]);
    });
  }, [id]);
  useEffect(() => editDraft(id, draft, uploaded(files)), [draft, files]);
  useEffect(() => onDraftEmpty(!draft && !files.length), [draft, files]);

  useLayoutEffect(() => {
    if (!log.current) return;
    // Back from a link without the back/forward cache: reloaded, land where the page was left (scrolled up).
    const saved = items.length ? sessionStorage.getItem(`scroll.${id}`) : null;
    if (saved !== null) {
      sessionStorage.removeItem(`scroll.${id}`);
      stick.current = false;
      log.current.scrollTop = Number(saved);
    } else if (stick.current) log.current.scrollTop = log.current.scrollHeight;
  }, [items]);
  // Stay pinned on any height change, not only new items: typing dots, outbox, banners, late images, mobile keyboard.
  useEffect(() => {
    const el = log.current;
    const inner = content.current;
    if (!el || !inner) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const hide = () => !stick.current && log.current && sessionStorage.setItem(`scroll.${id}`, String(log.current.scrollTop));
    const show = (e: PageTransitionEvent) => e.persisted && sessionStorage.removeItem(`scroll.${id}`);
    addEventListener("pagehide", hide);
    addEventListener("pageshow", show);
    return () => (removeEventListener("pagehide", hide), removeEventListener("pageshow", show));
  }, [id]);

  // Search hit: scroll to that message and flash it, once its history is rendered.
  const jumped = useRef<number | null>(null);
  useEffect(() => {
    if (!jump || jumped.current === jump.n || !items.length) return;
    const el = log.current?.querySelector<HTMLElement>(`[data-at="${jump.at}"]`);
    if (!el) return;
    jumped.current = jump.n;
    stick.current = false;
    el.scrollIntoView({ block: el.offsetHeight > (log.current?.clientHeight ?? 0) / 2 ? "start" : "center" });
    el.animate([{ boxShadow: "0 0 0 2px var(--color-accent)" }, { boxShadow: "0 0 0 2px transparent" }], { duration: 1800, easing: "ease-out" });
  }, [jump, items]);

  // Files dropped anywhere on the page land here, also with the overlay sidebar or a dialog over the composer.
  // Re-registered every render (fresh addFiles); the enter/leave count lives in a ref so that survives it.
  const dragDepth = useRef(0);
  useEffect(() => {
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const enter = (e: DragEvent) => {
      if (!files(e)) return;
      dragDepth.current++;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault(); // else the browser opens the file
      e.dataTransfer!.dropEffect = "copy";
    };
    const leave = (e: DragEvent) => {
      if (!files(e) || --dragDepth.current > 0) return;
      dragDepth.current = 0;
      setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (!e.dataTransfer!.files.length) return;
      addFiles(e.dataTransfer!.files);
      onDropped();
    };
    // Pasted images with the focus outside the composer (chat log, sidebar, nothing): attach them too.
    const paste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !e.clipboardData) return;
      const pasted = clipboardFiles(e.clipboardData);
      if (!pasted.length) return;
      e.preventDefault();
      addFiles(pasted);
      onDropped();
    };
    addEventListener("paste", paste);
    addEventListener("dragenter", enter);
    addEventListener("dragover", over);
    addEventListener("dragleave", leave);
    addEventListener("drop", drop);
    return () => {
      removeEventListener("dragenter", enter);
      removeEventListener("dragover", over);
      removeEventListener("dragleave", leave);
      removeEventListener("drop", drop);
      removeEventListener("paste", paste);
    };
  });

  const uploading = files.some((f) => !f.file && !f.error);
  const failed = files.some((f) => f.error);
  // id: new-conversation slot known. An attached issue must be loaded: never sent without its text, nor with the cached
  // copy while the fresh one is still coming (cached only once that failed: the error shows).
  const canSend = !!id && (!!draft.trim() || files.length > 0 || !!issue) && !uploading && !failed && (!issue || (!!issue.detail && !(issue.stale && issue.loading)));

  const addFiles = (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      const key = crypto.randomUUID();
      setFiles((fs) => [...fs, { key, name: f.name, image: f.type.startsWith("image/"), local: f }]);
      uploadFile(f).then(
        (file) => setFiles((fs) => fs.map((p) => (p.key === key ? { ...p, file, image: file.image } : p))),
        (e) => setFiles((fs) => fs.map((p) => (p.key === key ? { ...p, error: (e as Error).message } : p))),
      );
    }
    input.current?.focus();
  };

  // This conversation's provider is limited (Anthropic window for anthropic.*, ZeroClaw 429 per provider): the broker
  // holds new messages until the reset. Not memoized: a reset passing (before the next poll) counts on the next render.
  const provider = useProvider(channel ? null : snap?.id === id ? snap.model : null);
  const hold = engineHold(engine, provider, usage?.windows ?? [], limits?.providers ?? []);
  const full = hold && { label: hold.source === "usage" ? (hold.label ?? hold.window ?? "usage") : `${hold.provider} rate`, at: hold.at };
  // slash commands: ZeroClaw (channel threads) or someclaw (gateway ones) handles them, no LLM call, never queued
  const plain = !files.length && !issue;
  const command = plain && (channel ? channelCommand(channel, draft) : !!webCommand(draft));
  const queues = !running && !!full && !command;
  /** Messages in the outbox already: Enter steers, i.e. joins the last one (one turn); Ctrl+Enter its own turn. */
  const joins = queues && !!(conv?.outbox?.items.length || conv?.scheduled.length);
  const cache = useCacheWarning(items, snap?.id === id ? snap : null, channel, claude);
  const cold = !running && !queues && !command && cache;
  /** Puts held-back text back in the composer (cancel / edit), before what's typed there. */
  const restore = (texts: string[]) => setDraft((d) => [...texts, d].filter((x) => x.trim()).join("\n\n"));
  function stop() {
    act({ type: "abort", id });
  }
  const [scheduling, setScheduling] = useState(false);
  /** Usage windows a message can be scheduled for: the next session (5 h) and weekly reset. Anthropic conversations only. */
  const resets = (usage?.windows ?? []).filter((w) => w.key === "five_hour" || w.key === "seven_day");
  const schedulable = claude || anthropic(provider);

  /** Idle: starts a turn (or queues it while a usage window is full, joined into the last held message). While rocky
   * works: steers it. `after`: its own turn, after this turn / after the reset. window: at that usage window's next reset. */
  const submit = (opt: { window?: string; after?: boolean } = {}) => {
    if (!canSend) return;
    if (plain && !channel && webCommand(draft)) {
      console.info(`someclaw: ${draft.trim()}: opening a new conversation`);
      setDraft("");
      editDraft(id, "", []);
      return onNew();
    }
    // Issue context goes in as text; a failed send gives it back into the draft, so nothing is lost.
    const kept = { id, draft: issue?.detail ? withIssue(issue.detail, draft) : draft.trim(), files };
    const text = withAttachments(kept.draft, files.map((f) => f.file!));
    setScheduling(false);
    setDraft("");
    setFiles([]);
    editDraft(id, "", []);
    onSent();
    if (opt.window) return void deliver({ type: "schedule", id, text, window: opt.window }).catch(() => giveBack(kept));
    stick.current = true;
    // enqueue when idle = send, except at a rate-limit hold: its own held message instead of joining the last one
    deliver({ type: opt.after ? "enqueue" : "send", id, text }).catch(() => giveBack(kept));
  };
  /** Not sent (socket down or silent): back into its composer, before whatever was typed since. */
  const idRef = useRef(id);
  idRef.current = id;
  const giveBack = (kept: { id: string; draft: string; files: Pending[] }) => {
    if (idRef.current === kept.id) {
      restore([kept.draft]);
      return setFiles((fs) => [...kept.files, ...fs]);
    }
    // Switched conversations meanwhile: its draft gets it back.
    const d = getDraft(kept.id);
    editDraftElsewhere(kept.id, [kept.draft, d.text].filter((x) => x.trim()).join("\n\n"), [...uploaded(kept.files), ...d.files]);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="relative flex h-14 shrink-0 items-center gap-2 border-b border-line px-3">
        <IconButton onClick={onToggleSidebar} title="Sidebar (Ctrl+B)">
          <PanelLeft size={18} />
        </IconButton>
        {renaming !== null ? (
          <form
            className="flex-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (renaming.trim()) act({ type: "rename", id, name: renaming });
              setRenaming(null);
              input.current?.focus();
            }}
          >
            <input
              autoFocus
              value={renaming}
              onChange={(e) => setRenaming(e.target.value)}
              onBlur={() => setRenaming(null)}
              onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setRenaming(null))}
              className="h-8 w-full rounded-md border border-accent-dim bg-input px-2.5 text-sm outline-none focus:border-accent"
            />
          </form>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5 pl-1">
            {conv && <StatusIcon c={conv} compact />}
            <span
              className="truncate text-sm font-medium"
              onDoubleClick={() => conv && setRenaming(conv.name ?? "")}
              title={conv ? "Double-click or F2 to rename" : undefined}
            >
              {conv ? convTitle(conv) : <span className="text-muted">New conversation</span>}
            </span>
            {/* ?.: IndexedDB cache from before titleRuns */}
            {!!conv?.titleRuns?.length && <TitleInfo runs={conv.titleRuns} />}
            {channel && (
              <span className="flex shrink-0 items-center gap-1 rounded-md bg-elevated px-1.5 py-0.5 text-xs text-fg-2" title={`Messages go into the ${channel} thread; rocky's replies show here, not on ${channel}. Runs on the channel's model.`}>
                <MessageCircle size={12} /> {channel}
              </span>
            )}
          </div>
        )}
        {conv?.issue && (
          <IconButton
            onClick={() => onIssueView(!issueView)}
            aria-pressed={issueView}
            title={`${issueView ? "Back to the conversation" : `Show issue ${conv.issue.repo}#${conv.issue.number}`} (Ctrl+Shift+1)`}
            className={issueView ? "bg-elevated text-ok" : ""}
          >
            <CircleDot size={17} />
          </IconButton>
        )}
        {!channel && (engineEditable ? <EngineSelector value={engine} onChange={(e) => act({ type: "engine", id, engine: e })} /> : <EngineBadge engine={engine} />)}
        {!channel && !claude && <ModelSelector value={snap?.id === id ? snap.model : null} onChange={(ref) => act({ type: "model", id, ref })} />}
        {conv && (
          <IconButton onClick={() => act({ type: "archive", id, archived: !conv.archived })} title={conv.archived ? "Unarchive (Ctrl+Shift+E)" : "Archive (Ctrl+Shift+E)"}>
            {conv.archived ? <ArchiveRestore size={17} /> : <Archive size={17} />}
          </IconButton>
        )}
      </header>

      {/* isolate: the issue panel covers the messages, the composer's fade still lies over it */}
      <div className="relative isolate flex min-h-0 flex-1 flex-col">
        <div
          ref={log}
          className="flex-1 overflow-y-auto"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          <div ref={content} className={`${COLUMN} flex flex-col gap-5 py-8`}>
            {conv?.titleError && <Banner label="Auto-title failed" text={conv.titleError} />}
            {snap?.historyError && <Banner label="History failed to load" text={snap.historyError} />}
            {!snap && <p className="text-sm text-muted">Loading…</p>}
            {issue ? (
              <IssueView issue={issue.ref} state={issue} onRemove={onIssueRemove} />
            ) : (
              snap && !items.length && !conv?.outbox && !conv?.scheduled.length && <Empty />
            )}
            {items.map((item, i) => (
              <Row
                key={i}
                item={item}
                anchor={"at" in item ? item.at : undefined}
                onAnswer={(request_id, answer) => act({ type: "answer", id, request_id, answer })}
                // Reset to here: own zeroclaw conversations (not channel threads, not claude), between turns, only with something below to delete.
                reset={
                  !channel && !claude && !running && "at" in item && item.at !== undefined && i < items.length - 1
                    ? { below: historyLen - item.at - 1, run: () => act({ type: "reset", id, keep: item.at! + 1, seen: historyLen }) }
                    : undefined
                }
              />
            ))}
            {/* The running turn (streamed text + tool cards are in items) comes before the outbox: its reply lands first. */}
            {parked && <ParkedCard parked={parked} onCancel={stop} />}
            {running && !parked && !asking && items.at(-1)?.kind !== "agent" && <Thinking />}
            {conv?.error && !running && <Banner label="Turn failed" text={conv.error} />}
            {conv?.outbox && (
              <OutboxList
                outbox={conv.outbox}
                sender={sender}
                running={running}
                full={full || null}
                onNow={() => act({ type: "flush", id })}
                onCancel={() => {
                  restore(conv.outbox?.items.map((q) => q.text) ?? []);
                  conv.outbox?.items.forEach((q) => act({ type: "unqueue", id, item: q.id }));
                }}
                onEdit={(q) => {
                  restore([q.text]);
                  act({ type: "unqueue", id, item: q.id });
                  input.current?.focus();
                }}
              />
            )}
            {!!conv?.scheduled.length && (
              <ScheduledList
                list={conv.scheduled}
                usage={usage}
                onNow={(s) => act({ type: "flush", id, item: s.id })}
                onEdit={(s) => {
                  restore([s.text]);
                  act({ type: "unqueue", id, item: s.id });
                  input.current?.focus();
                }}
              />
            )}
          </div>
        </div>
        {issueView && conv?.issue && <IssuePanel ref={issuePanel} issue={conv.issue} column={COLUMN} />}
      </div>

      <form
        className={`${COLUMN} relative pb-5 before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-linear-to-t before:from-base before:to-transparent`}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
          <div className={`rounded-2xl border bg-surface shadow-lg shadow-black/20 transition-colors focus-within:border-accent-dim ${dragging ? "border-accent" : "border-line-strong"}`}>
            {files.length > 0 && (
              <div className="flex flex-wrap gap-1.5 px-3 pt-3">
                {files.map((f) => (
                  <AttachmentChip
                    key={f.key}
                    name={f.name}
                    image={f.image}
                    local={f.local}
                    path={f.file?.path}
                    loading={!f.file}
                    error={f.error}
                    onRemove={() => setFiles((fs) => fs.filter((p) => p.key !== f.key))}
                  />
                ))}
              </div>
            )}
            <Editor
              ref={input}
              value={draft}
              onChange={setDraft}
              onFiles={addFiles}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit({ after: e.ctrlKey || e.metaKey });
                }
              }}
              placeholder={asking ? "Answer rocky…" : running ? "Steer rocky…" : joins ? "Add to the queued message…" : queues ? "Queue a message for rocky…" : channel ? `Message rocky in the ${channel} thread…` : "Message rocky…"}
              className="max-h-[10.4rem] min-h-12 overflow-y-auto px-4 pt-3.5 pb-1 sm:max-h-64"
            />
            <div className="flex items-center gap-2 px-3 pb-2.5">
              {/* Phones: short status only; the keyboard hints squeezed into a narrow multi-line column next to the buttons. */}
              <span className={`min-w-0 truncate text-xs sm:hidden ${cold ? "text-warn" : "text-faint"}`} title={cold ? cold.title : undefined}>
                {parked ? `parked · resumes ${when(parked.resume_at)}` : running ? "rocky is working" : joins ? `${full!.label} limit full · adds to queued · ${when(full!.at)}` : queues ? `${full!.label} limit full · queues until ${when(full!.at)}` : cold ? cold.text : ""}
              </span>
              <span className={`hidden text-xs sm:inline ${cold ? "text-warn" : "text-faint"}`} title={cold ? cold.title : undefined}>
                {cold
                  ? cold.text
                  : parked
                  ? `parked on ${parked.provider} · Enter steers (delivered at the resume) · Ctrl+Enter after this turn · Esc cancels`
                  : running
                  ? "rocky is working · Enter steers · Ctrl+Enter after this turn · Esc stops"
                  : joins
                  ? `${full!.label} limit full · Enter steers (joins the queued message) · Ctrl+Enter own turn · after ${when(full!.at)} (${until(full!.at)})`
                  : queues
                    ? `${full!.label} limit full · Enter queues until ${when(full!.at)} (${until(full!.at)})`
                    : channel
                      ? `Enter sends into the ${channel} thread · reply shows here, not on ${channel}`
                      : "Enter to send · Shift+Enter new line"}
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <input
                  ref={picker}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    if (e.target.files) addFiles(e.target.files);
                    e.target.value = "";
                  }}
                />
                <input
                  ref={photoPicker}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  onChange={(e) => {
                    if (e.target.files) addFiles(e.target.files);
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  onClick={() => photoPicker.current?.click()}
                  title="Attach photos"
                  className="grid size-8 place-items-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-fg"
                >
                  <ImagePlus size={16} />
                </button>
                <button
                  type="button"
                  onClick={() => picker.current?.click()}
                  title="Attach files (or paste / drop them)"
                  className="grid size-8 place-items-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-fg"
                >
                  <Paperclip size={16} />
                </button>
                {schedulable && (
                  <div className="relative">
                    <button
                      type="button"
                      disabled={!canSend}
                      onClick={() => setScheduling((x) => !x)}
                      title="Send at the next session or weekly reset"
                      className="grid size-8 place-items-center rounded-full text-muted transition-colors hover:bg-elevated hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent"
                    >
                      <CalendarClock size={16} />
                    </button>
                    {scheduling && canSend && <ScheduleMenu resets={resets} usageError={usage?.error ?? null} onPick={(window) => submit({ window })} onClose={() => setScheduling(false)} />}
                  </div>
                )}
                {(running || joins) && (
                  <button
                    type="button"
                    disabled={!canSend}
                    onClick={() => submit({ after: true })}
                    title={
                      running
                        ? "After this turn, as its own turn (Ctrl+Enter): a steer runs inside this turn, whose tool context keeps growing"
                        : "Queue as its own turn after the reset (Ctrl+Enter), not joined into the queued message"
                    }
                    className="grid size-8 place-items-center rounded-full bg-elevated text-fg-2 ring-1 ring-line-strong transition-colors hover:bg-accent-glow hover:text-fg hover:ring-accent-dim disabled:bg-transparent disabled:text-faint disabled:ring-line"
                  >
                    <ListPlus size={16} />
                  </button>
                )}
                {running && (
                  <button
                    type="button"
                    onClick={stop}
                    title={conv?.outbox ? `Stop (Alt+S): ${sender} pauses the messages after this turn` : "Stop (Alt+S)"}
                    className="grid size-8 place-items-center rounded-full bg-elevated text-fg-2 ring-1 ring-line-strong transition-colors hover:bg-err/15 hover:text-err hover:ring-err/40"
                  >
                    <Square size={12} fill="currentColor" />
                  </button>
                )}
                <button
                  title={running ? (asking ? "Answer rocky's question (Enter)" : "Steer: into this turn (Enter)") : joins ? `Steer: into the queued message, one turn after ${when(full!.at)} (Enter)` : queues ? `Queue until ${when(full!.at)} (Enter)` : "Send (Enter)"}
                  disabled={!canSend}
                  className="grid size-8 place-items-center rounded-full bg-accent text-base transition-colors hover:bg-accent-light disabled:bg-elevated disabled:text-faint"
                >
                  {running || joins ? <CornerDownRight size={16} strokeWidth={2.5} /> : queues ? <Clock size={16} strokeWidth={2.5} /> : <ArrowUp size={17} strokeWidth={2.5} />}
                </button>
              </div>
            </div>
          </div>
      </form>

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center bg-base/75 p-6 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-accent bg-surface/90 px-10 py-8 text-center shadow-2xl shadow-black/40">
            <Upload size={28} className="text-accent" />
            <p className="font-medium">Drop to attach</p>
            <p className="max-w-xs truncate text-sm text-muted">
              {conv ? convTitle(conv) : "New conversation"}
            </p>
          </div>
        </div>
      )}
    </div>
  );
});

type Reset = { below: number; run: () => void };

type RowProps = { item: Item; reset?: Reset; onAnswer: (requestId: string, answer: string) => void };

/**
 * Composer hint once the provider's prompt cache for this conversation has likely expired (last reply + cache_ttl of the
 * provider the next send uses): the next send re-sends the whole prefix uncached. Re-renders itself the moment it expires.
 */
function useCacheWarning(items: Item[], snap: Snapshot | null, channel: string | null, claude: boolean): { text: string; title: string } | null {
  const models = useModels();
  const [, tick] = useState(0);
  // channel threads run on the channel's model; the per-conversation pick only applies to our own conversations
  const picked = channel ? null : (snap?.model ?? null);
  // null until the server pushed models (or the page-load cache had them): no hint yet
  const ttl = useMemo(() => {
    // Claude Code sets its own cache lifetime (1h writes seen in result usage.cache_creation), not ZeroClaw's provider config
    if (claude) return { secs: 3600, note: "Claude Code: 1h cache writes" };
    if (!models) return null;
    if (models.error && !models.options.length) return { secs: DEFAULT_TTL_SECS, note: `config unreadable (${models.error}): Anthropic default 5m` };
    const ref = picked ?? models.defaultRef;
    const secs = ref ? ttlSecs(models.ttls[ref]) : null;
    return secs !== null ? { secs, note: `cache_ttl of ${ref}` } : { secs: DEFAULT_TTL_SECS, note: `${ref ?? "default provider"} sets no cache_ttl: Anthropic default 5m` };
  }, [models, picked, claude]);
  const state = ttl && snap ? cacheState(items, snap.turns, ttl.secs) : null;
  const left = state ? state.expires - Date.now() : 0;
  useEffect(() => {
    if (!state || left <= 0) return;
    const t = setTimeout(() => tick((n) => n + 1), left + 50);
    return () => clearTimeout(t);
  }, [state?.expires]);
  if (!state || !ttl || left > 0) return null;
  const text = state.tokens !== undefined ? `Cache expired, this sends ~${tok(state.tokens)} uncached tokens` : "Cache expired, this sends the whole context uncached";
  const title = [
    `Last model call ${new Date(state.expires - ttl.secs * 1000).toLocaleString()}; cache lived ${dur(ttl.secs * 1000)} (${ttl.note}).`,
    state.tokens === undefined
      ? "Token count unknown: last turn predates last_input_tokens."
      : state.basis === "full"
        ? `~${state.tokens.toLocaleString()} tokens: input of the last model call + its reply (~4 chars/token).`
        : state.basis === "first"
        ? `~${state.tokens.toLocaleString()} tokens: input of the last turn's first model call + its reply (~4 chars/token).`
        : `~${state.tokens.toLocaleString()} tokens: input of the last model call (counts that turn's tool output too: overestimate).`,
  ].join("\n");
  return { text, title };
}

/** anchor: history index, as data-at for scrolling to a search hit. */
function Row({ anchor, ...props }: RowProps & { anchor?: number }) {
  if (anchor === undefined) return <RowBody {...props} />;
  return (
    <div data-at={anchor} className="scroll-mt-6 rounded-2xl">
      <RowBody {...props} />
    </div>
  );
}

/**
 * A user message; its issue (conversation started from one) full width above it, same as the new-conversation slot and
 * with the column's gap, so nothing moves when the slot becomes this row on send.
 */
function UserRow({ item, reset }: { item: Extract<Item, { kind: "user" }>; reset?: Reset }) {
  const { files, text } = splitAttachments(item.text);
  return (
    <div className="flex flex-col gap-5">
      {item.issue && <MessageIssue mark={item.issue} />}
      <div className={`group ml-auto flex max-w-[85%] flex-col items-end gap-1 ${item.pending ? "opacity-60" : ""}`}>
        {item.steer && !item.unprocessed && !item.nextTurn && (
          <span className="flex items-center gap-1 text-xs text-accent">
            <CornerDownRight size={12} /> steered
          </span>
        )}
        {item.nextTurn && (
          <span className="flex items-center gap-1 text-xs text-muted" title="Sent after rocky's last step: ZeroClaw runs it as the next turn">
            <CornerDownRight size={12} /> {item.steer ? "queued: runs as the next turn" : "steer, run as its own turn"}
          </span>
        )}
        {item.unprocessed && (
          <span className="flex items-center gap-1 text-xs text-muted" title="Older someclaw: the turn ended before rocky took this steer in, so it went along with the next message">
            <CornerDownRight size={12} /> steer not processed: turn ended first
          </span>
        )}
        {item.fork && (
          <a href={`#${encodeURIComponent(item.fork.id)}`} className="flex items-center gap-1 text-xs text-accent hover:underline">
            <GitBranch size={12} /> continued from {item.fork.channel} · {item.fork.messages} messages as context
          </a>
        )}
        {item.cronJob && (
          <span className="flex items-center gap-1 text-xs text-accent" title={`cron job ${item.cronJob.job}: run appended by ZeroClaw`}>
            <Clock size={12} /> cron{item.cronJob.name ? ` · ${item.cronJob.name}` : ` · ${item.cronJob.job}`}
          </span>
        )}
        {item.handoff && (
          <span className="flex items-center gap-1 text-xs text-accent" title={`<handoff from="${item.handoff.from}" host="${item.handoff.host}">`}>
            <Terminal size={12} /> from {({ "claude-code": "Claude Code", rocky: "Rocky" } as Record<string, string>)[item.handoff.from] ?? item.handoff.from} @ {item.handoff.host}
            {item.handoff.thread && (
              <a href={`#${encodeURIComponent(normalizeThreadId(item.handoff.thread))}`} className="flex items-center gap-1 hover:underline">
                · <CornerDownRight size={12} /> source thread
              </a>
            )}
          </span>
        )}
        {item.skills && item.skills.length > 0 && (
          <span className="flex items-center gap-1 text-xs text-muted" title={item.skills.map((s) => `${s.name} (${s.hash})`).join(", ")}>
            <Pin size={12} /> sent along: {item.skills.map((s) => s.name).join(", ")}
          </span>
        )}
        {files.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1.5">
            {files.map((f) => (
              <AttachmentChip key={f.path} name={f.name} image={f.image} path={f.path} />
            ))}
          </div>
        )}
        {text && <div className="max-w-full rounded-2xl rounded-br-md bg-elevated px-4 py-2.5 whitespace-pre-wrap wrap-anywhere ring-1 ring-line">{text}</div>}
        <Actions text={item.text} reset={reset} sent={item.sent} />
      </div>
    </div>
  );
}

function RowBody({ item, reset, onAnswer }: RowProps) {
  switch (item.kind) {
    case "user":
      return <UserRow item={item} reset={reset} />;
    case "agent":
      return (
        <div className="group max-w-full">
          <Markdown text={item.text} />
          {item.live && <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse rounded-sm bg-accent align-middle" />}
          {!item.live && !item.step && <Actions text={item.text} reset={reset} turn={item.turn} sent={item.sent} />}
        </div>
      );
    case "cron": {
      const ok = item.cron.status === "ok";
      const at = new Date(item.cron.at);
      return (
        <div className="group max-w-full">
          <div className={`rounded-xl border px-4 py-3 ${ok ? "border-line bg-surface" : "border-err/25 bg-err/[0.06]"}`}>
            <p className="mb-2 flex items-center gap-1.5 text-xs text-muted" title={`job ${item.cron.job} · run ${item.cron.run} · ${item.cron.at}`}>
              <Clock size={13} className={ok ? "text-accent" : "text-err"} />
              <span className="font-medium text-fg-2">cron{item.cron.name ? ` · ${item.cron.name}` : ""}</span>
              <span>· {isNaN(at.getTime()) ? item.cron.at : at.toLocaleString()}</span>
              {!ok && <span className="font-mono text-err">· {item.cron.status}</span>}
            </p>
            <Markdown text={item.text} />
          </div>
          <Actions text={item.text} reset={reset} />
        </div>
      );
    }
    case "tools":
      return <ToolGroup tools={item.tools} live={!!item.live} />;
    case "plan":
      return <Plan entries={item.entries} live={!!item.live} />;
    case "ask":
      return <Ask item={item} onAnswer={onAnswer} />;
    case "meta":
      return item.error ? <Banner text={item.text} /> : <p className="text-xs text-muted">{item.text}</p>;
  }
}

/** rocky's ask_user question: choices as buttons + its own answer field (the composer answers it too; broker routes it here). */
function Ask({ item, onAnswer }: { item: Extract<Item, { kind: "ask" }>; onAnswer: (requestId: string, answer: string) => void }) {
  const [text, setText] = useState("");
  const submit = () => text.trim() && onAnswer(item.requestId, text.trim());
  return (
    <div className={`rounded-xl border px-4 py-3 ${item.open ? "border-accent-dim bg-accent-glow" : "border-line bg-surface"}`}>
      <p className="mb-1 flex items-center gap-1.5 text-xs text-muted">
        <CircleHelp size={13} className={item.open ? "text-accent" : ""} />
        <span className="font-medium text-fg-2">rocky asks</span>
        {item.open && item.deadline && <AskCountdown deadline={item.deadline} assumed={item.timeout === "default"} />}
      </p>
      <Markdown text={item.question} />
      {item.open && item.choices.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {item.choices.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => onAnswer(item.requestId, c)}
              className="rounded-full bg-elevated px-3 py-1.5 text-sm text-fg-2 ring-1 ring-line-strong transition-colors hover:bg-accent-glow hover:text-fg hover:ring-accent-dim"
            >
              {c}
            </button>
          ))}
        </div>
      )}
      {item.open && (
        <form
          className="mt-3 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            autoFocus={item.choices.length === 0}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={item.choices.length > 0 ? "Or type an answer…" : "Your answer…"}
            className="h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-input px-3 text-sm outline-none focus:border-accent"
          />
          <IconButton title="Send answer" aria-label="Send answer" type="submit" disabled={!text.trim()}>
            <ArrowUp size={16} />
          </IconButton>
        </form>
      )}
      {item.answer !== undefined && (
        <p className="mt-2 flex items-start gap-1.5 text-sm text-fg">
          <CornerDownRight size={14} className="mt-0.5 shrink-0 text-accent" />
          <span className="whitespace-pre-wrap wrap-anywhere">{item.answer}</span>
        </p>
      )}
      {item.outcome !== undefined && <p className="mt-2 font-mono text-xs text-err">{item.outcome || "closed without an answer"}</p>}
    </div>
  );
}

/** Time left until ZeroClaw stops waiting for the answer (rocky then picks a default himself). */
function AskCountdown({ deadline, assumed }: { deadline: string; assumed: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Date.parse(deadline) - now;
  return (
    <span
      title={`ZeroClaw stops waiting at ${new Date(deadline).toLocaleTimeString()}${assumed ? " (no timeout_secs in the frame: ask_user's default 300 s assumed)" : ""}`}
      className={`ml-auto flex items-center gap-1 font-mono tabular-nums ${left <= 0 ? "text-err" : left < 60_000 ? "text-warn" : "text-muted"}`}
    >
      <Clock size={12} />
      {left > 0 ? `${countdown(deadline, now)} left${assumed ? "?" : ""}` : "timing out"}
    </span>
  );
}

const tok = (n: number) => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1e3).toFixed(1)}k` : `${(n / 1e6).toFixed(2)}M`);
const pad = (n: number) => String(n).padStart(2, "0");
function dur(ms: number) {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${pad(Math.floor(s % 60))}s` : `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

/** When a message was stored, in the hover bar: time only today, with the day before that. */
function SentAt({ iso }: { iso: string }) {
  const d = new Date(iso.replace(/(\.\d{3})\d+/, "$1")); // gateway sends nanoseconds; Firefox can't parse those
  if (isNaN(d.getTime())) return null;
  return <span className="shrink-0 px-1.5 text-[11px] text-faint" title={d.toLocaleString()}>{stamp(d)}</span>;
}

/** Model · tokens (cached, or a red no-cache note; cache writes when any) · duration of a reply's turn, in the hover bar; provider only in the tooltip. */
function TurnInfo({ t }: { t: TurnModel }) {
  const tokens = t.input !== undefined && t.output !== undefined;
  const written = t.written ? `, ${tok(t.written)} written` : "";
  const resent = " (+ the reply = what the next turn re-sends)";
  const claude = t.provider === CLAUDE_PROVIDER;
  const title = [
    `Model: ${t.provider} · ${t.model}`,
    t.input !== undefined && `Input: ${t.input.toLocaleString()} tokens, summed over every model call this turn${t.cached !== undefined ? ` (${t.cached.toLocaleString()} cached)` : ""}`,
    t.written !== undefined && `Cache writes: ${t.written.toLocaleString()} tokens written to the prompt cache this turn`,
    t.first !== undefined && `First model call: ${t.first.toLocaleString()} input tokens${claude ? "" : resent}`,
    t.last !== undefined && `Last model call: ${t.last.toLocaleString()} input tokens${claude ? resent : " (incl. this turn's tool output)"}`,
    t.output !== undefined && `Output: ${t.output.toLocaleString()} tokens`,
    (t.subInput !== undefined || t.subOutput !== undefined) && `Of which subagents: ${(t.subInput ?? 0).toLocaleString()} in · ${(t.subOutput ?? 0).toLocaleString()} out`,
    t.ms !== undefined && `Turn took ${dur(t.ms)} (send to done)`,
  ].filter(Boolean).join("\n");
  return (
    <span className="shrink-0 whitespace-nowrap px-1.5 font-mono text-[11px] text-faint" title={title}>
      {t.model}
      {tokens && (
        <>
          {` · ${tok(t.input!)} in `}
          {t.cached ? `(${tok(t.cached)} cached${written})` : <span className="text-err-light">(no cached tokens{written})</span>}
          {` · ${tok(t.output!)} out`}
        </>
      )}
      {t.ms !== undefined && ` · ${dur(t.ms)}`}
    </span>
  );
}

/** Info icon next to the header title: what the auto-titler (titler agent) spent naming this conversation. Click toggles (touch has no hover). */
function TitleInfo({ runs }: { runs: TitleRun[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => (document.removeEventListener("pointerdown", close), document.removeEventListener("keydown", close));
  }, [open]);
  const sum = (k: "input" | "cached" | "output") => runs.reduce((n, r) => n + (r[k] ?? 0), 0);
  const tokens = (r: { input?: number; cached?: number; output?: number }) =>
    `${r.input !== undefined ? tok(r.input) : "?"} in${r.cached ? ` (${tok(r.cached)} cached)` : ""} · ${r.output !== undefined ? tok(r.output) : "?"} out`;
  return (
    <span ref={box} className="relative shrink-0">
      <button onClick={() => setOpen(!open)} className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-elevated hover:text-fg" title="Auto-title cost">
        <Info size={14} />
      </button>
      {open && (
        <div className="absolute top-8 left-0 z-20 w-80 max-w-[calc(100vw-2rem)] rounded-lg border border-line bg-elevated p-3 text-xs shadow-lg">
          <p className="mb-2 font-medium text-fg">
            Auto-title · {runs.length} run{runs.length === 1 ? "" : "s"}
            {runs.length > 1 && <span className="font-mono font-normal text-muted"> · total {tokens({ input: sum("input"), cached: sum("cached"), output: sum("output") })}</span>}
          </p>
          <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
            {[...runs].reverse().map((r) => (
              <li key={r.at} className="min-w-0">
                <p className="truncate text-fg-2" title={r.name}>“{r.name}”</p>
                <p className="font-mono text-[11px] text-faint" title={new Date(r.at).toLocaleString()}>
                  {stamp(new Date(r.at))} · {r.model || r.provider || "?"} · {tokens(r)}{r.ms !== undefined ? ` · ${dur(r.ms)}` : ""}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </span>
  );
}

/** Under a message, on hover (always on touch): copy its full text, reset the conversation to it (asks first), send time, turn info. One line, scrolls sideways when too wide (phone). */
function Actions({ text, reset, turn, sent }: { text: string; reset?: Reset; turn?: TurnModel; sent?: string }) {
  const [copied, setCopied] = useState<"ok" | string | null>(null);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (copied !== "ok") return;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () =>
    navigator.clipboard
      .writeText(text)
      .then(() => setCopied("ok"))
      .catch((e) => setCopied(`copy failed: ${e instanceof Error ? e.message : String(e)}`));
  const btn = "flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs transition-colors";
  const quiet = `${btn} text-muted hover:bg-elevated hover:text-fg`;

  if (confirm && reset)
    return (
      <div className="-mx-1.5 mt-0.5 flex items-center gap-1 text-xs">
        <span className="px-1.5 text-fg-2">
          Delete {reset.below} message{reset.below === 1 ? "" : "s"} below?
        </span>
        <button onClick={() => (setConfirm(false), reset.run())} className={`${btn} text-err ring-1 ring-err/40 hover:bg-err/15`}>
          <RotateCcw size={13} /> Reset to here
        </button>
        <button onClick={() => setConfirm(false)} className={quiet} title="Cancel">
          <X size={13} />
        </button>
      </div>
    );
  return (
    <div className={`-mx-1.5 mt-0.5 flex items-center gap-0.5 overflow-x-auto overscroll-x-contain whitespace-nowrap [scrollbar-width:none] *:shrink-0 transition-opacity ${copied ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100"}`}>
      <button onClick={copy} className={quiet} title="Copy message">
        {copied === "ok" ? <Check size={14} className="text-ok" /> : <Copy size={14} />}
      </button>
      {reset && (
        <button onClick={() => setConfirm(true)} className={quiet} title="Delete every message below this one, rocky's context included">
          <RotateCcw size={14} /> Reset to here
        </button>
      )}
      {copied && copied !== "ok" && <span className="px-1.5 font-mono text-err">{copied}</span>}
      {sent && <SentAt iso={sent} />}
      {turn && <TurnInfo t={turn} />}
    </div>
  );
}

/** Real error text, framed: label in sans, the message itself verbatim in mono. */
function Banner({ label, text }: { label?: string; text: string }) {
  return (
    <div className="flex gap-2.5 rounded-xl border border-err/25 bg-err/[0.06] px-3.5 py-2.5 text-sm">
      <CircleAlert size={16} className="mt-0.5 shrink-0 text-err" />
      <div className="min-w-0">
        {label && <p className="font-medium text-fg">{label}</p>}
        <p className="font-mono text-xs break-words text-err/90">{text}</p>
      </div>
    </div>
  );
}

/** Running turn parked by ZeroClaw on a provider 429: it resumes the turn itself at resume_at. Cancel = abort. */
function ParkedCard({ parked, onCancel }: { parked: Parked; onCancel: () => void }) {
  return (
    <div className="flex items-center gap-2.5 rounded-xl border border-info/25 bg-info/[0.06] px-3.5 py-2.5 text-sm">
      <Clock size={16} className="shrink-0 text-info" />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-fg">
          Waiting for {parked.provider} reset, resumes {when(parked.resume_at)}
          <span className="font-normal text-muted">
            {" "}
            · {until(parked.resume_at)} · wait {parked.park}/{parked.max_parks}
          </span>
        </p>
        <p className="font-mono text-xs break-words text-fg-2">
          ZeroClaw parked the turn on a 429{parked.window ? ` (${parked.window})` : ""}
          {parked.reset_at ? `, reset ${parked.reset_at}` : ""}; it resumes it itself
        </p>
      </div>
      <button
        onClick={onCancel}
        title="Cancel the wait: aborts the turn (Alt+S)"
        className="-mr-1 grid size-6 shrink-0 place-items-center rounded text-muted hover:bg-line-strong hover:text-fg"
      >
        <X size={14} />
      </button>
    </div>
  );
}

/** Provider ref the next turn runs on: the picked one, else rocky's default (null until loaded = unknown). */
function useProvider(picked: string | null): string | null {
  const def = useModels()?.defaultRef ?? null;
  return picked ?? def;
}

/** Menu above the schedule button: send at the next session (5 h) or weekly reset. */
function ScheduleMenu({ resets, usageError, onPick, onClose }: { resets: Usage["windows"]; usageError: string | null; onPick: (window: string) => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), onClose());
    addEventListener("mousedown", away);
    addEventListener("keydown", esc, true);
    return () => {
      removeEventListener("mousedown", away);
      removeEventListener("keydown", esc, true);
    };
  }, []);
  return (
    <div ref={box} className="absolute right-0 bottom-10 z-20 flex w-72 flex-col gap-0.5 rounded-xl border border-line-strong bg-surface p-1.5 shadow-xl shadow-black/40">
      <p className="px-2 pt-1 pb-1.5 text-xs text-faint">Send at the next reset</p>
      {resets.map((w) => (
        <button
          key={w.key}
          type="button"
          disabled={!w.resets_at || Date.parse(w.resets_at) <= Date.now()}
          onClick={() => onPick(w.key)}
          className="flex items-baseline gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-fg-2 hover:bg-elevated hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent"
        >
          <span>{w.key === "five_hour" ? "Session reset" : "Weekly reset"}</span>
          <span className="ml-auto font-mono text-xs text-muted">{w.resets_at ? `${when(w.resets_at)} · ${until(w.resets_at)}` : "not started"}</span>
        </button>
      ))}
      {!resets.length && <p className="px-2 py-1.5 font-mono text-xs break-words text-err">{usageError ? `usage: ${usageError}` : "usage not loaded yet"}</p>}
    </div>
  );
}

/** Held-back bubble (queued, next up, scheduled): dashed, with Edit = back into the composer. */
function HeldBubble({ label, text, tone, onEdit, now }: { label: React.ReactNode; text: string; tone: "info" | "muted"; onEdit: () => void; now?: { label: string; title: string; run: () => void } | null }) {
  return (
    <div className="group ml-auto flex max-w-[85%] flex-col items-end gap-1">
      <span className={`flex items-center gap-1 text-xs ${tone === "info" ? "text-info" : "text-muted"}`}>{label}</span>
      <div className={`max-w-full rounded-2xl rounded-br-md border border-dashed px-4 py-2.5 whitespace-pre-wrap wrap-anywhere text-fg-2 ${tone === "info" ? "border-info/40 bg-info/[0.06]" : "border-line-strong bg-elevated/40"}`}>
        {previewText(issueSummary(text))}
      </div>
      <button
        onClick={onEdit}
        title="Take it out, back into the composer"
        className="flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted opacity-0 transition-colors group-hover:opacity-100 hover:bg-elevated hover:text-fg pointer-coarse:opacity-100"
      >
        <Pencil size={13} /> Edit
      </button>
      {now && (
        <button
          onClick={now.run}
          title={now.title}
          className="flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted opacity-0 transition-colors group-hover:opacity-100 hover:bg-elevated hover:text-fg pointer-coarse:opacity-100"
        >
          <Send size={13} /> {now.label}
        </button>
      )}
    </div>
  );
}

/** Outbox items without a time (ZeroClaw's, or someclaw's for claude threads = sender): sent one turn each once the
 * conversation is free (and its provider isn't rate limited). held: paused after a failed/stopped turn, Resume sends on. full: the provider's current hold:
 * idle, they wait for its reset (labeled held, never "next": there's no turn they'd follow). */
function OutboxList({ outbox, sender, running, full, onNow, onCancel, onEdit }: { outbox: Outbox; sender: string; running: boolean; full: { label: string; at: string } | null; onNow: () => void; onCancel: () => void; onEdit: (item: Outbox["items"][number]) => void }) {
  const n = outbox.items.length;
  const wait = outboxWait(outbox, running, full);
  return (
    <div className="flex flex-col gap-2">
      {outbox.items.map((q, i) => (
        <HeldBubble
          key={q.id}
          tone={wait.kind === "limit" ? "info" : "muted"}
          label={
            wait.kind === "limit" ? (
              <span title={new Date(wait.at).toLocaleString()} className="flex items-center gap-1">
                <Clock size={12} /> {outboxItemLabel(i, q.source, wait)} · until {when(wait.at)} · {until(wait.at)}
              </span>
            ) : (
              <>
                <ListOrdered size={12} /> {outboxItemLabel(i, q.source, wait)}
              </>
            )
          }
          text={q.text}
          onEdit={() => onEdit(q)}
        />
      ))}
      {outbox.held ? (
        <div className="flex items-center gap-2.5 rounded-xl border border-err/25 bg-err/[0.06] px-3.5 py-2.5 text-sm">
          <CircleAlert size={16} className="shrink-0 text-err" />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-fg">Paused: {n === 0 ? "new messages wait" : n === 1 ? "this message waits" : `these ${n} wait`} (last turn failed or was stopped)</p>
            <p className="font-mono text-xs break-words text-err/90">{outbox.held}</p>
          </div>
          <button onClick={onNow} title={`Resume: ${sender} sends the next one`} className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-fg-2 ring-1 ring-line-strong transition-colors hover:bg-elevated hover:text-fg">
            <Send size={13} /> Resume
          </button>
          {n > 0 && (
            <button onClick={onCancel} title="Cancel: back into the composer" className="-mr-1 grid size-6 shrink-0 place-items-center rounded text-muted hover:bg-line-strong hover:text-fg">
              <X size={14} />
            </button>
          )}
        </div>
      ) : wait.kind === "turn" ? null : wait.kind === "limit" ? (
        <p className="ml-auto text-xs text-faint">
          {wait.label} limit full: {sender} sends {n === 1 ? "it" : "them"} once it resets, {when(wait.at)} ({until(wait.at)})
        </p>
      ) : (
        <p className="ml-auto text-xs text-faint">{sender} sends {n === 1 ? "it" : "them"} when free (and the provider isn't rate limited)</p>
      )}
    </div>
  );
}

/** Outbox items with a time: scheduled for a usage window's reset, or typed while that window was full.
 * Now: send when free (a full window: only on extra usage). */
function ScheduledList({ list, usage, onNow, onEdit }: { list: Scheduled[]; usage: Usage | null; onNow: (s: Scheduled) => void; onEdit: (s: Scheduled) => void }) {
  const extra = usage?.extra;
  const money = (n: number) => n.toLocaleString(undefined, { style: "currency", currency: extra?.currency || "EUR" });
  const full = (usage?.windows ?? []).some((w) => w.percent >= 100);
  const now = !full
    ? { label: "Now", title: "Send when the conversation is free instead of at this time" }
    : extra?.available
      ? { label: "Now · extra usage", title: `Runs on extra usage (paid credits past the plan limit): ${money(extra.used)} used this month${extra.limit !== null ? ` of ${money(extra.limit)}` : ", no monthly cap set"}` }
      : null;
  return (
    <div className="flex flex-col gap-2">
      {list.map((s) => (
        <HeldBubble
          key={s.id}
          tone="info"
          label={<span title={new Date(s.at).toLocaleString()} className="flex items-center gap-1"><CalendarClock size={12} /> {s.label ? `${s.label} reset` : "scheduled"} · {when(s.at)} · {until(s.at)}</span>}
          text={s.text}
          onEdit={() => onEdit(s)}
          now={now && { ...now, run: () => onNow(s) }}
        />
      ))}
    </div>
  );
}

function Thinking() {
  return (
    <div className="flex h-6 items-center gap-1" title="rocky is working">
      {[0, 150, 300].map((d) => (
        <span key={d} style={{ animationDelay: `${d}ms` }} className="size-1.5 animate-bounce rounded-full bg-accent/70" />
      ))}
    </div>
  );
}

function Empty() {
  return (
    <div className="flex flex-col items-center gap-3 pt-[18vh] text-center">
      <img src="/rocky-192.png" alt="" className="size-12 rounded-xl ring-1 ring-accent-dim" />
      <p className="text-lg font-medium">What's up?</p>
      <p className="text-sm text-muted">New conversation with rocky</p>
    </div>
  );
}
