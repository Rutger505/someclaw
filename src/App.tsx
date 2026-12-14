import { CircleAlert, X } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { clearToken, getToken, pair, pollPairing, requestPairing } from "./lib/gateway";
import { cacheClear } from "./lib/cache";
import { useVersionReload } from "./lib/useVersionReload";
import { useBroker } from "./lib/broker";
import { COMPOSER_KEYS, KEYMAP, useShortcuts } from "./lib/shortcuts";
import { fieldKeepsPageKeys } from "./lib/scroll";
import { Chat, type ChatHandle } from "./components/Chat";
import { Kbd, Sidebar, type SidebarHandle } from "./components/Sidebar";
import { ReloadBanner } from "./components/ReloadBanner";
import { groups } from "./lib/groups";
import { useIssue, useTodos } from "./lib/todos";
import type { IssueRef } from "../shared/todos";
import { initialNav, nav, routeFromHash } from "./lib/nav";
import { useQuestionAlerts } from "./lib/notify";

export const DASHBOARD_URL = "https://zeroclaw.homelab.rutgerpronk.com";

export function App() {
  // No upfront token check (a round trip before anything renders): a rejected token closes the broker socket, which
  // lands in onUnauthorized.
  const [auth, setAuth] = useState<"paired" | "unpaired">(() => (getToken() ? "paired" : "unpaired"));
  if (auth === "unpaired") return <Pair onPaired={() => setAuth("paired")} />;
  return (
    <Shell
      onUnauthorized={() => {
        clearToken();
        cacheClear();
        setAuth("unpaired");
      }}
    />
  );
}

// The open conversation lives in the URL hash: reload keeps it, back/forward switch. No hash: the new-conversation slot,
// one id from the server shared by all devices (same draft on phone and PC), so a bookmark/PWA start opens it.
/** Tailwind md: the sidebar docks beside the chat instead of overlaying it. */
const wideQuery = matchMedia("(min-width: 768px)");

/** Open conversation from the hash; a `gw_<id>` hash (gateway session key) is rewritten in place to the bare id. */
const hashId = () => {
  const id = routeFromHash(location.hash);
  if (id && decodeURIComponent(location.hash.slice(1)) !== id) {
    console.debug(`someclaw: hash ${location.hash} → #${id}`);
    history.replaceState(history.state, "", `#${encodeURIComponent(id)}`);
  }
  return id;
};

