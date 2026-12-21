import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientMsg, Delivered, Engine, Conversation, GatewayEvent, ServerMsg, ToolLog, HistoryMessage, TurnModel, Usage, Limits, SearchResult } from "../../shared/protocol";
import { WS_UNAUTHORIZED } from "../../shared/protocol";
import { getToken } from "./gateway";
import { ACK_MS, closeReason, connectTimeout, PING_ACK_MS, PING_MS, retryDelay } from "./reconnect";
import { configStore, modelsPushed, versionStore } from "./pushed";
import { todosPushed } from "./todos";
import { cacheGet, cachePut } from "./cache";
import { onAway } from "./away";
import { useExpiry } from "./autodismiss";
import { disconnectDrafts, remoteDraft, setDrafts } from "./drafts";
import { expired, GIVE_UP_MS, GRACE_MS, nextExpiry, onLost, resendMsg, type Action } from "./actions";
import { addPatch, applyList, applySnap, failure, patchFor, unreflected, type Patch } from "./optimistic";

/** stale: from the page-load cache (src/lib/cache.ts), the broker's fresh one hasn't arrived yet. */
export type Snapshot = { stale?: true } & { id: string; history: HistoryMessage[]; tools: ToolLog[]; turns: TurnModel[]; turn: GatewayEvent[]; historyError: string | null; model: string | null;
  /** Absent in page-load caches of older versions (= zeroclaw). */
  engine?: Engine };
export type Link = "connecting" | "open" | "closed";
export type Search = { q: string; results: SearchResult[]; error: string | null; loading: boolean };

export type DeliverOptions = {
  /** No error toast (the caller shows its own, or drafts: still unsynced, sent again on reconnect). */
  quiet?: boolean;
  /** The broker has it. */
  onAck?: () => void;
};
export type Deliver = (m: ClientMsg & Delivered, opts?: DeliverOptions) => Promise<void>;

type InFlight = Action & DeliverOptions & { m: ClientMsg & Delivered; resolve: () => void; reject: (e: Error) => void; sentAt: number; ackMs?: number; timer?: Timer };

/** Toast in the corner. link: the broker socket is down (stays until it reconnects); the rest auto-dismisses. */
export type BrokerError = { id: number; message: string; link?: true };

/** One /someclaw/ws socket to the broker: conversation list for the sidebar + the open conversation ("" = none yet).
 * Also syncs composer drafts (lib/drafts.ts) and returns `fresh`, the id of the shared new-conversation slot. */