function Shell({ onUnauthorized }: { onUnauthorized: () => void }) {
  // route, picked issue, issue panel: one reducer (src/lib/nav.ts), so "new" resets them together
  const [{ route, issue, issueView }, go] = useReducer(nav, null, () => initialNav(hashId()));
  const [freshId, setFreshId] = useState(() => localStorage.getItem("fresh") ?? "");
  const openId = route ?? freshId;
  const { list, listError, snap, link, errors, dismissError, send, deliver, usage, limits, found, search, fresh } = useBroker(openId, onUnauthorized);
  useEffect(() => setFreshId(fresh), [fresh]);
  /** Search hit to scroll to once that conversation's history is in; n: a repeat click scrolls again. */
  const [jump, setJump] = useState<{ id: string; at: number; n: number } | null>(null);
  const side = useRef<SidebarHandle>(null);
  // Wide: docked, open unless closed there before (only wide toggles persist). Narrow: overlay, starts closed.
  // Crossing the breakpoint resets it, so a docked sidebar never lingers as an overlay.
  const [sidebar, setSidebar] = useState(() => wideQuery.matches && localStorage.getItem("sidebar") !== "0");
  useEffect(() => {
    const onChange = () => setSidebar(wideQuery.matches && localStorage.getItem("sidebar") !== "0");
    wideQuery.addEventListener("change", onChange);
    return () => wideQuery.removeEventListener("change", onChange);
  }, []);
  const [help, setHelp] = useState(false);
  const [draftEmpty, setDraftEmpty] = useState(true);
  const chat = useRef<ChatHandle>(null);
  const conv = list?.find((c) => c.id === openId);

  useVersionReload(draftEmpty);

  // Open GitHub issues, always in the sidebar (also loaded while it's closed: Ctrl+Shift+1-9 works then too).
  const todos = useTodos();
  const { active, issues, threads, surfaced, numbered } = groups(list, todos.todos);
  // issueView: conversation whose issue panel is open (Ctrl+Shift+1 in a conversation started from an issue).
  // issue: picked as the new conversation's context; fetched in full right away, dropped once in a conversation.
  const issueState = useIssue(issue);

  const closeOverlay = () => {
    if (!wideQuery.matches) setSidebar(false);
  };
  /** null: the new-conversation slot (a picked issue stays). */
  const open = (id: string | null) => {
    go({ type: "open", id });
    closeOverlay();
  };
  /** New-conversation button / shortcut: always a blank slot, also from the issue slot or an issue panel. */
  const openNew = () => {
    console.debug(`new conversation (from ${route ?? (issue ? `issue ${issue.repo}#${issue.number}` : "slot")})`);
    go({ type: "new" });
    closeOverlay();
    requestAnimationFrame(() => chat.current?.focus());
  };
  /** Archiving the open conversation leaves it for the blank slot: it's hidden from the sidebar, so anything sent
   * there afterwards would land out of sight. */
  const setArchived = (id: string, archived: boolean) => {
    send({ type: "archive", id, archived });
    if (archived && id === route) {
      console.info(`archived the open conversation ${id}: back to the new-conversation slot`);
      go({ type: "archived", id });
    }
  };
  /** Like a new conversation, with the issue as context; the composer gets the focus. */
  const openIssue = (ref: IssueRef) => {
    go({ type: "issue", ref });
    closeOverlay();
    requestAnimationFrame(() => chat.current?.focus());
  };
  useEffect(() => {
    if (hashId() !== route) history.pushState(null, "", route ? `#${encodeURIComponent(route)}` : location.pathname + location.search);
  }, [route]);
  useEffect(() => {
    const onHash = () => go({ type: "open", id: hashId() });
    addEventListener("hashchange", onHash);
    addEventListener("popstate", onHash);
    return () => (removeEventListener("hashchange", onHash), removeEventListener("popstate", onHash));
  }, []);
  useEffect(() => {
    if (wideQuery.matches) localStorage.setItem("sidebar", sidebar ? "1" : "0");
  }, [sidebar]);
  // tab title (+ "(n?)" and a favicon dot while rocky waits on answers), question notifications
  useQuestionAlerts(list, openId, conv ? `${conv.name ?? "Rocky"} · Rocky` : "Rocky", open);

  useShortcuts((action, e) => {
    // The list the user sees, in sidebar order: active, issue conversations, archived ones with activity, other archived
    // ones only when open.
    const shown = [...active, ...threads, ...surfaced];
    const order = conv && !shown.includes(conv) ? [...shown, conv] : shown;
    const at = order.findIndex((c) => c.id === openId);
    switch (action) {
      case "open-n": {
        const c = numbered[Number(e.code.slice(-1)) - 1];
        if (c) open(c.id);
        return;
      }
      case "issue-n": {
        const n = Number(e.code.slice(-1));
        // In a conversation started from an issue, Ctrl+Shift+1 is that issue (the sidebar's #1 is a click away).
        if (n === 1 && conv?.issue) {
          console.debug(`issue panel ${issueView === openId ? "closed" : "opened"} for ${openId}`);
          return go({ type: "issue-view", id: issueView === openId ? null : openId });
        }
        const i = issues.flatMap((r) => r.issues).find((x) => x.k === n);
        if (i) openIssue(i.ref);
        return;
      }
      case "new":
        return openNew();
      case "next":
      case "prev": {
        const c = order[at < 0 ? 0 : at + (action === "next" ? 1 : -1)];
        if (c) open(c.id);
        return;
      }
      case "archive":
        if (conv) setArchived(conv.id, !conv.archived);
        return;
      case "rename":
        return chat.current?.rename();
      case "close":
        if (help) return setHelp(false);
        if (issueView === openId) return go({ type: "issue-view", id: null });
        return false; // popovers, rename field, search handle their own Esc
      case "abort":
        // always consumed (Firefox would open its History menu), also when there's nothing to stop
        if (conv?.status !== "running") return;
        if (chat.current) return chat.current.stop();
        return send({ type: "abort", id: openId });
      case "sidebar":
        return setSidebar((x) => !x);
      case "focus":
        return chat.current?.focus();
      case "search":
        if (side.current) return side.current.search();
        setSidebar(true);
        return void requestAnimationFrame(() => side.current?.search());
      case "refresh-issues":
        return todos.refresh();
      case "help":
        return setHelp((x) => !x);
      case "scroll-half-up":
      case "scroll-half-down":
      case "scroll-page-up":
      case "scroll-page-down":
        if (action.startsWith("scroll-page") && fieldKeepsPageKeys(document.activeElement)) return false;
        // no message list (e.g. the issue slot without a conversation): the browser keeps the key
        return chat.current?.scroll(action, e.repeat) ?? false;
    }
  });

  return (
    <div className="relative flex h-full">
      {sidebar && (
        // Mobile: the sidebar overlays the chat; tapping beside it closes it.
        <div className="absolute inset-0 z-20 bg-black/40 md:hidden" onClick={() => setSidebar(false)} />
      )}
      {sidebar && (
        <div className="absolute inset-y-0 left-0 z-20 shadow-2xl md:static md:shadow-none">
          <Sidebar
            ref={side}
            usage={usage}
            limits={limits}
            found={found}
            onSearch={search}
            onJump={(id, at) => {
              open(id);
              setJump((j) => ({ id, at, n: (j?.n ?? 0) + 1 }));
            }}
            list={list}
            listError={listError}
            link={link}
            openId={openId}
            onOpen={open}
            onNew={openNew}
            onArchive={setArchived}
            onHelp={() => setHelp(true)}
            todos={todos}
            issueOpen={route ? null : issue}
            onIssue={openIssue}
          />
        </div>
      )}
      <div className="flex h-full min-w-0 flex-1 flex-col">
        <ReloadBanner busy={!!list?.some((c) => c.status === "running" && !c.parked)} deliver={deliver} />
        <Chat
          ref={chat}
          id={openId}
          conv={conv}
          snap={snap}
          send={send}
          deliver={deliver}
          usage={usage}
          limits={limits}
          jump={jump?.id === openId ? jump : null}
          onDraft={setDraftEmpty}
          onToggleSidebar={() => setSidebar((x) => !x)}
          onSent={() => go({ type: "sent", id: openId })}
          onNew={openNew}
          // overlay sidebar (narrow screens) covers the composer the files went into
          onDropped={() => !wideQuery.matches && setSidebar(false)}
          issue={!route && issue ? { ref: issue, ...issueState } : null}
          onIssueRemove={() => go({ type: "issue-remove" })}
          issueView={issueView === openId && !!conv?.issue}
          onIssueView={(on) => go({ type: "issue-view", id: on ? openId : null })}
        />
      </div>

      {errors.length > 0 && (
        <div className="absolute top-4 right-4 z-30 flex w-96 max-w-[calc(100%-2rem)] flex-col gap-2">
          {errors.slice(-4).map((e) => (
            <div key={e.id} className="flex gap-2.5 rounded-xl border border-err/30 bg-elevated px-3.5 py-2.5 shadow-xl shadow-black/30">
              <CircleAlert size={16} className="mt-0.5 shrink-0 text-err" />
              <p className="min-w-0 flex-1 font-mono text-xs break-words text-err/90">{e.message}</p>
              <button onClick={() => dismissError(e.id)} title="Dismiss" className="-m-1 grid size-6 shrink-0 place-items-center rounded text-muted hover:bg-line-strong hover:text-fg">
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      {help && <Help onClose={() => setHelp(false)} />}
    </div>
  );
}

function Help({ onClose }: { onClose: () => void }) {
  const rows = [...KEYMAP.map(({ keys, label }) => ({ keys, label })), ...COMPOSER_KEYS];
  return (
    <div onClick={onClose} className="absolute inset-0 z-40 flex items-center justify-center bg-base/70 backdrop-blur-sm">
      <div onClick={(e) => e.stopPropagation()} className="w-[26rem] rounded-2xl border border-line-strong bg-surface p-5 shadow-2xl shadow-black/40">
        <div className="mb-4 flex items-center">
          <p className="font-semibold">Keyboard shortcuts</p>
          <button onClick={onClose} className="ml-auto grid size-7 place-items-center rounded-md text-muted hover:bg-elevated hover:text-fg">
            <X size={16} />
          </button>
        </div>
        <div className="flex flex-col gap-1.5">
          {rows.map((r) => (
            <div key={r.keys} className="flex items-center justify-between gap-4 text-sm">
              <span className="text-fg-2">{r.label}</span>
              <Kbd className="text-[11px] text-fg-2">{r.keys}</Kbd>
            </div>
          ))}
        </div>
        <p className="mt-4 text-xs leading-relaxed text-muted">Numbers in the sidebar are the Ctrl+1-9 (conversations, then those under an issue) and Ctrl+Shift+1-9 (issues) targets. In a conversation started from an issue, Ctrl+Shift+1 shows that issue. Those only reach the page in an app window (Chromium --app / Omarchy web app); browser tabs keep them.</p>
      </div>
    </div>
  );
}

function Pair({ onPaired }: { onPaired: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 overflow-y-auto px-6 py-8 text-center">
      <img src="/rocky-192.png" alt="" className="size-12 rounded-xl ring-1 ring-accent-dim" />
      <p className="text-lg font-medium">Pair Rocky</p>
      <form
        className="flex flex-col items-center gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          pair(code.trim()).then(onPaired, (err) => setError(err.message));
        }}
      >
        <p className="text-sm text-fg-2">
          Enter a pairing code from <code className="rounded bg-code px-1.5 py-0.5 font-mono text-[13px] text-accent-light">zeroclaw gateway get-paircode --new</code>
        </p>
        <input
          autoFocus
          value={code}
          onChange={(e) => setCode(e.target.value)}
          className="h-11 w-64 rounded-xl border border-line-strong bg-input px-3 text-center font-mono text-lg tracking-[0.3em] outline-none focus:border-accent"
        />
        {error && <p className="max-w-md font-mono text-xs break-words text-err">{error}</p>}
      </form>
      <p className="text-xs text-muted">or</p>
      <ApprovalPair onPaired={onPaired} />
    </div>
  );
}

/** No shell at hand: ask rocky (WhatsApp) to approve this browser. See server/pairing.ts. */
function ApprovalPair({ onPaired }: { onPaired: () => void }) {
  const [req, setReq] = useState<{ id: string; code: string } | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!req) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await pollPairing(req.id);
        if (stop) return;
        if (r.status === "approved" && r.pairing_code) {
          setStatus("approved, pairing...");
          await pair(r.pairing_code);
          onPaired();
          return;
        }
        if (r.status === "denied" || r.status === "expired") {
          setError(`request ${req.code} ${r.status}`);
          setReq(null);
          return;
        }
      } catch (e) {
        if (stop) return;
        setStatus(e instanceof Error ? e.message : String(e)); // keep polling: someclaw restarting
      }
      if (!stop) setTimeout(tick, 2000);
    };
    const t = setTimeout(tick, 2000);
    return () => { stop = true; clearTimeout(t); };
  }, [req, onPaired]);

  if (!req)
    return (
      <div className="flex flex-col items-center gap-2">
        <button
          type="button"
          onClick={() => {
            setError("");
            setStatus("");
            requestPairing().then(setReq, (e) => setError(e.message));
          }}
          className="h-10 rounded-xl border border-line-strong px-4 text-sm text-fg-2 hover:border-accent hover:text-fg"
        >
          Ask rocky to approve this browser
        </button>
        {error && <p className="max-w-md font-mono text-xs break-words text-err">{error}</p>}
      </div>
    );
  return (
    <div className="flex flex-col items-center gap-2">
      <p className="text-sm text-fg-2">Send rocky (WhatsApp):</p>
      <p className="rounded-xl bg-code px-4 py-2 font-mono text-lg text-accent-light select-all">approve pairing {req.code}</p>
      <p className="text-xs text-muted">Waiting for approval, expires in 10 min. {status}</p>
    </div>
  );
}