export function useBroker(openId: string, onUnauthorized: () => void) {
  const [fresh, setFresh] = useState(() => localStorage.getItem("fresh") ?? "");
  const [list, setList] = useState<Conversation[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [link, setLink] = useState<Link>("connecting");
  const [usage, setUsage] = useState<Usage | null>(null);
  const [limits, setLimits] = useState<Limits | null>(null);
  const [found, setFound] = useState<Search | null>(null);
  const seq = useRef(0);
  const [errors, setErrors] = useState<BrokerError[]>([]);
  // Failed sends/actions clear after ERROR_TTL_MS; the link error stays until the socket is back (onopen drops it).
  const errorSeq = useRef(0);
  const expiry = useExpiry<number>("broker", (id) => setErrors((x) => x.filter((e) => e.id !== id)));
  const pushError = useCallback((message: string) => {
    const id = ++errorSeq.current;
    setErrors((x) => [...x, { id, message }]);
    expiry.start(id);
  }, [expiry]);
  const ws = useRef<WebSocket>(null);
  const openRef = useRef(openId);
  openRef.current = openId;

  // Optimistic overlay (lib/optimistic.ts): list + snap stay exactly what the broker pushed (and what's cached), the
  // hook returns them with the patches of unanswered/unreflected actions applied.
  const [patches, setPatches] = useState<ReadonlyMap<string, Patch>>(() => new Map());
  const base = useRef({ list, snap });
  base.current = { list, snap };
  const dropPatch = (nonce: string) =>
    setPatches((p) => {
      if (!p.has(nonce)) return p;
      const next = new Map(p);
      next.delete(nonce);
      return next;
    });

  // Every mutating message until the broker answers done/rejected (lib/actions.ts). A phone that slept or switched
  // networks can keep a dead socket that still reads OPEN: no ack in ACK_MS drops it (and reconnects). A lost socket
  // keeps the unanswered ones and resends them with the same nonce on the next open: the broker answers a nonce it
  // has seen with its original outcome. GIVE_UP_MS without an answer: unacked ones fail, acked ones resolve (the
  // broker has them). Drafts keep their own dirty state instead (lib/drafts.ts).
  const drop = useRef<(sock: WebSocket, why: string) => void>(() => {});
  const actions = useRef(new Map<string, InFlight>());
  const giveUpTimer = useRef<Timer>(undefined);
  const settle = (nonce: string, error: string | null) => {
    const a = actions.current.get(nonce);
    if (!a) return;
    actions.current.delete(nonce);
    clearTimeout(a.timer);
    const ms = Math.round(performance.now() - a.sentAt);
    const acked = a.ackMs === undefined ? "" : `, ack ${a.ackMs} ms`;
    if (error === null) {
      console.debug(`action ${a.m.type} ${nonce}: done in ${ms} ms${acked}`);
      // Kept until a push reflects it (the list push is debounced), at most GRACE_MS: no flicker back in between.
      setTimeout(() => dropPatch(nonce), GRACE_MS);
      return a.resolve();
    }
    console.warn(`action ${a.m.type} ${nonce}: failed after ${ms} ms${acked} (${error}), rolled back`);
    dropPatch(nonce);
    if (!a.quiet) pushError(failure(a.m.type, error));
    a.reject(new Error(error));
  };
  const armGiveUp = () => {
    clearTimeout(giveUpTimer.current);
    const ms = nextExpiry(actions.current, Date.now());
    if (ms === null) return;
    giveUpTimer.current = setTimeout(() => {
      const { resolve, reject } = expired(actions.current, Date.now());
      for (const n of resolve) {
        console.warn(`action ${actions.current.get(n)?.m.type} ${n}: no answer ${GIVE_UP_MS / 1000} s after the socket dropped, acked so the broker has it: resolved`);
        settle(n, null);
      }
      for (const n of reject) settle(n, `no answer ${GIVE_UP_MS / 1000} s after the socket dropped`);
      armGiveUp();
    }, ms);
  };
  const transmit = (nonce: string, a: InFlight) => {
    const sock = ws.current;
    if (sock?.readyState !== WebSocket.OPEN) return false;
    clearTimeout(a.timer);
    if (!a.acked) a.timer = setTimeout(() => actions.current.get(nonce)?.acked === false && drop.current(sock, `no ack in ${ACK_MS / 1000} s (${a.m.type})`), ACK_MS);
    sock.send(JSON.stringify(resendMsg(a.m, nonce, a.acked)));
    return true;
  };
  const lose = (why: string) => {
    const { resolve, reject, kept } = onLost(actions.current, Date.now());
    resolve.forEach((n) => settle(n, null));
    reject.forEach((n) => settle(n, why));
    for (const n of kept) clearTimeout(actions.current.get(n)?.timer);
    if (kept.length) console.warn(`broker: ${kept.length} unanswered action(s) kept to resend after the reconnect (${why})`);
    armGiveUp();
  };
  const resend = () => {
    for (const [n, a] of actions.current) {
      console.warn(`action ${a.m.type} ${n}: resent after reconnect (${a.acked ? "acked before" : "not acked"})`);
      transmit(n, a);
    }
  };
  /** Sends a mutating message; resolves once the broker handled it, rejects (error shown unless quiet) when it
   * refused it or never answered. Its optimistic patch (if any) shows in the same render as the call. */
  const deliver = useCallback<Deliver>((m, opts = {}) => {
    const retry = m.type !== "draft";
    if (!retry && ws.current?.readyState !== WebSocket.OPEN) {
      if (!opts.quiet) pushError(failure(m.type, "not connected"));
      return Promise.reject(new Error("not connected"));
    }
    const nonce = crypto.randomUUID();
    const patch = patchFor(m, base.current.list, base.current.snap);
    if (patch) setPatches((p) => addPatch(p, nonce, patch));
    return new Promise<void>((resolve, reject) => {
      const a: InFlight = { ...opts, m, resolve, reject, acked: false, retry, lostAt: null, sentAt: performance.now() };
      actions.current.set(nonce, a);
      if (m.type !== "draft") console.debug(`action ${m.type} ${nonce}: sent${patch ? ` (optimistic ${patch.kind})` : ""}`);
      if (transmit(nonce, a)) return;
      console.warn(`action ${m.type} ${nonce}: not connected, sent on reconnect`);
      a.lostAt = Date.now();
      armGiveUp();
    });
  }, [pushError]);

  // The socket's lifecycle; timings in lib/reconnect.ts. A lost socket reconnects right away, then a few fast retries,
  // then jittered backoff (max BACKOFF_MAX_MS); each attempt's connect timeout escalates 2 → 4 → 8 s. Liveness: a ping
  // every PING_MS while the tab is visible (and on visible/focus); any frame counts as alive, none in PING_ACK_MS after
  // a ping drops the socket. `online` always opens a fresh one (the old one may be bound to the network that's gone).
  // Every loss and reconnect is logged (reason, outage duration, attempt) so flaky links (trains) can be measured.
  useEffect(() => {
    let stopped = false;
    let retry: Timer | undefined;
    let connectTimer: Timer | undefined;
    /** Deadline of the outstanding ping; any inbound frame clears it. */
    let pingTimer: Timer | undefined;
    let pinging: Timer | undefined;
    /** Consecutive failed attempts since the last open: sets connect timeout + backoff. */
    let failures = 0;
    /** Current outage (null = connected, or not lost yet). */
    let outage: { since: number; reason: string } | null = null;
    const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

    const alive = () => {
      clearTimeout(pingTimer);
      pingTimer = undefined;
    };

    const connect = () => {
      clearTimeout(retry);
      retry = undefined;
      setLink("connecting");
      const q = new URLSearchParams({ token: getToken() ?? "" });
      const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/someclaw/ws?${q}`);
      ws.current = sock;
      let opened = false;
      const timeout = connectTimeout(failures);
      connectTimer = setTimeout(() => dropSock(sock, `connect timeout ${timeout / 1000} s`), timeout);
      sock.onopen = () => {
        clearTimeout(connectTimer);
        opened = true;
        if (outage) console.info(`broker: reconnected after ${secs(Date.now() - outage.since)} (attempt ${failures + 1}, lost: ${outage.reason})`);
        else console.info("broker: connected");
        outage = null;
        failures = 0;
        setLink("open");
        // Reconnected (e.g. someclaw deploy restart): the close errors are resolved.
        setErrors((x) => x.filter((e) => !e.link));
        sock.send(JSON.stringify({ type: "subscribe", id: openRef.current || null } satisfies ClientMsg));
        resend();
      };
      sock.onclose = (e) => lost(sock, opened, closeReason(e.code, e.reason), e.code);
      sock.onmessage = (e) => {
        alive();
        receive(JSON.parse(e.data));
      };
      socks.set(sock, () => opened);
    };
    /** Whether each socket ever opened (a lost open socket starts an outage, a failed attempt continues one). */
    const socks = new WeakMap<WebSocket, () => boolean>();

    /** Drops a socket that's silent or superseded now: a dead one's close handshake can hang for minutes. Its late
     * messages (an ack included) are ignored: unanswered actions go out again on the next socket. */
    const dropSock = (sock: WebSocket, why: string, now = false) => {
      if (ws.current !== sock) return;
      sock.onopen = sock.onmessage = sock.onclose = null;
      sock.close(4000, why.slice(0, 100));
      lost(sock, socks.get(sock)?.() ?? false, why, 4000, now);
    };
    drop.current = dropSock;

    const lost = (sock: WebSocket, opened: boolean, why: string, code: number, now = false) => {
      if (stopped || ws.current !== sock) return;
      clearTimeout(connectTimer);
      alive();
      if (code === WS_UNAUTHORIZED) {
        console.warn("broker: pairing token rejected (4001), back to pairing");
        stopped = true;
        return onUnauthorized();
      }
      disconnectDrafts();
      lose(why);
      setLink("closed");
      if (opened || !outage) {
        outage = { since: Date.now(), reason: why };
        failures = 0;
        console.warn(`broker: socket lost (${why}), reconnecting`);
      } else {
        failures++;
      }
      const attempt = failures + 1;
      const wait = now ? 0 : retryDelay(attempt);
      if (failures) console.warn(`broker: attempt ${failures} failed (${why}), down ${secs(Date.now() - outage.since)}, attempt ${attempt} in ${wait} ms (connect timeout ${connectTimeout(failures) / 1000} s)`);
      // One link error per outage, not one per fast retry.
      setErrors((x) => [...x.filter((y) => !y.link), { id: ++errorSeq.current, message: `broker socket ${why}, reconnecting (attempt ${attempt})`, link: true }]);
      retry = setTimeout(connect, wait);
    };

    // Liveness. Ping only while visible: a hidden tab's timers are throttled and nobody looks at it.
    const ping = (why: string) => {
      const sock = ws.current;
      if (stopped || pingTimer || sock?.readyState !== WebSocket.OPEN) return;
      pingTimer = setTimeout(() => {
        pingTimer = undefined;
        dropSock(sock, `no frame ${PING_ACK_MS / 1000} s after ping (${why})`);
      }, PING_ACK_MS);
      sock.send(JSON.stringify({ type: "ping", nonce: crypto.randomUUID() } satisfies ClientMsg));
    };
    /** Back in view / focused: ping an open socket, connect now while waiting out a backoff. */
    const nudge = (why: string) => {
      if (stopped || !ws.current) return; // no socket: left the page (away.ts reconnects on back)
      if (ws.current.readyState === WebSocket.OPEN) return ping(why);
      if (retry) {
        console.info(`broker: ${why}, retrying now instead of in the backoff`);
        connect();
      }
    };
    const pings = () => {
      clearInterval(pinging);
      pinging = document.visibilityState === "visible" ? setInterval(() => ping("interval"), PING_MS) : undefined;
    };
    const visibility = () => {
      pings();
      if (document.visibilityState === "visible") nudge("visible");
      else alive(); // no deadline while hidden
    };
    const focus = () => nudge("focus");
    const online = () => {
      const sock = ws.current;
      if (stopped || !sock) return;
      console.info("broker: online, opening a fresh socket");
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) dropSock(sock, "network online", true);
      else connect();
    };
    pings();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", focus);
    window.addEventListener("online", online);

    const receive = (m: ServerMsg) => {
      switch (m.type) {
        case "hello":
        case "version":
          versionStore.set(m.version);
          break;
        case "todos":
          todosPushed(m.todos);
          break;
        case "config":
          configStore.set(m.config);
          break;
        case "models":
          modelsPushed(m.models);
          break;
        case "conversations":
          setList(m.list);
          setListError(m.listError);
          break;
        case "snapshot":
          if (m.id === openRef.current) setSnap(m);
          break;
        case "event":
          if (m.id !== openRef.current) break;
          setSnap((s) => {
            if (!s || s.id !== m.id) return s;
            const ev = m.event;
            const last = s.turn.at(-1);
            if (ev.type === "chunk" && last?.type === "chunk")
              return { ...s, turn: [...s.turn.slice(0, -1), { ...last, content: String(last.content ?? "") + String(ev.content ?? "") }] };
            return { ...s, turn: [...s.turn, ev] };
          });
          break;
        case "drafts":
          setFresh(m.fresh);
          setDrafts(m.drafts, (id, draft) => deliver({ type: "draft", id, draft }, { quiet: true }));
          break;
        case "draft":
          remoteDraft(m.id, m.draft);
          break;
        case "fresh":
          setFresh(m.id);
          break;
        case "usage":
          setUsage(m.usage);
          setLimits(m.limits ?? null); // older server: no limits
          break;
        case "search":
          if (m.seq === seq.current) setFound({ q: m.q, results: m.results, error: m.error, loading: false });
          break;
        case "ack": {
          const a = actions.current.get(m.nonce);
          if (!a) break;
          a.lostAt = null;
          if (a.acked) break;
          a.acked = true;
          a.ackMs = Math.round(performance.now() - a.sentAt);
          clearTimeout(a.timer);
          a.onAck?.();
          break;
        }
        case "done":
          settle(m.nonce, null);
          break;
        case "rejected":
          settle(m.nonce, m.message);
          break;
        case "error":
          pushError(m.message);
          break;
        case "unauthorized":
          console.warn("broker: pairing token rejected, back to pairing");
          stopped = true;
          onUnauthorized();
          break;
      }
    };

    // Back/forward cache (lib/away.ts): no socket while leaving; back: reconnect, fresh subscribe + snapshot.
    const off = onAway({
      leave: () => {
        clearTimeout(retry);
        retry = undefined;
        clearTimeout(connectTimer);
        alive();
        outage = null;
        failures = 0;
        const sock = ws.current;
        ws.current = null;
        if (!sock) return;
        sock.onopen = sock.onmessage = sock.onclose = null;
        const closed = sock.readyState === WebSocket.CLOSED ? undefined : new Promise((r) => sock.addEventListener("close", r, { once: true }));
        sock.close(1000, "leaving page");
        disconnectDrafts();
        lose("page left");
        return closed;
      },
      back: () => !stopped && !ws.current && connect(),
    });
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(connectTimer);
      clearInterval(pinging);
      clearTimeout(giveUpTimer.current);
      alive();
      off();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", focus);
      window.removeEventListener("online", online);
      ws.current?.close();
    };
  }, []);

  // Page-load cache: show the last list + snapshot right away, the broker's fresh ones replace them.
  useEffect(() => {
    // "list2": outbox items became objects (ZeroClaw's outbox); lists cached before would break rendering
    cacheGet<Conversation[]>("list2").then((l) => l && setList((x) => x ?? l));
  }, []);
  useEffect(() => {
    setSnap(null);
    if (openId) cacheGet<Snapshot>(`snap:${openId}`).then((c) => c && openRef.current === openId && setSnap((x) => x ?? { ...c, stale: true }));
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify({ type: "subscribe", id: openId || null } satisfies ClientMsg));
  }, [openId]);
  useEffect(() => void (fresh && localStorage.setItem("fresh", fresh)), [fresh]);

  // Message search (server/search.ts); titles are matched in the browser. Debounced, latest query wins.
  const searchTimer = useRef<Timer>(undefined);
  const search = useCallback((q: string) => {
    clearTimeout(searchTimer.current);
    const n = ++seq.current;
    if (q.trim().length < 2) return setFound(null);
    setFound((f) => ({ q, results: f?.results ?? [], error: null, loading: true }));
    searchTimer.current = setTimeout(() => {
      if (n !== seq.current) return;
      if (ws.current?.readyState !== WebSocket.OPEN) return setFound({ q, results: [], error: "not connected", loading: false });
      ws.current.send(JSON.stringify({ type: "search", q: q.trim(), seq: n } satisfies ClientMsg));
    }, 150);
  }, []);

  // Written once things settle (a streaming turn changes snap per chunk), pending writes also when the page is left
  // (before navigating: a write still running keeps the page out of the back/forward cache).
  const dirty = useRef<{ list?: Conversation[]; snap?: Snapshot }>({});
  const flush = useCallback(() => {
    const { list, snap } = dirty.current;
    dirty.current = {};
    return Promise.all([list && cachePut("list2", list), snap && cachePut(`snap:${snap.id}`, snap)]);
  }, []);
  useEffect(() => {
    if (list) dirty.current.list = list;
    if (snap && !snap.stale) dirty.current.snap = snap;
    const t = setTimeout(flush, 1000);
    return () => clearTimeout(t);
  }, [list, snap]);
  useEffect(() => onAway({ leave: flush, back: () => {} }), []);

  const dismissError = (id: number) => {
    expiry.cancel(id);
    setErrors((x) => x.filter((e) => e.id !== id));
  };
  const live = useMemo(() => unreflected(patches, list, snap), [patches, list, snap]);
  useEffect(() => {
    const shown = new Set(live);
    const done = new Set([...patches.values()].filter((q) => !shown.has(q)));
    if (done.size) setPatches((p) => new Map([...p].filter(([, q]) => !done.has(q))));
  }, [live]);
  const shownList = useMemo(() => applyList(list, live), [list, live]);
  const shownSnap = useMemo(() => applySnap(snap, live), [snap, live]);
  return { list: shownList, listError, snap: shownSnap, link, errors, dismissError, deliver, usage, limits, found, search, fresh };
}
