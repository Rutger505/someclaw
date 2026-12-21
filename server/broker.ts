// Broker: owns one gateway /ws/chat socket per active conversation, so turns and status survive tab switches,
// reloads and closed browsers. Browsers talk to it over /someclaw/ws (shared/protocol.ts).
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { AGENT, api, chatSocket, checkToken, GATEWAY, GatewayError, gatewayDown, truncateSession, type GatewaySession } from "./gateway";
import { appendTools, appendTurn, DIR, flush, read, readTools, readTurns, save, state, truncateTools, truncateTurns, write, type Inflight } from "./state";
import { ClaudeStore } from "./claudestore";
import { buildOptions, ClaudeSession, isShuttingDown, repoRulesHooks, systemAppend, userContent } from "./claude";
import { resumePrompt } from "./claudebackground";
import { RepoRules } from "./reporules";
import { Translator, type SdkMsg } from "./claudeframes";
import { isRateLimitFailure, rateLimitRecovery, resetAtMs, resetDelay, restoreAutonomousRecovery } from "./clauderatelimit";
import { Pending, type Queued } from "./claudequeue";
import { due, LocalOutbox } from "./localoutbox";
import { askFrame, questionsOf, withAnswers } from "./claudeask";
import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { generateTitle, TITLE_PREFIX } from "./title";
import { onUsage, pollUsage, startUsagePoller, usage } from "./usage";
import { anthropic, engineHold, holdFor, parseLimits, parseParked, type Hold } from "../shared/limits";
import { migrateLegacy, outboxBusy, outboxClient, OutboxError, RESUME_MARGIN_MS, retargetItems, routeMissing, toUi, unixSecs, type GwOutbox, type GwOutboxItem, type RunAs } from "./outbox";
import { search } from "./search";
import { cachedTodos, ghCommandRan, onTodos, setWatchers, warmTodos } from "./todos";
import { configStatus, defaultModel, modelConfig, onConfig, onModels, refreshModels, reload, setConfigWatchers } from "./config";
import { openAsk, Questions, questionEvent } from "./questions";
import { Nonces, type Outcome } from "./nonces";
import { joinMessages, previewText } from "../shared/attachments";
import { issueSummary, messageIssue } from "../shared/todos";
import { keepSubagentEvent } from "../shared/subagent";
import { doneUsage, errorText, grownIdle, rateLimited, runningPrompt } from "../shared/frames";
import { attachKind, interruptedCalls, queuedSteers } from "../shared/resume";
import { addText, loggedSteps } from "../shared/steps";
import { channelCommand } from "../shared/commands";
import { applySteer, carriedSteers, inRecentHistory, keptChannels, missingAfterReplay, OPEN_REFUSALS, reconnectDelay, refusalText, SEND_REFUSALS, sessionUnknown, shown } from "../shared/channel";
import {
  parseCron,
  parseCronJob,
  parseFork,
  parseHandoff,
  parseSkills,
  stripCutOff,
  stripDatePrefix,
  stripSteers,
  type ClientMsg,
  type ConvStatus,
  type Conversation,
  type Engine,
  type GatewayEvent,
  type HistoryMessage,
  type Limits,
  type Parked,
  type OutboxItem,
  type ProviderLimit,
  type PendingQuestion,
  type ServerMsg,
  WS_UNAUTHORIZED,
} from "../shared/protocol";

/** unauthorized: upgraded only to tell the browser its token was rejected (WS_UNAUTHORIZED), never a client. */
export type Client = { token: string; sub: string | null; ua: string; unauthorized?: true };

type Conv = {
  id: string;
  status: ConvStatus;
  error: string | null;
  /** The failed turn's error was seen (thread open when it failed, or opened since); unseen ones count as unread. */
  errorSeen?: boolean;
  /** Events of the running turn (chunks merged), replayed to browsers that open it mid-turn. */
  turn: GatewayEvent[];
  /** tool_call/tool_result of the running turn, persisted on finish (gateway history has no tools). */
  tools: GatewayEvent[];
  up?: WebSocket;
  upReady?: Promise<WebSocket>;
  idleTimer?: Timer;
  titleError: string | null;
  /** Turn ended, history loading: still "running" for the UI. */
  finishing?: boolean;
  /** model_provider the open gateway socket was opened with ("" = default). */
  upModel?: string;
  /** done frame of the running turn: its model and tokens are stored on finish. */
  done?: GatewayEvent;
  /** When the running turn started and its done frame arrived: the turn's duration. */
  startedAt?: number;
  doneAt?: number;
  /** Bumped per turn: a recover() loop of an earlier turn stops. */
  gen?: number;
  /** Gateway socket lost mid-turn: polling the gateway to see whether the turn survived (recover()). */
  recovering?: boolean;
  /** `attach` sent on a new gateway socket, waiting for `attached`. */
  attaching?: boolean;
  /** Frames of the gateway's replay still to come after `attached` (rebuilt silently, then one snapshot). */
  replay?: number;
  /** Following a turn this socket didn't start (attach): ZeroClaw runs its queued steers server-side, not here. */
  attached?: boolean;
  /** Attach attempts this turn; gateway without attach (< 0.8.7-p5) or repeated failures: poll instead. */
  attachTries?: number;
  /** Killed turn waiting for ZeroClaw to resume it (`attached` with `pending`). */
  resumePending?: boolean;
  /** Turn ZeroClaw parked on a provider 429 (rate_limit_wait, zeroclaw-patches 0020): still "running", resumes itself. */
  parked?: Parked;
  /** Fires a while after parked.resume_at: no resumed turn seen by then, look again (attach / recover). */
  parkTimer?: Timer;
  /** Resume attempt followed and where its frames start in turn/tools: a reattach to the same attempt drops what's after. */
  resumeMark?: { attempt: number; turn: number; tools: number };
  /** Steers sent this turn, and how many ZeroClaw answered with `steer_queued` (the last ones: shared/resume.ts).
   * Gateway sessions only: channel steers are keyed by message_id in `turn` (channelSteer). */
  steers: string[];
  queuedCount: number;
  /** Outbox items whose turn ZeroClaw started (outbox_sent) while this one was finishing: followed after it, in order
   * (prompt, null = unknown). */
  outboxNext: (string | null)[];
  /** Channel: frames of the next turn that arrived while this one was finishing. */
  early: GatewayEvent[];
  /** Server-side queued turn: not listed as running yet until this time (waits for the session). */
  expectUntil?: number;
  /** When the last turn's finish() ended. */
  endedAt?: number;
  // Channel conversation (WhatsApp; zeroclaw-patches 0016): the socket follows every turn of the session itself.
  /** Channel id (e.g. whatsapp.default): its socket is a channel socket. */
  channel?: string;
  /** Socket kept open while the broker runs (recent channel thread): WhatsApp turns show live, unread works. */
  keep?: boolean;
  /** Turn id the channel socket follows; origin: who started it. */
  channelTurn?: string;
  origin?: "web" | "channel";
  /** Sent messages waiting for `accepted` (or a send error), oldest first. */
  waiters: Waiter[];
  /** Turn expected but no `attached` yet (message accepted, socket reopened mid-turn): startCheck() looks. */
  startTimer?: Timer;
  startChecks?: number;
  /** Channel socket refused (CHANNEL_SESSION_*): retried slowly. */
  openError?: string | null;
  reconnectTimer?: Timer;
  backoff?: number;
  /** Socket lost while following a turn: its replay after reopening gets the "reattached" notice. */
  reattached?: boolean;
  /** done with no_reply (precheck): no reply in the history to wait for. */
  noReply?: boolean;
  /** Steer events put back after the channel replay unless it has them: cut by its truncation, or carried (queued
   * as the next turn) from the previous turn. */
  restore?: GatewayEvent[];
  /** Claude engine (server/claude.ts): its live query and per-turn translation state. */
  cl?: ClaudeConv;
};


type Waiter = { resolve: (m: GatewayEvent) => void; reject: (e: Error) => void };

// Gateway allows wss.max_sessions_per_client (8) sockets: close idle ones.
const UPSTREAM_IDLE_MS = 60_000;
const POLL_MS = 5_000;
// Gateway unreachable (restarting): retry this fast, so the list recovers within ms of it coming back. Local
// connection refusals cost nothing.
const DOWN_RETRY_MS = 200;

const convs = new Map<string, Conv>();
/** History + list metadata of claude-engine threads (not gateway sessions). */
const claudeStore = new ClaudeStore(`${DIR}/claude`, state.claude, { read, write }, save);
const localBox = new LocalOutbox(state.claudeOutbox, save);
const clients = new Set<ServerWebSocket<Client>>();
let sessions: GatewaySession[] = [];
let runningElsewhere = new Set<string>(); // running turns not followed here: channel turns (WhatsApp), until adopted
let listError: string | null = null;
let listDown = false; // last refresh failed because the gateway was down
let listed = false; // `sessions` loaded at least once (empty before: a channel session would look like a gateway one)
const counts = new Map<string, number>(); // message_count per session at the last refresh
const titling = new Set<string>();
const questions = new Questions();
let questionTimer: Timer | undefined;

const preview = (text: string) => previewText(issueSummary(parseHandoff(text).text)).slice(0, 200);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const send = (ws: ServerWebSocket<Client>, m: ServerMsg) => ws.send(JSON.stringify(m));
const session = (id: string) => sessions.find((s) => s.session_id === id);
const viewed = (id: string) => [...clients].some((ws) => ws.data.sub === id);

function conv(id: string): Conv {
  let c = convs.get(id);
  if (!c) convs.set(id, (c = { id, status: "idle", error: null, turn: [], tools: [], titleError: null, steers: [], queuedCount: 0, outboxNext: [], early: [], waiters: [] }));
  return c;
}

// ---------- conversation list ----------

function toConversation(id: string, s: GatewaySession | undefined): Conversation {
  const c = convs.get(id);
  const status: ConvStatus = c?.status === "running" || runningElsewhere.has(id) ? "running" : (c?.status ?? "idle");
  const now = new Date().toISOString();
  // claude-engine threads aren't gateway sessions: their list fields come from someclaw's own store
  const meta = claudeStore.get(id);
  if (!s && meta) s = { session_id: id, agent_alias: AGENT, channel_id: null, name: meta.name ?? null, created_at: meta.created_at, last_activity: meta.last_activity, message_count: meta.message_count };
  return {
    id,
    engine: engineOf(id),
    name: s?.name ?? null,
    channel: s?.channel_id ?? null,
    created_at: s?.created_at ?? now,
    last_activity: s?.last_activity ?? now,
    message_count: s?.message_count ?? 0,
    status,
    error: c?.error ?? null,
    preview: state.previews[id] ?? null,
    issue: state.issues[id] ?? null,
    archived: id in state.archived,
    unread: !viewed(id) && ((!!s && status !== "running" && s.last_activity > (state.seen[id] ?? "")) || (status === "error" && !c?.errorSeen)),
    titleError: c?.titleError ?? null,
    titleRuns: state.titleRuns[id] ?? [],
    parked: (c?.status === "running" && c.parked) || null,
    question: c?.status === "running" && !c.finishing ? questions.pending(c.turn) : null,
    ...outboxOf(id),
  };
}

function conversations(): Conversation[] {
  const list = sessions.map((s) => toConversation(s.session_id, s)).filter((c) => c.message_count || c.status !== "idle" || c.outbox || c.scheduled.length);
  // Started here but not listed by the gateway yet (or only queued so far).
  const ids = new Set([
    ...[...convs.values()].filter((c) => c.status !== "idle").map((c) => c.id),
    ...[...outboxes.keys()],
    ...localBox.ids(),
    ...Object.keys(state.resume),
    ...Object.keys(state.outbox),
    ...Object.keys(state.scheduled),
  ]);
  for (const id of claudeStore.ids()) ids.add(id);
  for (const id of ids) {
    if (session(id)) continue;
    const c = toConversation(id, undefined);
    // claude threads: listed once they have messages (or something runs), like gateway sessions
    if (!claudeStore.has(id) || c.message_count || c.status !== "idle" || c.outbox || c.scheduled.length) list.push(c);
  }
  // Newest first by creation: stable order, so Ctrl+1-9 don't shift while conversations are active.
  return list.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

let listTimer: Timer | undefined;
function broadcastList() {
  clearTimeout(listTimer);
  listTimer = setTimeout(() => {
    // claude threads: activity while open in a browser counts as seen (gateway sessions: refresh())
    for (const id of claudeStore.ids()) if (viewed(id)) markSeen(id);
    const list = conversations();
    noteQuestions(list);
    const m: ServerMsg = { type: "conversations", list, listError };
    for (const ws of clients) send(ws, m);
  }, 30);
}

/** Logs ask_user questions opening/closing across all conversations and looks again at the next deadline. */
function noteQuestions(list: Conversation[]) {
  const open = new Map<string, PendingQuestion>();
  for (const c of list) if (c.question) open.set(c.id, c.question);
  for (const { id, kind, q } of questions.observe(open)) {
    if (kind === "asked") {
      console.log(`broker: ${id}: ask_user ${q.request_id} waiting, deadline ${q.deadline} (${q.timeout_secs}s, timeout from ${q.timeout})`);
      if (q.timeout === "default") console.debug(`broker: ${id}: ask_user ${q.request_id} frame had no timeout_secs, assumed ${q.timeout_secs}s`);
    } else console.log(`broker: ${id}: ask_user ${q.request_id} no longer waiting (${questionClosed(id, q.request_id)})`);
  }
  clearTimeout(questionTimer);
  const next = questions.nextExpiry();
  if (next !== null) questionTimer = setTimeout(broadcastList, Math.min(Math.max(next - Date.now(), 0) + 50, MAX_TIMER_MS));
}

function questionClosed(id: string, requestId: string): string {
  const c = convs.get(id);
  if (!c || c.status !== "running" || c.finishing) return "turn ended";
  const at = c.turn.findIndex((e) => e.type === "ask_user" && e.request_id === requestId);
  if (at < 0) return "turn events reset";
  const after = c.turn.slice(at + 1);
  if (after.some((e) => e.type === "ask_user_answered" && e.request_id === requestId)) return "answered";
  if (after.some((e) => e.type === "tool_result" && e.name === "ask_user")) return "tool result: timed out or failed";
  if (after.some((e) => e.type === "ask_user")) return "superseded by a new question";
  console.warn(`broker: ${id}: ask_user ${requestId} past its deadline with no tool result from the gateway, dropped`);
  return "expired";
}

function markSeen(id: string) {
  const c = convs.get(id);
  if (c) c.errorSeen = true;
  const s = session(id) ?? (claudeStore.has(id) ? { last_activity: claudeStore.get(id)!.last_activity } : undefined);
  if (s && state.seen[id] !== s.last_activity) {
    state.seen[id] = s.last_activity;
    save();
  }
}

/** `/api/sessions/running` entry; parked/resume_at: zeroclaw-patches 0020, prompt/prompt_at: 0026. */
type RunningEntry = { session_id: string; parked?: boolean; resume_at?: string; prompt?: unknown; prompt_at?: unknown };

let refreshing: Promise<void> | null = null;
function refresh() {
  return (refreshing ??= (async () => {
    try {
      const token = state.token;
      if (!token) throw new Error("no gateway token yet: open someclaw in a browser and pair");
      const [all, running] = await Promise.all([
        api<{ sessions: GatewaySession[] }>(token, "/api/sessions"),
        api<{ sessions: RunningEntry[] }>(token, "/api/sessions/running"),
      ]);
      sessions = all.sessions.filter((s) => s.agent_alias === AGENT && !s.session_id.startsWith(TITLE_PREFIX));
      runningElsewhere = new Set(running.sessions.map((s) => s.session_id).filter((id) => convs.get(id)?.status !== "running"));
      // parked on a 429 (zeroclaw-patches 0020) and not followed here: follow it, so the resumed run streams in
      const entries = new Map(running.sessions.map((r) => [r.session_id, r]));
      for (const r of running.sessions) if (r.parked && runningElsewhere.has(r.session_id) && session(r.session_id)) {
        runningElsewhere.delete(r.session_id);
        adoptRunning(r.session_id, `parked turn on the gateway (resumes ${r.resume_at ?? "?"})`, runningPrompt(r));
      }
      void refreshLimits();
      void refreshModels();
      for (const s of sessions) {
        forgetIfRecreated(s);
        // First sighting counts as seen: only activity after that is unread.
        if (!(s.session_id in state.seen) || viewed(s.session_id)) markSeen(s.session_id);
      }
      for (const id of grownIdle(counts, sessions, busyHere)) {
        // Appended without a turn here (cron run while no socket was open, dashboard): open browsers catch up.
        console.debug(`broker: ${id}: history grew outside a turn here, pushing a fresh snapshot`);
        void pushSnapshot(id).catch((e) => console.error(`broker: snapshot ${id}:`, msg(e)));
      }
      await refreshOutboxes();
      // any other gateway turn not followed here (outbox item delivered before a poll saw it, dashboard, cron with no
      // socket open): attach, so its live output shows. After refreshOutboxes: that path knows the prompt.
      for (const id of [...runningElsewhere]) if (session(id) && !channelOf(id) && !convs.get(id)?.finishing) {
        runningElsewhere.delete(id);
        adoptRunning(id, "running on the gateway, not followed here", runningPrompt(entries.get(id) ?? {}));
      }
      backfillFirst();
      backfillTitles();
      listError = null;
      listDown = false;
      listed = true;
      watchChannels();
    } catch (e) {
      listError = msg(e);
      listDown = gatewayDown(e);
      if (e instanceof GatewayError && e.status === 401) unauthorized();
    } finally {
      refreshing = null;
    }
    broadcastList();
  })());
}
(function poll() {
  // until the first list: kept channel sockets (watchChannels) open without a browser too
  const p = clients.size || !listed ? refresh() : Promise.resolve();
  p.then(() => setTimeout(poll, listDown ? DOWN_RETRY_MS : POLL_MS));
})();

function forgetIfRecreated(s: GatewaySession) {
  const id = s.session_id;
  const known = state.created[id];
  if (known === s.created_at) return;
  if (known) {
    console.log(`broker: ${id} recreated (created ${known} -> ${s.created_at}): dropping its archive, title, preview and issue state`);
    delete state.archived[id];
    delete state.titled[id];
    delete state.channelTitles[id];
    delete state.titleRuns[id];
    delete state.previews[id];
    delete state.issues[id];
    titleFailedAt.delete(id);
    const c = convs.get(id);
    if (c) c.titleError = null;
  }
  state.created[id] = s.created_at;
  save();
}

/** First message of a conversation started here (sent, queued or scheduled): its preview and the issue it's about. */
function noteFirst(id: string, text: string) {
  if (session(id)?.message_count) return;
  state.previews[id] ??= preview(text);
  // Only a found issue is final here: a queued first message can still be taken back; the backfill settles "none".
  const issue = messageIssue(text);
  if (issue && !state.issues[id]) {
    state.issues[id] = issue;
    console.log(`broker: ${id}: started from issue ${issue.repo}#${issue.number}`);
  }
}

// Once per session, from its first user message: the preview of unnamed sessions started elsewhere (or before someclaw
// kept previews) and the issue a conversation was started from (sessions from before someclaw kept those). A few at a
// time: the first run after an upgrade covers every session; the next polls pick up the rest.
const BACKFILL_PARALLEL = 4;
const backfilling = new Set<string>();
function backfillFirst() {
  for (const s of sessions) {
    if (backfilling.size >= BACKFILL_PARALLEL) return;
    const id = s.session_id;
    const wantPreview = !s.name && !state.previews[id];
    const wantIssue = !s.channel_id && !(id in state.issues);
    if (!s.message_count || backfilling.has(id) || (!wantPreview && !wantIssue)) continue;
    backfilling.add(id);
    history(id)
      .then((h) => {
        const first = h.find((m) => m.role === "user");
        if (wantPreview && first) state.previews[id] = preview(first.content);
        if (wantIssue) {
          const issue = first ? messageIssue(first.content) : null;
          state.issues[id] = issue;
          if (issue) console.log(`broker: ${id}: started from issue ${issue.repo}#${issue.number} (backfill)`);
          else console.debug(`broker: ${id}: not started from an issue`);
        }
        save();
        broadcastList();
      })
      .catch((e) => console.error(`broker: backfill ${id}:`, msg(e)))
      .finally(() => backfilling.delete(id));
  }
}

function unauthorized() {
  console.warn(`broker: gateway rejected the stored token (401): ${clients.size} browser(s) told to pair again`);
  state.token = null;
  save();
  for (const ws of clients) {
    send(ws, { type: "unauthorized" });
    ws.close(WS_UNAUTHORIZED, "unauthorized");
  }
}

// Gateway timestamps carry nanoseconds; Date.parse wants at most milliseconds.
const parseTime = (s: string) => Date.parse(s.replace(/(\.\d{3})\d+/, "$1"));

// ---------- history ----------

async function history(id: string): Promise<HistoryMessage[]> {
  if (engineOf(id) === "claude") return claudeStore.history(id);
  if (!state.token) throw new Error("no gateway token");
  const res = await api<{ messages: HistoryMessage[] }>(state.token, `/api/sessions/${encodeURIComponent(id)}/messages`);
  return res.messages.map((m) => {
    if (m.role === "assistant") {
      const { text, cron } = parseCron(m.content);
      return cron ? { ...m, content: text, cron } : m;
    }
    if (m.role !== "user") return m;
    // old <cut-off-turn>/<unprocessed-steers> blocks: stripped
    const { text: unskilled, skills } = parseSkills(stripCutOff(stripDatePrefix(m.content)));
    const { text: unforked, fork } = parseFork(stripSteers(unskilled));
    const { text, cronJob } = parseCronJob(unforked);
    return { ...m, content: text, ...(fork && { fork }), ...(skills && { skills }), ...(cronJob && { cronJob }) };
  });
}

async function snapshot(id: string): Promise<ServerMsg> {
  let h: HistoryMessage[] = [];
  let historyError: string | null = null;
  try {
    h = await history(id);
  } catch (e) {
    historyError = msg(e);
  }
  // claude: the running turn's prompt (+ folded steers) are stored already, the gateway stores them at turn end: hidden
  // until it ends, the turn's events show them
  const c = convs.get(id);
  if (c?.cl && c.status === "running" && c.cl.base !== undefined) h = h.slice(0, c.cl.base);
  return { type: "snapshot", id, history: h, tools: readTools(id), turns: readTurns(id), turn: c?.turn ?? [], historyError, model: state.models[id] ?? null, engine: engineOf(id) };
}

async function pushSnapshot(id: string) {
  const subs = [...clients].filter((ws) => ws.data.sub === id);
  if (!subs.length) return;
  const m = await snapshot(id);
  for (const ws of subs) if (ws.data.sub === id) send(ws, m);
}

/** A turn runs here or just ended (finish() pushed its snapshot; a cron run right after it comes as session_appended on
 * the still-open socket). */
function busyHere(id: string) {
  const c = convs.get(id);
  return !!c && (c.status === "running" || !!c.finishing || Date.now() - (c.endedAt ?? 0) < 10_000);
}

/** session_appended (zeroclaw-patches 0015): ZeroClaw appended a cron run's exchange to this conversation. */
function appended(id: string, m: GatewayEvent) {
  console.log(`broker: ${id}: ${m.source ?? "?"} appended ${m.messages ?? "?"} message(s) (job ${m.job_id ?? "?"})`);
  if (id in state.archived) {
    delete state.archived[id]; // new activity: back in the list
    save();
  }
  void refresh();
  void pushSnapshot(id).catch((e) => console.error(`broker: snapshot ${id}:`, msg(e)));
}

// ---------- turns ----------

function emit(id: string, event: GatewayEvent) {
  for (const ws of clients) if (ws.data.sub === id) send(ws, { type: "event", id, event });
}

function record(c: Conv, event: GatewayEvent) {
  event = questions.stamp(event);
  if (questionEvent(event)) broadcastList();
  const last = c.turn.at(-1);
  if (event.type === "chunk" && last?.type === "chunk") last.content = String(last.content ?? "") + String(event.content ?? "");
  else c.turn.push({ ...event });
  if (!c.replay) emit(c.id, event);
}

/** model_provider of a conversation's turns ("" = rocky's default): its /ws/chat socket and its outbox items. Channel
 * conversations run on the channel's model (model_provider ignored there). */
const modelOf = (id: string) => (channelOf(id) ? "" : (state.models[id] ?? ""));

/** Who runs a conversation's outbox items (ZeroClaw doesn't remember its model): web = rocky + modelOf, channel none. */
const runAs = (id: string): RunAs => (channelOf(id) ? null : { agent: AGENT, model: modelOf(id) });

/** Gateway socket of a conversation. The model is fixed per socket: a changed choice reopens it between turns. */
function upstream(c: Conv): Promise<WebSocket> {
  clearTimeout(c.idleTimer);
  const ch = session(c.id)?.channel_id;
  if (ch) c.channel = ch;
  const model = modelOf(c.id);
  if (c.upReady && c.upModel !== model && c.status !== "running") dropUpstream(c, "model changed");
  if (c.upReady) return c.upReady;
  if (!state.token) return Promise.reject(new Error("no gateway token: open someclaw in a browser and pair"));
  clearTimeout(c.reconnectTimer);
  c.reconnectTimer = undefined;
  const up = chatSocket(state.token, c.id, { model: model || undefined });
  c.up = up;
  c.upModel = model;
  let opened = false;
  c.upReady = new Promise((resolve, reject) => {
    up.onopen = () => {
      opened = true;
      resolve(up);
    };
    up.onclose = (e) => {
      const closed = `gateway socket closed ${e.code} ${e.reason || "(no reason: bad token, unknown agent or wss.max_sessions_per_client)"}`;
      reject(new Error(c.up === up && c.openError ? `${c.openError} (${closed})` : closed));
      if (c.up !== up) return;
      c.up = c.upReady = undefined;
      if (c.channel) return channelClosed(c, `${e.code} ${e.reason}`.trim(), opened);
      // Never opened: startTurn's catch fails the turn. Opened: the gateway may still run it (a closed socket doesn't
      // cancel a turn) or it died with a ZeroClaw restart; recover() finds out.
      if (c.status === "running" && !c.finishing && c.attaching) attachFailed(c, `socket closed ${e.code} ${e.reason}`.trim());
      else if (c.status === "running" && !c.finishing && opened) detach(c, `gateway socket closed mid-turn: ${e.code} ${e.reason}`.trim());
    };
  });
  c.upReady.catch(() => {});
  up.onmessage = (e) => {
    try {
      const m = JSON.parse(String(e.data)) as GatewayEvent;
      if (c.up !== up) return; // replaced socket: its late frames would be followed twice
      if (c.channel) onChannelEvent(c, m);
      else onEvent(c, m);
    } catch (err) {
      console.error(`broker: bad gateway frame for ${c.id}:`, err);
    }
  };
  return c.upReady;
}

function dropUpstream(c: Conv, reason: string) {
  clearTimeout(c.idleTimer);
  c.up?.close(1000, reason);
  c.up = c.upReady = undefined;
}

function closeWhenIdle(c: Conv) {
  clearTimeout(c.idleTimer);
  if (c.keep) return;
  c.idleTimer = setTimeout(() => {
    c.idleTimer = undefined;
    if (c.status !== "running" && !c.keep) c.up?.close(1000, "idle");
  }, UPSTREAM_IDLE_MS);
}

function onEvent(c: Conv, m: GatewayEvent) {
  // ZeroClaw's outbox (zeroclaw-patches 0024): not part of a turn or its replay
  if (m.type === "outbox") return onOutbox(c, m);
  if (m.type === "outbox_sent") return onOutboxSent(c, m);
  // Reply to `attach`, or to a message for a turn this socket doesn't own (ZeroClaw steers it and follows it like attach).
  if (m.type === "attached") return onAttached(c, m);
  // older gateway: "Unsupported message type"
  if (c.attaching && m.type === "error") return attachFailed(c, String(m.message ?? JSON.stringify(m)), true);
  if (!c.replay) return onFrame(c, m);
  onFrame(c, m); // record() doesn't emit while replaying
  if (--c.replay === 0) replayed(c);
}

function onFrame(c: Conv, m: GatewayEvent) {
  if (m.type === "session_start" || m.type === "thinking") return;
  // Broadcast to every open gateway socket: a run finished. ZeroClaw delivers it itself (session_appended).
  if (m.type === "cron_result") return;
  if (m.type === "session_appended") return appended(c.id, m);
  if (m.type === "rate_limit_wait") return parkedFrame(c, m);
  if (c.status !== "running" || c.finishing) return console.warn(`broker: ${m.type} for idle ${c.id}, dropped`);
  if (c.resumePending) {
    c.resumePending = false;
    console.log(`broker: ${c.id}: resumed turn started`);
  }
  if (m.type === "steer_queued") return steerQueued(c);
  if (m.type === "subagent_event") {
    const kept = keepSubagentEvent(m, c.tools);
    if (!kept) {
      // over the limit: dropped quietly (the kept steps end in a truncated marker)
      if (!c.tools.some((e) => e.type === "tool_call" && e.id === m.parent_call_id)) console.warn(`broker: ${c.id}: subagent_event for unknown parent call ${JSON.stringify(m.parent_call_id)}, dropped`);
      return;
    }
    m = kept;
  }
  // done carries no time: stamp it so the client knows when the turn's last model call ended (prompt-cache expiry)
  if (m.type === "done" && typeof m.time !== "string") m = { ...m, time: new Date().toISOString() };
  record(c, m);
  if (m.type === "chunk") addText(c.tools, m);
  if (STEP_TYPES.has(m.type)) {
    c.tools.push(m);
    shellRan(c, m);
  }
  if (m.type === "done") {
    c.done = m;
    c.doneAt = Date.now();
    if (m.resumed) console.log(`broker: ${c.id}: resumed turn done (attempt ${m.attempt})`);
    finish(c, "idle");
  }
  else if (m.type === "aborted") finish(c, "idle", null, true);
  else if (m.type === "error" && NON_FATAL.has(String(m.code))) console.warn(`broker: ${c.id}: ${JSON.stringify(m)}`);
  else if (m.type === "error") {
    // raw frame, so rate-limit/quota errors can be matched on later (journalctl --user -u someclaw | grep gateway-error)
    console.error(`broker: gateway-error ${c.id}: ${JSON.stringify(m)}`);
    const error = errorText(m);
    // ZeroClaw parks 429s itself (rate_limit_wait); a rate-limit error means it gave up (max parks): nothing resent here
    if (rateLimited(m)) console.warn(`broker: ${c.id}: still rate limited after ZeroClaw's waits${c.parked ? ` (${c.parked.provider}, ${c.parked.park}/${c.parked.max_parks})` : ""}, turn failed`);
    void finish(c, "error", error);
  }
}

/** A finished shell call (rocky's or a subagent's) goes to the issues list: gh issue writes refresh it (server/todos.ts). */
function shellRan(c: Conv, m: GatewayEvent) {
  const sub = m.type === "subagent_event" ? (m.event as GatewayEvent) : null;
  const r = sub ?? m;
  if (r.type !== "tool_result" || (r.name !== "shell" && r.name !== "Bash")) return;
  const isCall = (e: GatewayEvent) => e.type === "tool_call" && e.id === r.id;
  const call = sub
    ? (c.tools.find((e) => e.type === "subagent_event" && e.parent_call_id === m.parent_call_id && isCall(e.event as GatewayEvent))?.event as GatewayEvent | undefined)
    : c.tools.find(isCall);
  let args = call?.args;
  if (typeof args === "string") try { args = JSON.parse(args); } catch {}
  const command = (args as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string") return;
  try {
    ghCommandRan(command, typeof r.output === "string" ? r.output : JSON.stringify(r.output ?? ""));
  } catch (e) {
    console.warn(`broker: ${c.id}: issue write check failed: ${(e as Error).message}`);
  }
}

/** Gateway errors about one client frame mid-turn: the turn keeps running. */
const NON_FATAL = new Set(["ASK_USER_NOT_PENDING", "INVALID_ASK_USER_RESPONSE", "STEERING_QUEUE_FULL", "ATTACHED_READ_ONLY", "EMPTY_CONTENT", "INVALID_JSON"]);

/** ZeroClaw took a steer as the next turn (the running one is past its last drain): it goes into its outbox (source
 * steer, zeroclaw-patches 0024) and runs as its own turn after this one (outbox_sent). Never sent again from here. */
function steerQueued(c: Conv) {
  c.queuedCount++;
  const queued = queuedSteers(c.steers, c.queuedCount);
  console.log(`broker: ${c.id}: steer queued by ZeroClaw as the next turn (${c.queuedCount} this turn)`);
  // the last queuedCount steer events: shown as "next turn" instead of "steered"
  let left = queued.length;
  for (let i = c.turn.length - 1; i >= 0; i--) {
    const e = c.turn[i]!;
    if (e.type !== "user" || !e.steer) continue;
    if (left-- > 0) e.next_turn = true;
    else delete e.next_turn;
  }
  void pushSnapshot(c.id);
}

/** request_id of the running turn's ask_user question still waiting for an answer. */
function openQuestion(c: Conv): string | null {
  const e = openAsk(c.turn);
  return e ? String(e.request_id) : null;
}

async function answer(c: Conv, requestId: string, text: string) {
  if (c.cl) return claudeAnswer(c, requestId, text);
  const up = await upstream(c);
  up.send(JSON.stringify({ type: "ask_user_response", request_id: requestId, answer: text }));
  record(c, { type: "ask_user_answered", request_id: requestId, answer: text });
}

async function finish(c: Conv, status: ConvStatus, error: string | null = null, aborted = false) {
  if (c.status !== "running" || c.finishing) return;
  c.finishing = true;
  // channel: steers ZeroClaw runs as the next channel turn stay shown until it starts (no queuedNext: the socket follows it)
  let carry = c.channel ? carriedSteers(c.turn) : [];
  c.restore = [];
  c.steers = [];
  c.queuedCount = 0;
  c.recovering = c.resumePending = false;
  c.parked = undefined;
  clearTimeout(c.parkTimer);
  c.attaching = c.attached = false;
  c.replay = c.attachTries = 0;
  c.resumeMark = c.expectUntil = undefined;
  clearTimeout(c.startTimer);
  const noReply = !!c.noReply;
  c.channelTurn = c.origin = undefined;
  c.noReply = c.reattached = false;
  c.startChecks = 0;
  delete state.inflight[c.id];
  const failed = aborted || status === "error";
  if (c.cl) {
    clearTimeout(c.cl.rateLimitTimer);
    c.cl.rateLimitTimer = undefined;
    c.cl.rateLimitEventResetAt = c.cl.rateLimitResetAt = undefined;
    c.cl.rateLimitFailure = false;
    if (failed || claudeStore.get(c.id)?.rateLimitResetAt !== undefined) {
      claudeStore.update(c.id, { rateLimitResetAt: undefined });
    }
  }
  const tools = c.tools;
  c.tools = [];
  const done = c.done;
  c.done = undefined;
  // claude: someclaw's own store, reply already appended; no await before the status flips (a queued turn starts right after)
  const claude = !!c.cl;
  let h: HistoryMessage[] | null = claude ? claudeStore.history(c.id) : null;
  for (let i = 0; !claude && i < 3 && !h; i++) {
    try {
      h = await history(c.id);
      // the reply may land in the store a moment after `done`
      if (!failed && !noReply && h.at(-1)?.role !== "assistant" && i < 2) h = null;
    } catch (e) {
      console.error(`broker: history ${c.id}:`, msg(e));
    }
    if (!h) await Bun.sleep(400);
  }
  // channel sessions store tool calls in the history themselves (native rows): a log would show them twice
  if (tools.length && !c.channel) {
    // before this turn's reply (aborts store one too: "[interrupted by user]"), else at the end
    const last = h?.at(-1);
    const reply = last?.role === "assistant" ? last.content : null;
    const at = reply !== null ? h!.length - 1 : (h?.length ?? 0);
    appendTools(c.id, { at, events: loggedSteps(tools, reply, failed) });
  }
  // channel turns: their done frame has no model or tokens
  if (done && !c.channel && h?.at(-1)?.role === "assistant") {
    // configured ref the turn started on; served ref/model differ on a fallback
    const ran = String(done.provider ?? "");
    const ms = c.startedAt && c.doneAt ? c.doneAt - c.startedAt : undefined;
    appendTurn(c.id, { at: h.length - 1, ms, ...doneUsage(done) });
    const asked = c.upModel;
    if (asked && ran && ran !== asked) {
      status = "error";
      error = `model: asked for ${asked}, ZeroClaw ran ${ran}. The gateway ignored model_provider on /ws/chat (needs the per-conversation model patch).`;
    }
  }
  c.status = status;
  c.finishing = false;
  c.endedAt = Date.now();
  c.error = error;
  c.errorSeen = status !== "error" || viewed(c.id);
  c.turn = [];
  save();
  // failed turn: its error stays shown, the queued turn shows once it starts
  if (failed) carry = [];
  else if (h) carry = carry.filter((e) => !inRecentHistory(h, String(e.content ?? "")));
  // right away: a message sent now must not start a turn of its own while ZeroClaw runs the queued one
  const queued = c.outboxNext.length > 0 || carry.length > 0 || (claude && claudeAfterTurn(c, failed ? (error ?? (aborted ? "stopped by the user" : "turn failed")) : null));
  if (c.outboxNext.length) startOutboxTurn(c, c.outboxNext.shift()!, "started while the last turn finished here");
  else if (carry.length) {
    console.log(`broker: ${c.id}: ${carry.length} steer(s) queued as the next channel turn, waiting for it`);
    begin(c, null);
    c.turn.push(...carry);
    armStartCheck(c);
  }
  // channel socket: the next turn's frames that came while this one finished
  if (c.channel && c.early.length) for (const m of c.early.splice(0)) onChannelEvent(c, m);
  await refresh();
  await pushSnapshot(c.id);
  // Fallback (title on send failed): web chats from the user message even when the turn failed; channels only after a reply.
  if (h && (!failed || !channelOf(c.id))) autoTitle(c, h);
  if (queued) return;
  // ZeroClaw sends the outbox's next item itself (outbox_sent), or pauses it after a failed/stopped turn; claude: above
  if (c.cl) {
    if (c.status !== "running") c.cl.session.idle();
  } else closeWhenIdle(c);
}

/** Running-turn state for a new turn: prompt shown (the gateway stores it only at turn end) and kept in state.inflight.
 * text null: channel turn (its prompt is in the history from the start, the socket reattaches by itself). */
function begin(c: Conv, text: string | null, extra: { next_turn?: true; time?: string } = {}, autonomous = false) {
  c.gen = (c.gen ?? 0) + 1;
  c.status = "running";
  c.error = null;
  c.turn = [];
  c.tools = [];
  c.startedAt = Date.now();
  c.done = c.doneAt = undefined;
  c.attached = c.recovering = c.resumePending = false;
  c.parked = undefined;
  clearTimeout(c.parkTimer);
  c.attachTries = 0;
  c.steers = [];
  c.queuedCount = 0;
  c.restore = [];
  c.resumeMark = c.expectUntil = undefined;
  if (c.cl) c.cl.base = claudeStore.history(c.id).length;
  if (text !== null || autonomous) {
    const time = extra.time ?? new Date(c.startedAt).toISOString(); // time: prompt of an adopted turn
    state.inflight[c.id] = { text: text ?? "", ...(autonomous && { autonomous: true }), startedAt: c.startedAt, time, ...(c.cl && { base: c.cl.base }) };
    if (c.cl && text !== null) claudeStore.append(c.id, "user", text, time);
    if (text !== null) {
      noteFirst(c.id, text);
      record(c, { type: "user", content: text, time, ...extra });
    }
    save();
  }
  broadcastList();
}

/** Idle gateway conversation: `text` as a new turn (channel conversations: channelSend). */
async function startTurn(c: Conv, text: string) {
  if (engineOf(c.id) === "claude") return startClaude(c, text);
  begin(c, text);
  try {
    const up = await upstream(c);
    up.send(JSON.stringify({ type: "message", content: text }));
    // Web chats: title from the user's message right away, not after the turn (autoTitle skips titled/named ones)
    autoTitle(c, [{ role: "user", content: text, created_at: new Date().toISOString() }]);
  } catch (e) {
    record(c, { type: "error", message: msg(e) });
    finish(c, "error", msg(e));
  }
}

// ---------- claude engine (server/claude.ts) ----------
// Conversations on Claude Code (Claude Agent SDK) instead of the gateway: one live query per conversation, its messages
// translated into the same frames (server/claudeframes.ts), so record/onFrame/finish, tool logs, turn models and the UI
// work as for ZeroClaw. History lives in someclaw's store (server/claudestore.ts): prompt at turn start, folded
// steers when taken in, reply at the end. Queued, held and scheduled messages wait in someclaw's own outbox
// (server/localoutbox.ts, ZeroClaw's rules: one turn each, paused after a failed/stopped turn), sent from here when the
// thread is free (claudeDispatch). No reset or model profiles here.

type ClaudeConv = {
  session: ClaudeSession;
  tr: Translator;
  pending: Pending;
  /** Open AskUserQuestion questions: request_id -> resolve(answer; null = no answer). */
  asks: Map<string, (answer: string | null) => void>;
  /** Rate-limit event seen in this SDK query; persisted only after the turn actually fails for that limit. */
  rateLimitEventResetAt?: number;
  /** Persisted reset time while the failed turn is parked for automatic resume. */
  rateLimitResetAt?: number;
  rateLimitFailure?: boolean;
  rateLimitTimer?: Timer;
  /** History length before the running turn's prompt (snapshots hide what's after until the turn ends). */
  base?: number;
  /** Stop sent: the turn ends with the interrupt's result (or the hard-stop fallback). */
  stopTimer?: Timer;
};

/** No result this long after a stop: the claude process is killed and the turn ended here. */
const STOP_GRACE_MS = 15_000;
/** Restart recovery (state.inflight): resumed when the turn started this recently, at most this often per turn. */
const RESUME_WINDOW_MS = 15 * 60_000;
const MAX_RESUMES = 2;

/** Engine of a conversation: claude when picked for it (or the new-conversation slot defaults to it); channels never. */
function engineOf(id: string): Engine {
  if (state.engines[id] === "claude" || claudeStore.has(id)) return "claude";
  if (id === state.fresh && state.defaultEngine === "claude") return "claude";
  return "zeroclaw";
}

/** `engine` message: only for a conversation without messages and nothing running; also the default for new ones. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function setEngine(id: string, engine: Engine, who: string, fail: Fail) {
  if (engine !== "zeroclaw" && engine !== "claude") return fail(`engine: unknown engine ${JSON.stringify(engine)}`);
  // the Agent SDK uses the conversation id as its session id, which must be a UUID
  if (engine === "claude" && !UUID_RE.test(id)) return fail(`engine: claude needs a UUID conversation id, got ${id}`);
  const c = convs.get(id);
  const used = !!session(id)?.message_count || !!claudeStore.get(id)?.message_count || (c && c.status !== "idle") || outboxes.has(id) || localBox.has(id);
  if (used) return fail(`engine: conversation ${id} already has messages, its engine is fixed`);
  if (channelOf(id)) return fail("engine: channel conversations always run on zeroclaw");
  if (engine === "claude") state.engines[id] = "claude";
  else delete state.engines[id];
  if (claudeStore.has(id) && engine === "zeroclaw") console.warn(`broker: ${id}: claude store entry without messages kept, engine stays claude`);
  state.defaultEngine = engine;
  save();
  console.log(`broker: ${id}: engine ${engine}, default for new conversations now ${engine} (${who.slice(0, 80)})`);
  broadcastList();
  void pushSnapshot(id);
}

/** Live claude state of a conversation, created on first use (the query itself starts on the first push). */
function claudeConv(c: Conv): ClaudeConv {
  if (c.cl) return c.cl;
  const id = c.id;
  const canUseTool: CanUseTool = async (tool, input, opts) =>
    tool === "AskUserQuestion" ? claudeAsk(c, input, opts.toolUseID, opts.signal) : { behavior: "allow", updatedInput: input };
  const rules = new RepoRules(id, claudeStore.get(id)?.rules, (keys) => claudeStore.update(id, { rules: keys }));
  const cl: ClaudeConv = {
    tr: new Translator(),
    pending: new Pending(),
    asks: new Map(),
    session: new ClaudeSession(id, {
      canUseTool,
      options: (abort, canUseTool) => {
        const meta = claudeStore.ensure(id);
        return buildOptions({ id, resume: !!meta.started, append: systemAppend(), canUseTool, abort, hooks: repoRulesHooks(rules) });
      },
      onMessage: (m) => onClaude(c, m),
      onEnd: (error) => claudeEnded(c, error),
      onBackground: (tasks) => claudeStore.update(id, { background: tasks.length ? tasks : undefined }),
    }),
  };
  return (c.cl = cl);
}

/** Idle claude conversation: `text` as a new turn. */
function startClaude(c: Conv, text: string, extra: { time?: string } = {}) {
  const cl = claudeConv(c);
  clearTimeout(cl.rateLimitTimer);
  cl.rateLimitTimer = undefined;
  cl.rateLimitEventResetAt = cl.rateLimitResetAt = undefined;
  cl.rateLimitFailure = false;
  claudeStore.update(c.id, { resumes: 0, rateLimitResetAt: undefined });
  begin(c, text, extra);
  try {
    const uuid = cl.session.push(userContent(text));
    cl.pending.started([uuid]);
    console.log(`broker: ${c.id}: claude turn started`);
  } catch (e) {
    console.error(`broker: ${c.id}: claude turn failed to start:`, msg(e));
    record(c, { type: "error", message: msg(e) });
    return void finish(c, "error", msg(e));
  }
  if (!claudeStore.get(c.id)?.name) autoTitle(c, [{ role: "user", content: text, created_at: new Date().toISOString() }]);
}

/** Composer/handoff message into a claude conversation. Idle: a new turn, or held in the outbox while the plan's usage
 * window is full. Running: join (Enter) answers an open question, else steers into the turn; no join (Ctrl+Enter,
 * handoffs) waits in the outbox as a turn of its own after this one. */
async function claudeSend(c: Conv, text: string, join: boolean, fail: Fail): Promise<string | undefined> {
  if (c.status !== "running") {
    const hold = engineHold("claude", null, usage().windows, []);
    if (hold) return holdMessage(c.id, text, hold, join, fail);
    startClaude(c, text);
    return "started a turn";
  }
  if (!join) return (await outboxAdd(c.id, text, null, "queued after the running claude turn", fail)) ? "queued after rocky's running turn (outbox)" : undefined;
  const q = openQuestion(c);
  if (q) {
    try {
      await answer(c, q, text);
      return "answered rocky's question";
    } catch (e) {
      return void fail(`answer: ${msg(e)}`);
    }
  }
  const cl = claudeConv(c);
  if (!cl.session.alive) return void fail("steer: the running turn's claude process is gone");
  const uuid = cl.session.push(userContent(text));
  cl.pending.add({ uuid, text });
  record(c, { type: "user", content: text, steer: true, uuid, time: new Date().toISOString() });
  console.log(`broker: ${c.id}: steer into the running claude turn (${cl.pending.size} not taken in yet)`);
  broadcastList();
  return "steered into the running turn";
}

/** A steer the running turn took in: stored. */
function foldIn(c: Conv, q: Queued) {
  claudeStore.append(c.id, "user", q.text);
  console.debug(`broker: ${c.id}: steer ${q.uuid} taken into the running turn`);
}

function onClaude(c: Conv, m: SdkMsg) {
  const cl = c.cl!;
  if (m.type === "rate_limit_event") {
    const info = m.rate_limit_info;
    const reset = resetAtMs(info);
    cl.rateLimitEventResetAt = reset;
    if (reset) {
      const status = (info as { status?: unknown }).status;
      if (c.status === "running" && !c.finishing) {
        record(c, { type: "notice", message: `Claude Code rate limit ${String(status)}; reset ${new Date(reset).toISOString()}` });
      }
      console.log(`broker: ${c.id}: Claude Code rate-limit status ${String(status)}, reset ${new Date(reset).toISOString()}`);
    }
  }
  if (m.type === "system") {
    if (m.subtype === "init" && !claudeStore.get(c.id)?.started) {
      claudeStore.update(c.id, { started: true });
      console.log(`broker: ${c.id}: claude session created (model ${m.model ?? "?"})`);
    } else if (m.subtype === "api_retry") {
      console.warn(`broker: ${c.id}: claude API retry ${m.attempt ?? "?"}/${m.max_retries ?? "?"}: ${m.error_status ?? ""} ${m.error ?? ""}`);
      if (c.status === "running" && !c.finishing) record(c, { type: "notice", message: `API retry ${m.attempt ?? "?"}/${m.max_retries ?? "?"} (${m.error_status ?? "?"} ${m.error ?? ""})`.trim() });
    }
    return;
  }
  if (!Translator.activity(m)) return;
  const parent = typeof m.parent_tool_use_id === "string" && m.parent_tool_use_id;
  if (c.status !== "running" || c.finishing) {
    if (m.type === "result") {
      console.warn(`broker: ${c.id}: claude result with no turn running here (${m.subtype}), dropped`);
      return cl.tr.reset();
    }
    if (m.type === "user") return; // tool results only come inside a turn
    // a turn the CLI started by itself: a steer that arrived after the last step of the previous one (stored with
    // it already), a background task finishing
    console.log(`broker: ${c.id}: claude started a turn on its own`);
    cl.session.busy();
    begin(c, null, {}, true);
    record(c, { type: "notice", message: "Claude Code started a turn by itself (late steer or background task)" });
  }
  if (m.type === "assistant" && !parent && Array.isArray(m.user_message_uuids)) for (const q of cl.pending.consumed(m.user_message_uuids.map(String))) foldIn(c, q);
  if (m.type === "result") return claudeResult(c, m);
  for (const f of cl.tr.translate(m)) onFrame(c, f);
}

function armClaudeRateLimitResume(c: Conv, resetAt: number, announce = false) {
  const cl = c.cl!;
  clearTimeout(cl.rateLimitTimer);
  cl.rateLimitResetAt = resetAt;
  cl.rateLimitFailure = true;
  if (announce) {
    claudeStore.update(c.id, { rateLimitResetAt: resetAt });
    flush(); // the process may restart at any point during a long wait
    record(c, { type: "notice", message: `Claude Code rate limit reached; automatically resuming at ${new Date(resetAt).toISOString()}` });
    console.warn(`broker: ${c.id}: Claude Code rate limit; turn parked until ${new Date(resetAt).toISOString()}`);
  }
  cl.rateLimitTimer = setTimeout(() => {
    if (c.status !== "running" || c.finishing || cl.rateLimitResetAt !== resetAt) return;
    if (Date.now() < resetAt) return armClaudeRateLimitResume(c, resetAt); // long timeout was capped; arm the remainder
    cl.rateLimitTimer = undefined;
    const storedInflight = state.inflight[c.id];
    const inflight = rateLimitRecovery(storedInflight) ?? (cl.rateLimitFailure && c.startedAt ? restoreAutonomousRecovery(resetAt, new Date(c.startedAt).toISOString()) : undefined);
    if (!inflight) {
      cl.rateLimitResetAt = cl.rateLimitEventResetAt = undefined;
      cl.rateLimitFailure = false;
      claudeStore.update(c.id, { rateLimitResetAt: undefined });
      console.error(`broker: ${c.id}: cannot resume parked rate-limit turn (inflight state missing)`);
      record(c, { type: "error", message: "Claude Code rate-limit turn could not resume because its inflight state is missing" });
      void finish(c, "error", "Claude Code rate-limit turn could not resume because its inflight state is missing");
      return;
    }
    cl.rateLimitResetAt = cl.rateLimitEventResetAt = undefined;
    cl.rateLimitFailure = false;
    claudeStore.update(c.id, { rateLimitResetAt: undefined });
    state.inflight[c.id] = { ...inflight, startedAt: Date.now() };
    flush();
    const prompt = `[someclaw: the Claude Code rate limit reset at ${new Date(resetAt).toISOString()}. Continue the interrupted ${inflight.autonomous ? "Claude Code task" : "request"}. First check the current state and effects of any actions that may have completed before the limit; do not blindly repeat them.]`;
    try {
      const uuid = cl.session.push(prompt);
      cl.pending.started([uuid]);
      record(c, { type: "user", content: prompt, time: new Date().toISOString(), uuid });
    } catch (e) {
      console.error(`broker: ${c.id}: failed to resume rate-limit turn: ${msg(e)}`);
      record(c, { type: "error", message: `Claude Code rate-limit resume failed: ${msg(e)}` });
      void finish(c, "error", `Claude Code rate-limit resume failed: ${msg(e)}`);
      return;
    }
    record(c, { type: "notice", message: "Claude Code rate limit reset; resuming the interrupted turn" });
    console.log(`broker: ${c.id}: Claude Code rate limit reset; resuming parked turn`);
  }, resetDelay(resetAt));
}

function claudeResult(c: Conv, m: SdkMsg) {
  const cl = c.cl!;
  clearTimeout(cl.stopTimer);
  if (isRateLimitFailure(m) && cl.rateLimitEventResetAt) {
    cl.tr.reset();
    armClaudeRateLimitResume(c, cl.rateLimitEventResetAt, true);
    return;
  }
  cl.rateLimitEventResetAt = undefined;
  const streamed = cl.tr.pendingText.trim();
  const [f] = cl.tr.translate(m);
  for (const q of cl.pending.settle()) foldIn(c, q);
  const u = (m.usage ?? {}) as Record<string, number>;
  console.log(
    `broker: ${c.id}: claude turn ${m.subtype}${m.terminal_reason ? ` (${m.terminal_reason})` : ""} in ${m.duration_ms ?? "?"} ms, ${m.num_turns ?? "?"} calls, ` +
      `in ${u.input_tokens ?? "?"} + cache read ${u.cache_read_input_tokens ?? "?"} / write ${u.cache_creation_input_tokens ?? "?"}, out ${u.output_tokens ?? "?"}; ` +
      `queued_turn_count ${m.queued_turn_count ?? "-"}`,
  );
  if (f?.type === "done") claudeStore.append(c.id, "assistant", String(f.full_response ?? "").trim() || streamed || "(no reply)");
  else if (f?.type === "aborted") claudeStore.append(c.id, "assistant", streamed ? `${streamed}\n\n[interrupted by user]` : "[interrupted by user]");
  else if (f?.type === "error") console.error(`broker: claude-error ${c.id}: ${JSON.stringify(m.errors ?? m.result ?? m.subtype)}`);
  if (f) onFrame(c, f); // ends the turn; finish starts the outbox's next item
}

/** The query ended (idle close, crash, killed): a running turn ends with it. */
function claudeEnded(c: Conv, error: string | null) {
  const cl = c.cl!;
  clearTimeout(cl.stopTimer);
  if (!isShuttingDown() && claudeStore.get(c.id)?.background) claudeStore.update(c.id, { background: undefined });
  if (c.status === "running" && !c.finishing && cl.rateLimitFailure) {
    console.warn(`broker: ${c.id}: Claude Code query closed while rate-limit turn is parked; preserving the scheduled resume`);
    return;
  }
  for (const resolve of cl.asks.values()) resolve(null);
  const lost = cl.pending.clear();
  const stopped = cl.tr.interrupted;
  const streamed = cl.tr.pendingText.trim();
  cl.tr.reset();
  if (c.status !== "running" || c.finishing) {
    if (lost.length) console.warn(`broker: ${c.id}: ${lost.length} claude steer(s) dropped with the query`);
    return;
  }
  if (stopped) {
    claudeStore.append(c.id, "assistant", streamed ? `${streamed}\n\n[interrupted by user]` : "[interrupted by user]");
    record(c, { type: "aborted" });
    return void finish(c, "idle", null, true);
  }
  const why = `claude: ${error ?? "query closed mid-turn"}${lost.length ? ` (${lost.length} steer(s) not taken in)` : ""}`;
  record(c, { type: "error", message: why });
  void finish(c, "error", why);
}

/** Stop: clean interrupt (the turn ends with its result), open questions cancelled; no result in time: killed. */
async function claudeAbort(c: Conv) {
  const cl = c.cl!;
  cl.tr.interrupted = true;
  clearTimeout(cl.rateLimitTimer);
  cl.rateLimitTimer = undefined;
  cl.rateLimitEventResetAt = cl.rateLimitResetAt = undefined;
  cl.rateLimitFailure = false;
  claudeStore.update(c.id, { rateLimitResetAt: undefined });
  for (const resolve of cl.asks.values()) resolve(null);
  clearTimeout(cl.stopTimer);
  cl.stopTimer = setTimeout(() => {
    console.warn(`broker: ${c.id}: no result ${STOP_GRACE_MS / 1000}s after the stop, killing the claude process`);
    cl.session.close("stop not taken", true);
  }, STOP_GRACE_MS);
  if (!cl.session.alive) return claudeEnded(c, null);
  try {
    await cl.session.interrupt();
  } catch (e) {
    console.warn(`broker: ${c.id}: interrupt failed (${msg(e)}), killing the claude process`);
    cl.session.close("interrupt failed", true);
  }
}

/** AskUserQuestion (canUseTool): each question as an ask_user frame, one at a time; denied without an answer. */
async function claudeAsk(c: Conv, input: Record<string, unknown>, toolUseId: string, signal: AbortSignal): Promise<PermissionResult> {
  const cl = c.cl!;
  const qs = questionsOf(input);
  const answers: string[] = [];
  for (const [i, q] of qs.entries()) {
    const f = askFrame(toolUseId, q, i);
    const answer = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), f.timeout_secs * 1000);
      const done = (a: string | null) => {
        clearTimeout(timer);
        cl.asks.delete(f.request_id);
        resolve(a);
      };
      if (signal.aborted) return done(null);
      signal.addEventListener("abort", () => done(null), { once: true });
      cl.asks.set(f.request_id, done);
      record(c, { type: "ask_user", ...f });
    });
    if (answer === null) {
      console.log(`broker: ${c.id}: AskUserQuestion ${f.request_id} got no answer (timeout, stop or cancelled)`);
      return { behavior: "deny", message: "The user did not answer (timed out, stopped or cancelled)." };
    }
    answers.push(answer);
  }
  return { behavior: "allow", updatedInput: withAnswers(input, answers) };
}

function claudeAnswer(c: Conv, requestId: string, text: string) {
  const resolve = c.cl!.asks.get(requestId);
  if (!resolve) throw new Error(`question ${requestId} is not open`);
  record(c, { type: "ask_user_answered", request_id: requestId, answer: text });
  resolve(text);
}

/** Turn that was running when someclaw stopped (its claude process died with it): resumed with a note, or lost. */
function claudeRecover(id: string, r: Inflight) {
  const c = conv(id);
  const cl = claudeConv(c);
  const meta = claudeStore.ensure(id);
  const resumes = meta.resumes ?? 0;
  c.gen = 1;
  c.status = "running";
  c.startedAt = r.startedAt;
  cl.base = r.base ?? claudeStore.history(id).length;
  c.turn = r.autonomous ? [] : [{ type: "user", content: r.text ?? "", time: r.time }];
  if (typeof meta.rateLimitResetAt === "number" && Number.isFinite(meta.rateLimitResetAt)) {
    cl.rateLimitResetAt = meta.rateLimitResetAt;
    cl.rateLimitFailure = true;
    const notice = `Claude Code rate limit reached; automatically resuming ${meta.rateLimitResetAt > Date.now() ? `at ${new Date(meta.rateLimitResetAt).toISOString()}` : "now"}`;
    c.turn.push({ type: "notice", message: notice });
    emit(id, { type: "notice", message: notice });
    armClaudeRateLimitResume(c, meta.rateLimitResetAt);
    console.log(`broker: ${id}: restored parked Claude Code rate-limit turn${meta.rateLimitResetAt > Date.now() ? ` until ${new Date(meta.rateLimitResetAt).toISOString()}` : ", resuming now"}`);
    return;
  }
  if (Date.now() - r.startedAt > RESUME_WINDOW_MS || resumes >= MAX_RESUMES || !meta.started) {
    const error = `turn lost on someclaw restart (${!meta.started ? "no claude session yet" : resumes >= MAX_RESUMES ? `resumed ${resumes} times already` : "started over 15 min ago"})`;
    console.error(`broker: ${id}: ${error}`);
    record(c, { type: "error", message: error });
    return void finish(c, "error", error);
  }
  const killed = meta.background ?? [];
  claudeStore.update(id, { resumes: resumes + 1, background: undefined });
  const what = r.background ? `and killed ${killed.length} background task(s)` : "mid-turn";
  record(c, { type: "notice", message: `someclaw restarted ${what}: resuming the claude session (${resumes + 1}/${MAX_RESUMES})` });
  console.log(`broker: ${id}: ${r.background ? `${killed.length} background task(s) were live` : "claude turn was running"} when someclaw stopped, resuming (${resumes + 1}/${MAX_RESUMES})`);
  cl.pending.started([cl.session.push(resumePrompt(killed, !r.background))]);
}

// ---------- channel conversations (zeroclaw-patches 0016) ----------
// A /ws/chat socket on a channel session key (WhatsApp) writes into that conversation: a message goes into the
// channel's queue (`accepted`, or a refusal code), steers a running channel turn like a WhatsApp message, and the reply
// comes back here only (ZeroClaw keeps it off WhatsApp). The socket follows every turn of the session by itself, any
// origin: `attached` (+ replay of the frames so far), then live, ending in done/aborted/error. A closed socket never
// cancels a turn: reopened with backoff, the gateway replays the running turn. Recent channel threads keep their
// socket open while the broker runs (watchChannels): WhatsApp turns show live, unread works.

const ACCEPT_TIMEOUT_MS = 15_000;
/** After an accepted message (or a reopen mid-turn) without `attached`: ask (`attach`) at these delays; still nothing
 * running after the last, the turn ended (or the message ran none). */
const START_CHECKS_MS = [3_000, 10_000, 30_000, 60_000];

const channelOf = (id: string) => convs.get(id)?.channel ?? session(id)?.channel_id ?? null;

/** Opens the sockets of kept channel threads (recent or viewed), lets the others close when idle. */
function watchChannels() {
  if (!state.token) return;
  const keep = new Set(keptChannels(sessions, new Set([...clients].map((ws) => ws.data.sub).filter((s): s is string => !!s)), Date.now()));
  // items ZeroClaw sends when free: their channel turns show live
  for (const [id, o] of outboxes) if (session(id)?.channel_id && o.items.some((i) => i.send_at === null || i.send_at === undefined)) keep.add(id);
  for (const c of convs.values()) {
    if (!c.channel || keep.has(c.id) || !c.keep) continue;
    console.log(`broker: ${c.id}: channel thread no longer kept open`);
    c.keep = false;
    clearTimeout(c.reconnectTimer);
    c.reconnectTimer = undefined;
    if (c.up && !c.idleTimer) closeWhenIdle(c);
  }
  for (const id of keep) {
    const c = conv(id);
    if (!c.keep) console.log(`broker: ${id}: keeping channel socket open (${session(id)?.channel_id})`);
    c.keep = true;
    clearTimeout(c.idleTimer);
    c.idleTimer = undefined;
    if (!c.up && !c.reconnectTimer) upstream(c).catch(() => {}); // failures: channelClosed() retries
  }
}

function onChannelEvent(c: Conv, m: GatewayEvent) {
  switch (m.type) {
    case "session_start":
      if (typeof m.channel === "string") c.channel = m.channel;
      console.log(`broker: ${c.id}: channel socket open (${c.channel}, ${m.message_count ?? "?"} messages)`);
      if (c.openError && c.error === c.openError) {
        c.error = null;
        broadcastList();
      }
      c.openError = null;
      c.backoff = 0;
      // reopened mid-turn: the gateway replays a running turn by itself; none = it ended meanwhile
      if (c.status === "running" && !c.finishing) armStartCheck(c, true);
      return;
    case "info":
      return console.debug(`broker: ${c.id}: gateway info ${m.code ?? JSON.stringify(m)}`);
    case "connected":
    case "cron_result":
      return;
    case "session_appended":
      return appended(c.id, m);
    case "outbox":
      return onOutbox(c, m);
    case "outbox_sent":
      return onOutboxSent(c, m);
    case "accepted": {
      const w = c.waiters.shift();
      if (!w) return console.warn(`broker: ${c.id}: accepted ${m.message_id} without a waiting send`);
      return w.resolve(m);
    }
  }
  if (m.type === "error") {
    const code = String(m.code ?? "");
    if (SEND_REFUSALS.has(code) && c.waiters.length) return c.waiters.shift()!.reject(new Error(refusalText(m)));
    if (OPEN_REFUSALS.has(code)) {
      // socket refused: the gateway closes it (1008), channelClosed() reports it
      c.openError = refusalText(m);
      return console.warn(`broker: ${c.id}: channel socket refused: ${c.openError}`);
    }
    if (NON_FATAL.has(code) || code === "NO_RUNNING_TURN" || code === "UNSUPPORTED_ON_CHANNEL_SESSION" || SEND_REFUSALS.has(code))
      return console.warn(`broker: ${c.id}: ${refusalText(m)}`);
  }
  if (c.finishing) return void c.early.push(m);
  if (m.type === "rate_limit_wait") return parkedFrame(c, m);
  if (m.type === "attached") return onChannelAttached(c, m);
  if (c.status !== "running" || !c.channelTurn) {
    if (m.type === "channel_notice" && c.status === "running") {
      // reply to a web message that ran no turn (e.g. a command): shown, nothing more to wait for
      console.log(`broker: ${c.id}: channel notice outside a turn while waiting for one: message ran no turn`);
      record(c, { type: "notice", message: String(m.content ?? ""), channel: true });
      c.noReply = true;
      return void finish(c, "idle");
    }
    return console.warn(`broker: ${c.id}: channel ${m.type} outside a followed turn, dropped`);
  }
  if (m.type === "channel_turn") {
    c.origin = m.origin === "web" ? "web" : "channel";
    console.log(`broker: ${c.id}: following channel turn ${m.turn_id} (origin ${c.origin}, attempt ${m.attempt ?? 0})`);
  } else if (m.type === "steer" || m.type === "steer_queued") channelSteer(c, m);
  else {
    if (m.type === "done" && m.no_reply) c.noReply = true;
    onFrame(c, m.type === "channel_notice" ? { type: "notice", message: String(m.content ?? ""), channel: true } : m);
  }
  if (c.replay && c.status === "running" && !c.finishing && --c.replay === 0) channelReplayed(c);
}

/** steer / steer_queued of the followed channel turn (zeroclaw-patches 0019): shown as a user event, once per
 * message_id (a web one may be shown at `accepted` already). Queued: ZeroClaw runs it as the next channel turn, which
 * this socket follows anyway: nothing started here (no queuedNext). */
function channelSteer(c: Conv, m: GatewayEvent) {
  const id = String(m.message_id ?? "");
  if (!id) return console.warn(`broker: ${c.id}: channel ${m.type} without message_id, dropped`);
  const what = `${m.type === "steer_queued" ? "queued steer" : "steer"} ${id} (${m.origin ?? "?"})`;
  const { event, changed } = applySteer(c.turn, m, new Date().toISOString());
  if (event) record(c, event);
  if (changed && !c.replay) void pushSnapshot(c.id).catch((e) => console.error(`broker: snapshot ${c.id}:`, msg(e)));
  console.debug(`broker: ${c.id}: channel ${what} ${event ? "shown" : changed ? "updated" : "already shown"}${c.replay ? " (replay)" : ""}`);
}

function onChannelAttached(c: Conv, m: GatewayEvent) {
  clearTimeout(c.startTimer);
  const parked = !m.running && m.pending ? parseParked(m.rate_limit_wait as GatewayEvent, m.turn_id) : null;
  if (parked) {
    // parked on a 429 (zeroclaw-patches 0020): the socket gets `attached` running once ZeroClaw resumes it
    if (c.status !== "running") begin(c, null);
    c.channelTurn = parked.turn_id;
    c.startChecks = 0;
    c.replay = 0;
    if (!onParked(c, parked, "attach")) armParkCheck(c);
    return void pushSnapshot(c.id).catch((e) => console.error(`broker: snapshot ${c.id}:`, msg(e)));
  }
  if (!m.running) {
    if (c.status !== "running") return;
    // our attach: nothing runs. Waiting for the start of an accepted message: ask again a bit later.
    if (!c.channelTurn && (c.startChecks ?? 0) < START_CHECKS_MS.length) return armStartCheck(c);
    console.log(`broker: ${c.id}: ${c.channelTurn ? `channel turn ${c.channelTurn} ended while not followed` : "accepted message started no turn"}, reading the history`);
    return void finish(c, "idle");
  }
  const id = String(m.turn_id ?? "");
  if (c.status === "running" && c.channelTurn && c.channelTurn !== id) {
    // the followed turn ended while the socket was down; this is the next one (followed once that one finished)
    console.log(`broker: ${c.id}: channel turn ${c.channelTurn} ended unseen, ${id} runs now`);
    c.early.push(m);
    return void finish(c, "idle");
  }
  const attempt = Number(m.attempt) || 0;
  let note: string | null = null;
  if (c.status === "running" && c.channelTurn === id && c.parked) unparked(c, attempt);
  else if (c.status === "running" && c.channelTurn === id) {
    const mark = c.resumeMark;
    if (!mark || mark.attempt === attempt) {
      // same run again (socket reopened, or our attach): its replay has every step since the mark
      if (mark) {
        // steers cut here come back in the replay (0019); older gateways don't replay ours: put back after it
        c.restore = [...(c.restore ?? []), ...c.turn.slice(mark.turn).filter((e) => e.type === "user" && e.message_id)];
        c.turn.length = mark.turn;
        c.tools.length = mark.tools;
      }
      if (c.reattached) note = "channel socket reopened: steps above replayed by the gateway";
    } else {
      // ZeroClaw restarted and resumed the turn: the killed run's steps stay, the replay is the resumed run's
      const closed = interruptedCalls(c.tools);
      const n: GatewayEvent = { type: "notice", message: `ZeroClaw restarted mid-turn and resumed it (attempt ${attempt})` };
      for (const e of [...closed, n]) {
        record(c, e);
        c.tools.push(e);
      }
    }
  } else {
    if (c.status !== "running") begin(c, null); // WhatsApp turn (or ours, its `accepted` still to come)
    // the turn's prompt is in the history now: the pending copy goes, the snapshot after the replay shows it. Carried
    // (queued) steers: back after the replay, unless it or the history has them (one of them is this turn's prompt).
    c.restore = [...(c.restore ?? []), ...c.turn.filter((e) => e.type === "user" && e.carried)];
    c.turn = c.turn.filter((e) => !(e.type === "user" && (e.pending_start || e.carried)));
    c.channelTurn = id;
  }
  c.reattached = false;
  c.startChecks = 0;
  c.resumeMark = { attempt, turn: c.turn.length, tools: c.tools.length };
  c.replay = Number(m.replayed) || 0;
  console.log(`broker: ${c.id}: attached to channel turn ${id}${attempt ? ` (attempt ${attempt})` : ""}, ${c.replay} frames replayed`);
  if (note) c.turn.push({ type: "notice", message: note });
  if (!c.replay) channelReplayed(c);
}

function channelReplayed(c: Conv) {
  const back = missingAfterReplay(c.turn, c.restore ?? []);
  c.restore = [];
  if (back.length) console.debug(`broker: ${c.id}: ${back.length} steer(s) not in the replay, put back`);
  c.turn.push(...back);
  void dropStarted(c)
    .catch((e) => console.warn(`broker: ${c.id}: history for queued steers: ${msg(e)}`))
    .then(() => pushSnapshot(c.id))
    .catch((e) => console.error(`broker: snapshot ${c.id}:`, msg(e)));
  broadcastList();
}

/** Carried (queued) steers whose turn started: the history has them now. */
async function dropStarted(c: Conv) {
  if (!c.turn.some((e) => e.carried)) return;
  const h = await history(c.id);
  const before = c.turn.length;
  c.turn = c.turn.filter((e) => !(e.carried && inRecentHistory(h, String(e.content ?? ""))));
  if (c.turn.length < before) console.debug(`broker: ${c.id}: ${before - c.turn.length} queued steer(s) in the history now, dropped`);
}

/** Turn expected on the channel socket but no `attached` yet: `attach` asks (answers running or not). */
function armStartCheck(c: Conv, reopened = false) {
  clearTimeout(c.startTimer);
  if (reopened) c.reattached = !!c.channelTurn;
  const i = reopened ? 0 : (c.startChecks ?? 0);
  if (!reopened) c.startChecks = i + 1;
  c.startTimer = setTimeout(() => {
    if (c.status !== "running" || c.finishing || c.up?.readyState !== WebSocket.OPEN) return;
    console.debug(`broker: ${c.id}: no channel turn followed yet, asking the gateway (check ${i + 1})`);
    c.up.send(JSON.stringify({ type: "attach" }));
  }, START_CHECKS_MS[Math.min(i, START_CHECKS_MS.length - 1)]);
}

/** Channel socket closed: pending sends fail, kept (or mid-turn) sockets reopen with backoff. */
function channelClosed(c: Conv, reason: string, opened: boolean) {
  clearTimeout(c.startTimer);
  const refused = c.openError;
  const error = refused ? `${refused} (socket closed ${reason})` : `gateway socket closed ${reason}`;
  for (const w of c.waiters.splice(0)) w.reject(new Error(error));
  const following = c.status === "running" && !c.finishing;
  if (refused) {
    console.warn(`broker: ${c.id}: channel socket closed after refusal: ${error}`);
    // unknown session (deleted, e.g. /new): no error banner, the next inbound message recreates it
    if (!sessionUnknown(refused) || following) c.error = refused;
    if (following) {
      record(c, { type: "error", message: error });
      void finish(c, "error", error);
    }
    broadcastList();
  } else if (opened) console.log(`broker: ${c.id}: channel socket closed ${reason}${following ? " mid-turn (the turn keeps running)" : ""}`);
  else console.warn(`broker: ${c.id}: channel socket failed to open: ${reason}`);
  if (following && !refused) c.reattached = !!c.channelTurn;
  if (!c.keep && !(following && !refused)) return;
  const delay = reconnectDelay(c.backoff ?? 0, !!refused);
  c.backoff = (c.backoff ?? 0) + 1;
  console.log(`broker: ${c.id}: reopening channel socket in ${delay} ms (attempt ${c.backoff})`);
  clearTimeout(c.reconnectTimer);
  c.reconnectTimer = setTimeout(() => {
    c.reconnectTimer = undefined;
    if (!c.up && (c.keep || c.status === "running")) upstream(c).catch(() => {}); // failures: closed again, retried
  }, delay);
}

/** Message into a channel conversation: idle starts a channel turn, running steers it (ZeroClaw decides; a turn past
 * its last step runs it as the next turn). Waits for `accepted` so refusals reach the composer. */
async function channelSend(c: Conv, text: string, fail: Fail): Promise<string | undefined> {
  let m: GatewayEvent;
  try {
    const up = await upstream(c);
    m = await new Promise<GatewayEvent>((resolve, reject) => {
      const w: Waiter = {
        resolve: (m) => (clearTimeout(t), resolve(m)),
        reject: (e) => (clearTimeout(t), reject(e)),
      };
      const t = setTimeout(() => {
        c.waiters.splice(c.waiters.indexOf(w), 1);
        reject(new Error(`no answer to the message within ${ACCEPT_TIMEOUT_MS / 1000} s (it may still arrive)`));
      }, ACCEPT_TIMEOUT_MS);
      c.waiters.push(w);
      up.send(JSON.stringify({ type: "message", content: text }));
    });
  } catch (e) {
    console.warn(`broker: ${c.id}: message into ${c.channel ?? "channel"} conversation refused: ${msg(e)}`);
    return void fail(msg(e));
  }
  const running = c.status === "running" && !c.finishing;
  console.log(`broker: ${c.id}: message ${m.message_id} accepted by ${c.channel} (turn running: ${!!m.turn_running}, following: ${running})`);
  noteFirst(c.id, text);
  if (running || m.turn_running) {
    if (!running) {
      begin(c, null);
      armStartCheck(c);
    }
    // keyed by message_id: the turn's steer frame (zeroclaw-patches 0019) may have come first; older gateways send none
    const id = String(m.message_id ?? "");
    if (id && shown(c.turn, id)) console.debug(`broker: ${c.id}: steer ${id} (web) shown by its frame already`);
    else record(c, { type: "user", content: text, steer: true, ...(id && { message_id: id }), origin: "web", time: new Date().toISOString() });
    broadcastList();
    return "steered into the running channel turn";
  }
  begin(c, null);
  // shown until the turn starts (then the history has it)
  record(c, { type: "user", content: text, time: new Date().toISOString(), pending_start: true });
  armStartCheck(c);
  return `sent into the ${c.channel} conversation`;
}

// ---------- restarts mid-turn ----------
// someclaw restart or lost gateway socket: the gateway keeps running the turn (a closed /ws/chat socket doesn't cancel
// it). ZeroClaw restart: ZeroClaw resumes the killed turn itself (zeroclaw-patches 0013) and keeps the session
// running. Either way the broker polls /api/sessions/running and sends `attach` on a new socket (zeroclaw-patches
// 0004): the gateway replays the turn's frames so far and streams the rest; a turn still waiting to resume answers
// `pending` and streams once it starts. Attached sockets steer and answer like the owner. Not running: the reply is
// in the history, or the turn is lost. Gateway without attach: poll until the turn ends.

const RECOVER_POLL_MS = 3_000; // gateway up, turn still running there: wait for it to end
const RECOVER_GIVE_UP_MS = 30 * 60_000; // gateway unreachable this long: stop waiting
const QUEUED_START_MS = 60_000; // server-side queued turn not running yet this long after the last one: lost
const MAX_ATTACH_TRIES = 3;
const STEP_TYPES = new Set(["tool_call", "tool_result", "plan", "subagent_event"]); // persisted with the turn (gateway history has none)

function detach(c: Conv, reason: string) {
  if (c.recovering) return;
  console.error(`broker: ${c.id}: ${reason}, recovering`);
  c.recovering = true;
  record(c, { type: "notice", message: `${reason}: checking whether the turn survived` });
  void recover(c);
}

async function recover(c: Conv) {
  const gen = c.gen;
  const since = Date.now();
  let lastError = "";
  const current = () => c.recovering && c.gen === gen && c.status === "running" && !c.finishing;
  while (current()) {
    let wait = RECOVER_POLL_MS;
    try {
      if (!state.token) throw new Error("no gateway token");
      const running = await api<{ sessions: { session_id: string }[] }>(state.token, "/api/sessions/running");
      if (!current()) return;
      if (running.sessions.some((s) => s.session_id === c.id)) {
        if ((c.attachTries ?? 0) < MAX_ATTACH_TRIES) return await attach(c);
      } else if (await replied(c)) {
        if (!current()) return;
        c.recovering = false;
        console.log(`broker: ${c.id}: turn ended on the gateway without us, reply in the history`);
        return void finish(c, "idle");
      } else if (Date.now() >= (c.expectUntil ?? 0)) return await lost(c);
    } catch (e) {
      if (msg(e) !== lastError) console.error(`broker: recover ${c.id}: ${(lastError = msg(e))}`);
      if (Date.now() - since > RECOVER_GIVE_UP_MS) return void finish(c, "error", `turn lost: gateway unreachable for 30 min (${lastError})`);
      if (gatewayDown(e)) wait = DOWN_RETRY_MS; // restarting: reattach as soon as it's back
    }
    await Bun.sleep(wait);
  }
}

/** The history ends in a reply newer than this turn's start. */
async function replied(c: Conv) {
  const last = (await history(c.id)).at(-1);
  return last?.role === "assistant" && parseTime(last.created_at) >= (c.startedAt ?? 0);
}

/** Not running, no reply: killed and not resumed (ZeroClaw restarted), or aborted/failed elsewhere. */
async function lost(c: Conv) {
  c.recovering = false;
  let restartedAt: string | null = null;
  try {
    const { daemon_started_at } = await api<{ daemon_started_at: string }>(state.token!, "/api/status");
    if (parseTime(daemon_started_at) > (c.startedAt ?? 0)) restartedAt = daemon_started_at;
  } catch (e) {
    console.error(`broker: ${c.id}: status for a lost turn:`, msg(e));
  }
  const error = restartedAt
    ? `turn lost in ZeroClaw restart (${restartedAt}, not resumable)`
    : "turn ended without a reply while someclaw wasn't connected to it (aborted elsewhere or failed)";
  console.error(`broker: ${c.id}: ${error}`);
  record(c, { type: "error", message: error });
  return finish(c, "error", error);
}

/** Follow the still-running turn on a new gateway socket: onAttached() takes the answer. */
async function attach(c: Conv) {
  c.attachTries = (c.attachTries ?? 0) + 1;
  c.attaching = true;
  try {
    dropUpstream(c, "reattach");
    const up = await upstream(c);
    up.send(JSON.stringify({ type: "attach" }));
    const attempt = c.attachTries;
    setTimeout(() => c.attachTries === attempt && attachFailed(c, "no `attached` frame within 15 s"), 15_000);
  } catch (e) {
    attachFailed(c, msg(e));
  }
}

/** Attach didn't work: back to polling (recover()), which retries it up to MAX_ATTACH_TRIES. Unsupported: never again. */
function attachFailed(c: Conv, why: string, unsupported = false) {
  if (!c.attaching) return;
  c.attaching = false;
  if (unsupported) c.attachTries = MAX_ATTACH_TRIES;
  console.error(`broker: ${c.id}: attach failed (${why}), polling instead`);
  if (c.attachTries! >= MAX_ATTACH_TRIES) record(c, { type: "notice", message: `reattach failed: ${why}. Waiting for the turn to end; steps until then aren't shown` });
  setTimeout(() => recover(c), RECOVER_POLL_MS);
}

function onAttached(c: Conv, m: GatewayEvent) {
  c.attaching = false;
  if (c.status !== "running" || c.finishing) return console.warn(`broker: attached frame for idle ${c.id}, dropped`);
  const kind = attachKind(m, c.resumeMark?.attempt);
  if (kind === "parked") {
    // parked on a 429: the socket stays attached, `attached` running follows once ZeroClaw resumes it
    c.recovering = false;
    c.attached = true;
    c.replay = 0;
    const p = parseParked(m.rate_limit_wait as GatewayEvent, m.turn_id);
    if (!p) console.warn(`broker: ${c.id}: parked attach without usable rate_limit_wait: ${JSON.stringify(m)}`);
    else if (!onParked(c, p, "attach")) armParkCheck(c);
    return void pushSnapshot(c.id);
  }
  if (kind === "ended") {
    // ended in between (or never resumed): the history tells
    c.recovering = true;
    return void recover(c);
  }
  c.recovering = false;
  c.attached = true;
  const attempt = Number(m.attempt) || 0;
  if (c.parked && m.resumed) unparked(c, attempt);
  else if (kind === "fresh") {
    // the replay has every step
    const prompt = c.turn[0]?.type === "user" ? c.turn[0] : undefined;
    c.turn = prompt ? [prompt] : [];
    c.tools = [];
  } else if (c.resumeMark?.attempt === attempt) {
    // same resumed run again: its frames come again
    c.turn.length = c.resumeMark.turn;
    c.tools.length = c.resumeMark.tools;
  } else {
    // ZeroClaw resumed the killed turn: its steps so far stay (the replay only has the resumed run's)
    const closed = interruptedCalls(c.tools);
    const note: GatewayEvent = { type: "notice", message: `ZeroClaw restarted mid-turn and resumed it (attempt ${attempt})` };
    for (const e of [...closed, note]) {
      record(c, e);
      c.tools.push(e);
    }
    c.resumeMark = { attempt, turn: c.turn.length, tools: c.tools.length };
  }
  if (c.parked) {
    // running again without `resumed` (unexpected): whatever it is, not parked anymore
    console.warn(`broker: ${c.id}: parked turn ${c.parked.turn_id} running again (${kind}), no longer parked`);
    c.parked = undefined;
    clearTimeout(c.parkTimer);
  }
  c.resumePending = kind === "pending";
  c.replay = kind === "pending" ? 0 : Number(m.replayed) || 0;
  console.log(`broker: ${c.id}: attached to running turn ${m.turn_id} (${kind}${attempt ? `, attempt ${attempt}` : ""}), ${c.replay} frames replayed`);
  if (kind === "pending") {
    c.turn.push({ type: "notice", message: `ZeroClaw restarted: turn resumes (attempt ${attempt}), waiting for it to start` });
    void pushSnapshot(c.id);
    broadcastList();
  } else if (!c.replay) replayed(c);
}

function replayed(c: Conv) {
  c.turn.push({ type: "notice", message: "reattached to the running turn: steps above replayed by the gateway" });
  void pushSnapshot(c.id);
  broadcastList();
}

/** Turns that were running when someclaw stopped: reattached (or their reply read) once the gateway answers. */
function recoverInflight() {
  let restored = false;
  for (const id of claudeStore.ids()) {
    const meta = claudeStore.get(id)!;
    if (engineOf(id) !== "claude" || state.inflight[id]) continue;
    const recovery = restoreAutonomousRecovery(meta.rateLimitResetAt, meta.last_activity);
    if (recovery) {
      state.inflight[id] = recovery;
      restored = true;
      console.log(`broker: ${id}: restored autonomous Claude Code rate-limit recovery after restart`);
    } else if (meta.background?.length && meta.started) {
      const now = new Date();
      state.inflight[id] = { text: "", autonomous: true, background: true, startedAt: now.getTime(), time: now.toISOString() };
      restored = true;
      console.log(`broker: ${id}: idle with ${meta.background.length} background task(s) when someclaw stopped, resuming`);
    }
  }
  if (restored) save();
  for (const [id, r] of Object.entries(state.inflight)) {
    if (engineOf(id) === "claude") {
      claudeRecover(id, r);
      continue;
    }
    const c = conv(id);
    c.gen = 1;
    c.status = "running";
    c.startedAt = r.startedAt;
    c.turn = [{ type: "user", content: r.text, time: r.time, ...(r.fork && { fork: r.fork }) }, { type: "notice", message: "someclaw restarted mid-turn: reattaching" }];
    c.recovering = true;
    console.log(`broker: ${id}: was running when someclaw stopped, reattaching`);
    void recover(c);
  }
}

// ---------- rate limits (zeroclaw-patches 0020) ----------
// ZeroClaw parks a turn that hits a provider 429 (`rate_limit_wait`, terminal for that socket's turn) and resumes it
// itself at resume_at, up to max_parks times, then fails it (RATE_LIMITED error). The broker only follows: the turn stays
// "running" with `parked`, the socket attaches (`attached` pending + rate_limit_wait) and gets the resumed turn's frames.
// Never resent from here. Limits are per provider ref; someclaw only holds new messages of a conversation whose own
// provider is limited (holdFor): Anthropic plan windows for anthropic.*, ZeroClaw's 429s (GET /api/rate-limits) per ref.

const MAX_TIMER_MS = 2 ** 31 - 1;
const PARK_GRACE_MS = 60_000; // after resume_at without a resumed turn: look again
const LIMITS_STALE_MS = 30_000;

let limits: Limits = { providers: [], error: null };
let limitsAt = 0;
let limitsPoll: Promise<void> | null = null;
let limitsMissing = false; // gateway without GET /api/rate-limits (< 0020): logged once

/** ZeroClaw's per-provider 429 limits, at most LIMITS_STALE_MS old (force: now). Never throws. */
function refreshLimits(force = false): Promise<void> {
  if (!force && Date.now() - limitsAt < LIMITS_STALE_MS) return limitsPoll ?? Promise.resolve();
  return (limitsPoll ??= (async () => {
    limitsAt = Date.now();
    const before = JSON.stringify(limits);
    try {
      if (!state.token) throw new Error("no gateway token");
      const body = await api<unknown>(state.token, "/api/rate-limits");
      limits = { providers: parseLimits(body), error: null };
      limitsMissing = false;
    } catch (e) {
      if (e instanceof GatewayError && e.status === 404) {
        if (!limitsMissing) console.warn("broker: gateway has no /api/rate-limits (needs zeroclaw-patches 0020): only Anthropic usage windows hold messages");
        limitsMissing = true;
        limits = { providers: [], error: null };
      } else {
        if (limits.error !== msg(e)) console.error(`broker: rate limits: ${msg(e)}`);
        limits = { ...limits, error: msg(e) };
      }
    } finally {
      limitsPoll = null;
    }
    if (JSON.stringify(limits) !== before) {
      console.log(`broker: provider limits now ${limits.providers.map((p) => `${p.provider} until ${p.resume_at}`).join(", ") || "none"}`);
      broadcastUsage();
    }
  })());
}

/** A rate_limit_wait seen before the next poll: holds that provider right away. */
function noteLimit(p: Parked) {
  const rest = limits.providers.filter((l) => l.provider !== p.provider);
  const l: ProviderLimit = { provider: p.provider, resume_at: p.resume_at, ...(p.window && { window: p.window }) };
  limits = { ...limits, providers: [...rest, l] };
  broadcastUsage();
}

function broadcastUsage() {
  const m: ServerMsg = { type: "usage", usage: usage(), limits };
  for (const ws of clients) send(ws, m);
}

/** Provider ref a conversation's next turn runs on; null = unknown (default not loaded). Channel threads: the agent's
 * default (model_provider ignored there). */
const providerOf = (id: string) => (channelOf(id) ? null : state.models[id]) ?? defaultModel();

/** rate_limit_wait on a gateway socket: the owner gets it (maybe twice: turn frame + session event), other sockets of
 * the session as session event (turn started elsewhere: followed from now on). */
function parkedFrame(c: Conv, m: GatewayEvent) {
  const p = parseParked(m);
  if (!p) return console.warn(`broker: ${c.id}: unusable rate_limit_wait ${JSON.stringify(m)}`);
  // last turn still finishing: the list poll adopts this one once it's done (adoptRunning)
  if (c.finishing) return console.log(`broker: ${c.id}: turn ${p.turn_id} parked while the last one finishes, left to the list poll`);
  if (c.status !== "running") {
    console.log(`broker: ${c.id}: turn ${p.turn_id} started elsewhere is parked, following it`);
    begin(c, null);
  }
  if (c.channel) {
    if (c.channelTurn && c.channelTurn !== p.turn_id) console.warn(`broker: ${c.id}: parked channel turn ${p.turn_id} isn't the followed ${c.channelTurn}, following it`);
    c.channelTurn = p.turn_id;
  }
  if (!onParked(c, p, "frame")) return;
  if (c.channel) return; // the channel socket follows every turn of its session by itself
  // the socket's turn ended: attach (a fresh socket) to get the resumed run's frames
  c.attachTries = 0;
  c.recovering = false;
  void attach(c);
}

/** Records a park (once per turn + park number). False: seen already. */
function onParked(c: Conv, p: Parked, via: string): boolean {
  noteLimit(p);
  void refreshLimits(true);
  if (c.parked?.turn_id === p.turn_id && c.parked.park === p.park) {
    console.debug(`broker: ${c.id}: rate_limit_wait for turn ${p.turn_id} again (${via}), already parked`);
    c.parked = p;
    return false;
  }
  c.parked = p;
  c.resumePending = false;
  console.log(`broker: ${c.id}: turn ${p.turn_id} parked by ZeroClaw on ${p.provider} 429${p.window ? ` (${p.window})` : ""}, resumes ${p.resume_at} (wait ${p.park}/${p.max_parks}, via ${via})`);
  const n: GatewayEvent = { type: "notice", message: `${p.provider} rate limit${p.window ? ` (${p.window})` : ""}: ZeroClaw parked the turn, resumes ${p.resume_at} (wait ${p.park}/${p.max_parks})` };
  record(c, n);
  c.tools.push(n);
  armParkCheck(c);
  broadcastList();
  return true;
}

/** Parked turn resumed (`attached` running): the parked run's steps stay, the replay is the resumed run's. */
function unparked(c: Conv, attempt: number) {
  const p = c.parked!;
  c.parked = undefined;
  clearTimeout(c.parkTimer);
  const closed = interruptedCalls(c.tools);
  const n: GatewayEvent = { type: "notice", message: `${p.provider} limit reset: ZeroClaw resumed the turn (wait ${p.park}/${p.max_parks})` };
  for (const e of [...closed, n]) {
    record(c, e);
    c.tools.push(e);
  }
  c.resumeMark = { attempt, turn: c.turn.length, tools: c.tools.length };
  console.log(`broker: ${c.id}: parked turn ${p.turn_id} resumed (wait ${p.park}/${p.max_parks}, attempt ${attempt})`);
  broadcastList();
}

/** Still parked a while after resume_at (missed `attached`, socket trouble): ask again. */
function armParkCheck(c: Conv) {
  clearTimeout(c.parkTimer);
  const p = c.parked;
  if (!p) return;
  const delay = Math.min(Math.max(0, Date.parse(p.resume_at) - Date.now()) + PARK_GRACE_MS, MAX_TIMER_MS);
  c.parkTimer = setTimeout(() => {
    if (c.parked !== p || c.status !== "running" || c.finishing) return;
    if (Date.parse(p.resume_at) + PARK_GRACE_MS > Date.now()) return armParkCheck(c); // timer capped
    console.warn(`broker: ${c.id}: parked turn ${p.turn_id} not resumed ${PARK_GRACE_MS / 1000} s after ${p.resume_at}, asking the gateway`);
    if (c.channel) {
      if (c.up?.readyState === WebSocket.OPEN) c.up.send(JSON.stringify({ type: "attach" }));
      else upstream(c).catch(() => {}); // channelClosed() retries; session_start then attaches
    } else if (!c.recovering) {
      c.recovering = true;
      c.attachTries = 0;
      void recover(c);
    }
    armParkCheck(c); // and again later, until it resumes or ends
  }, delay);
}

/** Turn found running on the gateway (list poll) without being followed here: someclaw restarted, or started elsewhere
 * (outbox API, cron, dashboard; parked: also WhatsApp). Attaching streams it; parked: its park details and, later, the
 * resumed run. */
function adoptRunning(id: string, why: string, prompt: { text: string; time: string | null } | null) {
  const c = conv(id);
  const channel = !!session(id)?.channel_id;
  // gateway turn: its prompt (zeroclaw-patches 0026) shows + gives preview, issue and title now, not at turn end.
  // Channel turns have theirs in the history already.
  const shown = channel ? null : prompt;
  console.log(`broker: ${id}: ${why}, following it${channel ? "" : shown ? " (prompt known)" : " (prompt unknown until it ends)"}`);
  begin(c, shown?.text ?? null, shown?.time ? { time: shown.time } : {});
  if (shown) autoTitle(c, [{ role: "user", content: shown.text, created_at: shown.time ?? new Date().toISOString() }]);
  if (channel) {
    upstream(c).then(() => armStartCheck(c), () => {}); // failures: channelClosed() retries
    return;
  }
  c.recovering = true;
  void recover(c);
}

// ---------- outbox (ZeroClaw's, zeroclaw-patches 0024) ----------
// Messages queued after a running turn or at a full window, scheduled ones and late steers live in ZeroClaw's session
// outbox: it sends one item per turn (never joined: a turn's tool context grows) once the session is free and its
// provider isn't rate limited, and pauses after a failed or stopped turn. The broker mirrors it (`outbox` frames, list
// poll), adds/edits/drops items over REST and follows the turns it starts: `outbox_sent` (gateway sessions run it
// headless: attached here; channel sessions stream it on the channel socket like any channel turn).

const gwOutbox = outboxClient(GATEWAY, () => state.token);
/** Sessions whose outbox has items or is paused. */
const outboxes = new Map<string, GwOutbox>();
/** Item id -> content: outbox_sent may come after the `outbox` frame that dropped the item. */
const itemText = new Map<string, string>();
const ITEM_TEXT_KEPT = 500;
let outboxMissing = false; // gateway without the outbox routes (< 0024): logged once
let migrateError: string | null = null;
let migratedAt = 0;
const MIGRATE_RETRY_MS = 60_000;

const legacyPending = () => Object.keys(state.resume).length + Object.keys(state.outbox).length + Object.keys(state.scheduled).length > 0;

type Awaitable<T> = T | Promise<T>;
/** One outbox per conversation, ZeroClaw's (gateway REST, it sends the items) or someclaw's own for claude threads
 * (persisted here, sent by claudeDispatch): same items and rules, so queueing, holds, schedule, Edit and Now share code. */
type OutboxStore = {
  name: string;
  cached(id: string): GwOutbox | undefined;
  enqueue(id: string, content: string, sendAt: number | null): Awaitable<GwOutboxItem>;
  patch(id: string, item: string, p: { content?: string; send_at?: number | null }): Awaitable<GwOutboxItem>;
  remove(id: string, item: string): Awaitable<unknown>;
  resume(id: string): Awaitable<GwOutbox>;
  /** After a change made here: fresh copy from ZeroClaw, or (claude) the list + whatever can go now. */
  changed(id: string): void;
};

const gwStore: OutboxStore = {
  name: "ZeroClaw's outbox",
  cached: (id) => outboxes.get(id),
  enqueue: (id, content, sendAt) => gwOutbox.enqueue(id, content, sendAt, runAs(id)),
  patch: (id, item, p) => gwOutbox.patch(id, item, p),
  remove: (id, item) => gwOutbox.remove(id, item),
  resume: (id) => gwOutbox.resume(id),
  changed: (id) => void syncOutbox(id),
};

const localStore: OutboxStore = {
  name: "someclaw's outbox",
  cached: (id) => (localBox.has(id) ? localBox.get(id) : undefined),
  enqueue: (id, content, sendAt) => localBox.enqueue(id, content, sendAt),
  patch: (id, item, p) => localBox.patch(id, item, p),
  remove: (id, item) => localBox.remove(id, item),
  resume: (id) => localBox.resume(id),
  changed: (id) => {
    broadcastList();
    claudeDispatch(conv(id), "outbox changed");
  },
};

const storeFor = (id: string) => (engineOf(id) === "claude" ? localStore : gwStore);

function outboxOf(id: string) {
  const ui = toUi(storeFor(id).cached(id), usage().windows);
  const legacy = legacyItems(id);
  if (!legacy.length) return ui;
  const held = ui.outbox?.held ?? `not in ZeroClaw's outbox yet (${migrateError ?? "migrating"}): nothing sends these until they moved, Edit takes one back`;
  return { ...ui, outbox: { items: [...(ui.outbox?.items ?? []), ...legacy], held } };
}

/** Messages older someclaw kept itself that didn't make it into ZeroClaw's outbox yet: shown (Edit), never lost. */
function legacyItems(id: string): OutboxItem[] {
  return [
    ...(state.resume[id]?.queued ?? []).map((text, i) => ({ id: `legacy:held:${i}`, text, source: "legacy" })),
    ...(state.outbox[id]?.items ?? []).map((text, i) => ({ id: `legacy:outbox:${i}`, text, source: "legacy" })),
    ...(state.scheduled[id] ?? []).map((s, i) => ({ id: `legacy:scheduled:${i}`, text: s.text, source: "legacy" })),
  ];
}

function dropLegacy(id: string, item: string): boolean {
  const [, kind, n] = item.split(":");
  const i = Number(n);
  const list = kind === "held" ? state.resume[id]?.queued : kind === "outbox" ? state.outbox[id]?.items : kind === "scheduled" ? state.scheduled[id] : undefined;
  if (!list || !Number.isInteger(i) || i < 0 || i >= list.length) return false;
  list.splice(i, 1);
  if (!list.length) {
    if (kind === "held") delete state.resume[id];
    else if (kind === "outbox") delete state.outbox[id];
    else delete state.scheduled[id];
  }
  save();
  return true;
}

function setOutbox(id: string, o: GwOutbox | null) {
  const prev = outboxes.get(id);
  for (const i of o?.items ?? []) {
    itemText.delete(i.id);
    itemText.set(i.id, i.content);
  }
  while (itemText.size > ITEM_TEXT_KEPT) itemText.delete(itemText.keys().next().value!);
  if (o && outboxBusy(o)) outboxes.set(id, o);
  else outboxes.delete(id);
  const n = o?.items.length ?? 0;
  if ((prev?.items.length ?? 0) !== n || !!prev?.paused !== !!o?.paused)
    console.debug(`broker: ${id}: outbox ${n} item(s)${o?.paused ? `, paused (${o.paused_error ?? "no error"})` : ""}`);
  broadcastList();
}

/** Fresh copy of one session's outbox (after a change made here, or a list summary that differs from the cache). */
async function syncOutbox(id: string) {
  try {
    setOutbox(id, await gwOutbox.get(id));
  } catch (e) {
    if (e instanceof OutboxError && e.status === 404 && !routeMissing(e)) return setOutbox(id, null); // session gone
    console.error(`broker: ${id}: outbox: ${msg(e)}`);
  }
}

/** List poll: legacy messages migrated (retried every minute while some are left), then GET /api/outbox and a fresh
 * copy of every session whose summary differs. A turn of an outbox item that started while no socket here got its
 * outbox_sent (gateway sessions): followed now (attach), prompt = the item that left. */
async function refreshOutboxes() {
  if (legacyPending() && Date.now() - migratedAt > MIGRATE_RETRY_MS) await migrate();
  let list;
  try {
    list = await gwOutbox.list();
  } catch (e) {
    if (!routeMissing(e)) return console.error(`broker: outbox list: ${msg(e)}`);
    if (!outboxMissing) console.warn(`broker: gateway has no outbox routes (${msg(e)}): ZeroClaw before zeroclaw-patches 0024, queueing and scheduling fail until it's updated`);
    outboxMissing = true;
    return;
  }
  if (outboxMissing) console.log("broker: gateway has outbox routes now (zeroclaw-patches 0024)");
  outboxMissing = false;
  const before = new Map(outboxes);
  const listedIds = new Set(list.map((s) => s.session_id));
  for (const id of outboxes.keys()) if (!listedIds.has(id)) setOutbox(id, null);
  const stale = list.filter((s) => {
    if (!s.count && !s.paused) return false;
    const o = outboxes.get(s.session_id);
    return !o || o.items.length !== s.count || o.paused !== s.paused || o.paused_error !== s.paused_error;
  });
  await Promise.all(stale.map((s) => syncOutbox(s.session_id)));
  for (const [id, o] of before) {
    if (!runningElsewhere.has(id) || channelOf(id)) continue;
    const left = new Set((outboxes.get(id)?.items ?? []).map((i) => i.id));
    const gone = o.items.find((i) => !left.has(i.id));
    if (!gone) continue;
    runningElsewhere.delete(id);
    followOutboxTurn(conv(id), itemText.get(gone.id) ?? gone.content, gone.id, "list poll");
  }
}

/** Persisted holds/outbox/scheduled of older someclaw -> ZeroClaw's outbox (server/outbox.ts migrateLegacy). */
async function migrate() {
  migratedAt = Date.now();
  const r = await migrateLegacy(state, gwOutbox, runAs);
  save();
  migrateError = r.missing ? "gateway has no outbox routes yet, ZeroClaw before zeroclaw-patches 0024" : r.error;
  if (r.migrated || r.kept) console.log(`broker: outbox migration: ${r.migrated} message(s) moved into ZeroClaw's outbox, ${r.kept} kept in state${r.kept ? " (retried every minute)" : ""}`);
  broadcastList();
}

function onOutbox(c: Conv, m: GatewayEvent) {
  if (!Array.isArray(m.items)) return console.warn(`broker: ${c.id}: outbox frame without items, dropped`);
  const { type: _, ...o } = m;
  setOutbox(c.id, o as unknown as GwOutbox);
}

/** ZeroClaw starts an outbox item's turn. Gateway session: headless, followed via attach. Channel: its channel turn
 * streams on this socket by itself. */
function onOutboxSent(c: Conv, m: GatewayEvent) {
  const item = String(m.item_id ?? "");
  const cached = outboxes.get(c.id);
  const text = itemText.get(item) ?? cached?.items.find((i) => i.id === item)?.content ?? null;
  itemText.delete(item);
  if (cached?.items.some((i) => i.id === item)) setOutbox(c.id, { ...cached, items: cached.items.filter((i) => i.id !== item) });
  if (c.channel) return console.log(`broker: ${c.id}: ZeroClaw sends outbox item ${item} as a channel turn`);
  followOutboxTurn(c, text, item, "outbox_sent");
}

function followOutboxTurn(c: Conv, text: string | null, item: string, via: string) {
  if (c.status === "running" || c.finishing) {
    c.outboxNext.push(text);
    return console.log(`broker: ${c.id}: outbox item ${item} started (${via}) while the last turn finishes here, following it after`);
  }
  startOutboxTurn(c, text, `item ${item}, ${via}`);
}

/** Turn ZeroClaw runs headless for an outbox item: followed like a reattached turn (recover() attaches). */
function startOutboxTurn(c: Conv, text: string | null, what: string) {
  console.log(`broker: ${c.id}: following ZeroClaw's outbox turn (${what})`);
  begin(c, text);
  c.expectUntil = Date.now() + QUEUED_START_MS;
  c.recovering = true;
  void recover(c);
}

/** New outbox item (sendAt: unix seconds, null = when the session is free). False: refused (fail got the error). */
async function outboxAdd(id: string, text: string, sendAt: number | null, why: string, fail: Fail): Promise<boolean> {
  const store = storeFor(id);
  try {
    const item = await store.enqueue(id, text, sendAt);
    itemText.set(item.id, text);
    noteFirst(id, text);
    console.log(`broker: ${id}: ${why}: item ${item.id} into ${store.name}${sendAt !== null ? `, send_at ${new Date(sendAt * 1000).toISOString()}` : ""}`);
    store.changed(id);
    return true;
  } catch (e) {
    console.error(`broker: ${id}: ${why}: outbox enqueue failed (${e instanceof OutboxError ? `${e.status} ${e.code}` : msg(e)})`);
    fail(msg(e));
    return false;
  }
}

/** Model choice changed: queued + scheduled items follow it (fresh copy first, the cache may lag). */
async function retargetOutbox(id: string) {
  try {
    const o = await gwOutbox.get(id);
    if (await retargetItems(id, o.items, modelOf(id), gwOutbox)) void syncOutbox(id);
  } catch (e) {
    console.warn(`broker: ${id}: outbox items not moved to the new model: ${msg(e)}`);
  }
}

/** Message while the conversation's provider is limited (engineHold): into the outbox instead of a turn that only
 * gets parked. Full usage window: sent at its reset (+ margin); 429: when free (ZeroClaw waits for that limit itself).
 * join (composer Enter = steer): appended to the last outbox item instead (one turn with it). */
async function holdMessage(id: string, text: string, hold: Hold, join: boolean, fail: Fail): Promise<string | undefined> {
  const store = storeFor(id);
  const last = join ? store.cached(id)?.items.at(-1) : undefined;
  if (last) {
    try {
      const item = await store.patch(id, last.id, { content: joinMessages(last.content, text) });
      itemText.set(item.id, item.content);
      console.log(`broker: ${id}: Enter-steer at a hold joined into outbox item ${last.id}, one turn`);
      store.changed(id);
      return "joined into the last queued message";
    } catch (e) {
      if (!(e instanceof OutboxError && e.code === "outbox_item_not_found")) {
        console.error(`broker: ${id}: join into outbox item ${last.id} failed (${e instanceof OutboxError ? `${e.status} ${e.code}` : msg(e)})`);
        return void fail(msg(e));
      }
      console.log(`broker: ${id}: outbox item ${last.id} already sent, Enter-steer at a hold queued as its own message`);
    }
  }
  const sendAt = hold.source === "usage" ? unixSecs(Date.parse(hold.at) + RESUME_MARGIN_MS) : null;
  const why = hold.source === "usage" ? `held, ${hold.window} usage full until ${hold.at}` : `held, ${hold.provider} rate limited until ${hold.at}`;
  return (await outboxAdd(id, text, sendAt, why, fail)) ? `queued until the rate limit resets (${store.name})` : undefined;
}

/** "Send at the next session / weekly reset" with usage left: an outbox item with send_at. Anthropic only. */
async function schedule(id: string, text: string, window: string, fail: Fail) {
  const provider = engineOf(id) === "claude" ? null : providerOf(id);
  const refuse = (why: string) => void fail(`schedule: ${why}`);
  if (!anthropic(provider)) return refuse(`runs on ${provider}: Anthropic usage resets don't apply to it`);
  const w = usage().windows.find((w) => w.key === window);
  if (!w) return refuse(`no usage window ${window} (usage: ${usage().error ?? "not loaded yet"})`);
  if (!w.resets_at) return refuse(`${w.label} window has no reset time (not started yet: nothing used in it)`);
  const at = Date.parse(w.resets_at) + RESUME_MARGIN_MS;
  if (at <= Date.now()) return refuse(`${w.label} reset ${w.resets_at} already passed, usage not refreshed yet: try again in a minute`);
  await outboxAdd(id, text, unixSecs(at), `scheduled for the ${window} reset`, fail);
}

const dispatchTimers = new Map<string, Timer>();

/** Free claude thread: its outbox's next due item starts as a turn (one item per turn), else a wake-up at the next
 * timed one. Paused or empty: nothing. True: a turn started. */
function claudeDispatch(c: Conv, why: string): boolean {
  clearTimeout(dispatchTimers.get(c.id));
  dispatchTimers.delete(c.id);
  if (c.status === "running" || c.finishing) return false;
  const next = due(localStore.cached(c.id));
  if (!next) return false;
  if ("at" in next) {
    // capped delays fire early: the next call re-arms for the rest
    dispatchTimers.set(c.id, setTimeout(() => claudeDispatch(c, "send time reached"), resetDelay(next.at)));
    console.debug(`broker: ${c.id}: next outbox item due ${new Date(next.at).toISOString()} (${why})`);
    return false;
  }
  localBox.remove(c.id, next.item.id);
  itemText.delete(next.item.id);
  console.log(`broker: ${c.id}: outbox item ${next.item.id} starts a claude turn (${why}, ${localBox.get(c.id).items.length} left)`);
  startClaude(c, next.item.content);
  flush(); // item gone + turn inflight on disk together: a restart now resumes the turn, never sends the item twice
  return true;
}

/** A claude turn ended (failure: why it failed or was stopped). Failed: what waits stays paused until Resume, like
 * ZeroClaw's outbox; else the next item starts. True: a turn started. */
function claudeAfterTurn(c: Conv, failure: string | null): boolean {
  if (failure === null) return claudeDispatch(c, "last turn ended");
  if (localBox.pause(c.id, failure)) console.log(`broker: ${c.id}: outbox paused, ${localBox.get(c.id).items.length} item(s) wait for Resume (${failure})`);
  return false;
}

// Usage for the sidebar, and what holds decide on. Polled while a browser is open or claude messages wait for a reset.
onUsage(() => broadcastUsage());
startUsagePoller(() => clients.size > 0 || localBox.ids().length > 0);
recoverInflight();
for (const id of localBox.ids()) {
  if (engineOf(id) !== "claude") console.warn(`broker: ${id}: someclaw outbox on a ${engineOf(id)} conversation, left alone`);
  else claudeDispatch(conv(id), "someclaw started");
}


// Failed titles retry after TITLE_RETRY_MS (e.g. titler agent missing until zeroclaw-config is merged), not every poll.
const TITLE_RETRY_MS = 10 * 60_000;
const titleFailedAt = new Map<string, number>();

// Untitled conversations that won't get a new turn soon (older ones, failed titles): one at a time, sockets are scarce.
function backfillTitles() {
  if (titling.size || !state.token) return;
  const next = sessions.find(
    (s) =>
      s.message_count >= (s.channel_id ? 2 : 1) &&
      !state.titled[s.session_id] &&
      (s.channel_id ? channelNeedsTitle(s) : !s.name) &&
      convs.get(s.session_id)?.status !== "running" &&
      !runningElsewhere.has(s.session_id) &&
      Date.now() - (titleFailedAt.get(s.session_id) ?? 0) > TITLE_RETRY_MS,
  );
  if (!next) return;
  history(next.session_id)
    // web chats need only the user message (first turn may have failed); channels wait for a reply
    .then((h) => (h.some((m) => m.role === (next.channel_id ? "assistant" : "user")) ? autoTitle(conv(next.session_id), h) : undefined))
    .catch((e) => {
      titleFailedAt.set(next.session_id, Date.now());
      console.error(`broker: title backfill ${next.session_id}:`, msg(e));
    });
}

// Channel sessions: one thread per contact, so the title follows the latest topic. Retitled once activity settled.
// Kept: renamed here (titled) or in the official dashboard after our last title. A name from before we tracked it is replaced.
const CHANNEL_SETTLE_MS = 2 * 60_000;
const TITLE_RUNS_KEPT = 20; // channel threads retitle forever: cap the per-conversation log
function channelNeedsTitle(s: GatewaySession) {
  const t = state.channelTitles[s.session_id];
  if (t && s.name && s.name !== t.name) return false;
  return t?.at !== s.last_activity && Date.now() - Date.parse(s.last_activity.replace(/(\.\d{3})\d+/, "$1")) > CHANNEL_SETTLE_MS;
}

async function autoTitle(c: Conv, h: HistoryMessage[]) {
  const s = session(c.id);
  const channel = !!s?.channel_id;
  const claude = engineOf(c.id) === "claude";
  if (claude && claudeStore.get(c.id)?.name) return;
  if (state.titled[c.id] || (s?.name && !channel) || (channel && !channelNeedsTitle(s!)) || titling.has(c.id) || !state.token) return;
  titling.add(c.id);
  try {
    const run = await generateTitle(state.token, c.id, h, channel);
    if (run === null) {
      console.debug(`broker: auto-title ${c.id}: skipped, no user message yet`);
      c.titleError = null;
      titleFailedAt.set(c.id, Date.now()); // backfill: don't refetch history every tick
      return;
    }
    const { name } = run;
    // claude threads aren't gateway sessions: the name lives in someclaw's store
    if (claude) claudeStore.update(c.id, { name });
    else await api(state.token, `/api/sessions/${encodeURIComponent(c.id)}`, { method: "PUT", body: JSON.stringify({ name }) });
    state.titleRuns[c.id] = [...(state.titleRuns[c.id] ?? []), run].slice(-TITLE_RUNS_KEPT);
    if (channel) state.channelTitles[c.id] = { at: s!.last_activity, name };
    else state.titled[c.id] = true;
    c.titleError = null;
    save();
  } catch (e) {
    c.titleError = msg(e);
    titleFailedAt.set(c.id, Date.now());
    console.error(`broker: auto-title ${c.id}:`, c.titleError);
  } finally {
    titling.delete(c.id);
    refresh();
  }
}

// ---------- browser messages ----------

/** Why nothing can be sent to `id` yet, or null. Waits for the first session list: before it, a channel session
 * (WhatsApp) can't be told apart and its socket would be handled as a gateway one. */
async function notListed() {
  if (!listed) await refresh();
  return listed ? null : `session list not loaded yet (${listError}): can't tell whether this is a channel session`;
}

/** The new-conversation slot got a message: it's a conversation now, every browser moves to a fresh slot. */
function rotateFresh() {
  const old = state.fresh;
  // the slot's engine (the default) sticks to the conversation it becomes
  if (state.defaultEngine === "claude") state.engines[old] = "claude";
  state.fresh = crypto.randomUUID();
  save();
  console.log(`broker: new-conversation slot ${old} started, next is ${state.fresh}`);
  for (const ws of clients) send(ws, { type: "fresh", id: state.fresh });
}

type Fail = (message: string) => void;

// No queue: a message while rocky works goes straight into the running turn (steer, the gateway folds it in).
/** Returns what happened (handoffs report it), undefined when refused (fail) or empty. join: steer semantics at a
 * rate-limit hold too (composer Enter): into the last outbox item; false (enqueue) keeps it a turn of its own. */
async function sendText(id: string, raw: string, fail: Fail, join = false): Promise<string | undefined> {
  const text = raw.trim();
  if (!text) return;
  if (id === state.fresh) rotateFresh();
  if (engineOf(id) === "claude") return claudeSend(conv(id), text, join, fail);
  const ro = await notListed();
  if (ro) return void fail(ro);
  const c = conv(id);
  const channel = channelOf(id);
  // Turn just ended (loading history): injecting now would land after `done`. Wait it out, then start a turn.
  for (let i = 0; c.finishing && i < 100; i++) await Bun.sleep(100);
  // ZeroClaw handles these itself, no LLM call: never held by a rate limit (nor taken as an ask_user answer)
  if (channel && channelCommand(channel, text)) {
    console.log(`broker: ${id}: ${text.trim().split(/\s+/)[0]} is a ${channel} command, sent past the rate-limit queue`);
    return channelSend(c, text, fail);
  }
  if (c.status !== "running") {
    await Promise.all([refreshLimits(), refreshModels()]); // cached, refetched only when stale
    // An outbox turn started during that await (followed here now): treated like any running turn (Enter steers it,
    // Ctrl+Enter goes after it), never a second turn on top of it.
    if ((c.status as Conv["status"]) === "running") {
      console.log(`broker: ${id}: a turn started while this message was on its way (outbox item sent?), ${join ? "steering it" : "queued after it"}`);
      if (!join) return enqueue(id, text, fail);
    }
  }
  if (c.status !== "running") {
    const hold = holdFor(providerOf(id), usage().windows, limits.providers);
    if (hold) return holdMessage(id, text, hold, join, fail);
    if (channel) return channelSend(c, text, fail);
    await startTurn(c, text);
    return "started a turn";
  }
  // No socket while recovering: ZeroClaw's steer route reaches the turn (also one waiting to resume).
  if (c.recovering && !channel) return steerRest(c, text, fail);
  // rocky is blocked on ask_user: a steer would only land after it times out
  const q = openQuestion(c);
  if (q) {
    try {
      await answer(c, q, text);
      return "answered rocky's question";
    } catch (e) {
      return void fail(`answer: ${msg(e)}`);
    }
  }
  if (channel) return channelSend(c, text, fail);
  // Parked on a 429: same as running, ZeroClaw delivers the steer when it resumes the turn (own turn: enqueue).
  const parked = c.parked;
  try {
    const up = await upstream(c);
    record(c, { type: "user", content: text, steer: true, time: new Date().toISOString() });
    c.steers.push(text);
    up.send(JSON.stringify({ type: "message", content: text }));
  } catch (e) {
    return void fail(`steer: ${msg(e)}`);
  }
  if (parked) console.log(`broker: ${id}: steer into turn ${parked.turn_id} parked on ${parked.provider}, delivered at its resume`);
  broadcastList();
  return parked ? `steered into the parked turn (delivered when it resumes, ${parked.resume_at})` : "steered into the running turn";
}

/** POST /api/sessions/{id}/steer: steered, or queued by ZeroClaw as the next turn. */
async function steerRest(c: Conv, text: string, fail: Fail): Promise<string | undefined> {
  if (!state.token) return void fail("steer: no gateway token");
  try {
    const { outcome } = await api<{ outcome: string }>(state.token, `/api/sessions/${encodeURIComponent(c.id)}/steer`, { method: "POST", body: JSON.stringify({ content: text }) });
    record(c, { type: "user", content: text, steer: true, time: new Date().toISOString() });
    c.steers.push(text);
    console.log(`broker: ${c.id}: steer via REST while recovering: ${outcome}`);
    if (outcome === "queued") {
      steerQueued(c);
      return "queued by ZeroClaw as the next turn";
    }
    broadcastList();
    return "steered into the running turn";
  } catch (e) {
    console.error(`broker: ${c.id}: steer via REST failed:`, msg(e));
    return void fail(`steer: ${msg(e)}`);
  }
}

// After the running turn, as its own turn (outbox): a steer would run in the same turn, whose tool context keeps growing.
async function enqueue(id: string, raw: string, fail: Fail): Promise<string | undefined> {
  const text = raw.trim();
  if (!text) return;
  if (id === state.fresh) rotateFresh();
  if (engineOf(id) === "claude") return claudeSend(conv(id), text, false, fail);
  const ro = await notListed();
  if (ro) return void fail(ro);
  const c = conv(id);
  // idle: sendText without join, so at a rate-limit hold it's its own held message (Ctrl+Enter, handoffs)
  if (c.status !== "running" && !c.finishing && !runningElsewhere.has(id)) return sendText(id, text, fail);
  return (await outboxAdd(id, text, null, "queued after the running turn", fail)) ? "queued after rocky's running turn (ZeroClaw's outbox)" : undefined;
}

/** POST /someclaw/send (dev-env bin/someclaw-thread send: Claude Code handoffs). Same paths as the composer's enqueue:
 * idle starts a turn, running goes to the outbox; channel sessions too (written into, zeroclaw-patches 0016). to null:
 * new conversation. */
export async function post(to: string | null, text: string): Promise<{ id: string; action: string } | { error: string; status: number }> {
  if (!text.trim()) return { error: "empty message", status: 400 };
  let error: string | null = null;
  const fail = (m: string) => void (error ??= m);
  // claude threads don't need the gateway's list
  const claude = to === null ? state.defaultEngine === "claude" : claudeStore.has(to) || state.engines[to] === "claude";
  if (!listed && !claude) await refresh();
  if (!listed && !claude) return { error: `session list not loaded (${listError})`, status: 503 };
  let id: string;
  let action: string | undefined;
  if (to === null) {
    id = crypto.randomUUID();
    if (state.defaultEngine === "claude") state.engines[id] = "claude"; // a new conversation, like the fresh slot
    action = await enqueue(id, text, fail);
  } else if (session(to) || convs.has(to) || claudeStore.has(to)) {
    id = to;
    action = await enqueue(id, text, fail);
  } else return { error: `no conversation ${to}`, status: 404 };
  if (error || !action) return { error: error ?? "not sent", status: 409 };
  console.log(`broker: handoff into ${id}: ${action}`);
  return { id, action };
}

// Held/outbox/scheduled messages survive: the thread stays surfaced (waiting badge) until sent + read.
function setArchived(id: string, archived: boolean, who: string) {
  console.log(`broker: ${archived ? "archive" : "unarchive"} ${id} (${who})`);
  if (archived) state.archived[id] = new Date().toISOString();
  else delete state.archived[id];
  save();
  broadcastList();
}

/** POST /someclaw/archive (dev-env bin/someclaw-thread archive/unarchive): the browser's `archive` message over HTTP.
 * Answers with the broker's state after the change. */
export async function archive(id: string, archived: boolean, who: string): Promise<{ id: string; archived: boolean } | { error: string; status: number }> {
  if (!listed && !claudeStore.has(id)) await refresh();
  if (!listed && !claudeStore.has(id)) return { error: `session list not loaded (${listError})`, status: 503 };
  if (!session(id) && !convs.has(id) && !claudeStore.has(id)) return { error: `no conversation ${id}`, status: 404 };
  setArchived(id, archived, who);
  return { id, archived: id in state.archived };
}

/** CLI session routes (server/cli.ts): claude threads in the gateway's shapes, merged into its answers. */
export const claudeCli = {
  sessions: () =>
    claudeStore.ids().map((id) => {
      const m = claudeStore.get(id)!;
      return { session_id: id, session_key: `claude_${id}`, agent_alias: AGENT, channel_id: null, name: m.name ?? null, created_at: m.created_at, last_activity: m.last_activity, message_count: m.message_count, engine: "claude" as const };
    }),
  running: () =>
    claudeStore.ids().flatMap((id) => {
      const c = convs.get(id);
      const m = claudeStore.get(id)!;
      if (c?.status !== "running") return [];
      const r = state.inflight[id];
      return [{ session_id: id, created_at: m.created_at, last_activity: m.last_activity, message_count: m.message_count, ...(r?.text && !r.autonomous && { prompt: r.text, prompt_at: r.time }), engine: "claude" as const }];
    }),
  messages: (id: string) => (claudeStore.has(id) ? { session_id: id, messages: claudeStore.history(id), session_persistence: true } : null),
};

/** GET /someclaw/archive: archived conversation ids -> archived at (someclaw-thread list hides them). */
export const archivedThreads = () => ({ archived: { ...state.archived } });

/** fail: refuse `m` (message with a nonce: rejected, the browser gives its text back; else a plain error). */
async function handle(ws: ServerWebSocket<Client>, m: ClientMsg, fail: (message: string) => void = (message) => send(ws, { type: "error", message })) {
  if ((m.type === "reset" || m.type === "model") && engineOf(m.id) === "claude")
    return fail(`${m.type}: not supported on the claude engine yet`);
  if (m.type === "schedule" && m.id === state.fresh && m.text.trim()) rotateFresh();
  switch (m.type) {
    case "ping":
      return; // acked in message()
    case "reload":
      // waits for the gateway's /health; the error text goes back as `rejected` (and to every browser in config.reload)
      try {
        await reload(`browser (${ws.data.ua.slice(0, 80)})`);
      } catch (e) {
        fail(msg(e));
      }
      return;
    case "draft": {
      const d = m.draft.text.trim() || m.draft.files.length ? { text: m.draft.text, files: m.draft.files } : null;
      if (d) state.drafts[m.id] = d;
      else if (state.drafts[m.id]) delete state.drafts[m.id];
      else return;
      save();
      for (const c of clients) if (c !== ws) send(c, { type: "draft", id: m.id, draft: d });
      return;
    }

    case "subscribe":
      ws.data.sub = m.id;
      if (!m.id) return;
      markSeen(m.id);
      watchChannels(); // open channel thread: its socket follows WhatsApp turns live
      broadcastList();
      return send(ws, await snapshot(m.id));

    // No queue: a message while rocky works goes straight into the running turn (steer, the gateway folds it in).
    case "send":
      return void (await sendText(m.id, m.text, fail, true));
    case "enqueue":
      return void (await enqueue(m.id, m.text, fail));

    case "answer": {
      const c = convs.get(m.id);
      if (!c || c.status !== "running") return fail("answer: no running turn");
      if (openQuestion(c) !== m.request_id) return fail(`answer: question ${m.request_id} is not open (answered or timed out)`);
      if (!m.answer.trim()) return;
      try {
        await answer(c, m.request_id, m.answer);
      } catch (e) {
        fail(`answer: ${msg(e)}`);
      }
      return;
    }

    case "flush": {
      // legacy messages: "send next" retries their migration right away
      if (legacyPending()) {
        migratedAt = 0;
        void refresh();
      }
      const store = storeFor(m.id);
      try {
        if (m.item?.startsWith("legacy:")) return fail("send now: not in ZeroClaw's outbox yet (migration retrying), Edit takes it back");
        if (m.item) {
          await store.patch(m.id, m.item, { send_at: null });
          console.log(`broker: ${m.id}: outbox item ${m.item} sends when free instead of at its time (${ws.data.ua}, ${engineOf(m.id) === "claude" ? "claude engine" : `provider ${providerOf(m.id) ?? "unknown"}`})`);
        } else if (store.cached(m.id)?.paused) {
          await store.resume(m.id);
          console.log(`broker: ${m.id}: ${store.name} resumed (${ws.data.ua})`);
        } else if (!legacyItems(m.id).length) return fail("send now: nothing waiting");
      } catch (e) {
        console.error(`broker: ${m.id}: send now failed (${e instanceof OutboxError ? `${e.status} ${e.code}` : msg(e)})`);
        return fail(`send now: ${msg(e)}`);
      }
      return store.changed(m.id);
    }

    case "schedule": {
      const text = m.text.trim();
      if (!text) return;
      if (engineOf(m.id) !== "claude") {
        const ro = await notListed();
        if (ro) return fail(ro);
        await refreshModels();
      }
      return schedule(m.id, text, m.window, fail);
    }

    case "unqueue": {
      if (m.item.startsWith("legacy:")) {
        if (!dropLegacy(m.id, m.item)) return fail(`unqueue: no message ${m.item}`);
        console.log(`broker: ${m.id}: not yet migrated message ${m.item} taken back (${ws.data.ua})`);
        return broadcastList();
      }
      const store = storeFor(m.id);
      try {
        await store.remove(m.id, m.item);
        console.log(`broker: ${m.id}: ${store.name} item ${m.item} taken back (${ws.data.ua})`);
      } catch (e) {
        console.error(`broker: ${m.id}: outbox delete ${m.item} failed (${e instanceof OutboxError ? `${e.status} ${e.code}` : msg(e)})`);
        fail(`unqueue: ${msg(e)}${e instanceof OutboxError && e.code === "outbox_item_not_found" ? " (already sent?)" : ""}`);
      }
      return store.changed(m.id);
    }

    case "search": {
      const t = performance.now();
      // claude threads: someclaw's own store, found even when the gateway's search fails
      const own = claudeStore.search(m.q, new Set(claudeStore.ids()));
      try {
        if (!sessions.length) await refresh(); // right after a restart the list isn't loaded yet
        if (!state.token) throw new Error("no gateway token");
        const ids = new Set(sessions.map((s) => s.session_id));
        const results = [...(await search(state.token, m.q, ids)), ...own];
        if (performance.now() - t > 200) console.warn(`broker: search ${JSON.stringify(m.q)} took ${Math.round(performance.now() - t)} ms`);
        return send(ws, { type: "search", seq: m.seq, q: m.q, results, error: null });
      } catch (e) {
        return send(ws, { type: "search", seq: m.seq, q: m.q, results: own, error: msg(e) });
      }
    }

    case "abort": {
      if (engineOf(m.id) === "claude") {
        const c = convs.get(m.id);
        if (!c?.cl || c.status !== "running" || c.finishing) return fail("abort: no running turn");
        console.log(`broker: ${m.id}: stop (${ws.data.ua.slice(0, 80)})`);
        return claudeAbort(c);
      }
      // ZeroClaw pauses the outbox after a stopped turn: its items stay (resume or take them back)
      const c = convs.get(m.id);
      const parked = c?.status === "running" ? c.parked : undefined;
      if (parked) {
        // parked on a 429: the abort route cancels ZeroClaw's wait; no frame may come on a socket that isn't attached
        try {
          await api(ws.data.token, `/api/sessions/${encodeURIComponent(m.id)}/abort`, { method: "POST" });
        } catch (e) {
          return fail(`abort: ${msg(e)}`);
        }
        console.log(`broker: ${m.id}: wait for ${parked.provider} cancelled, parked turn ${parked.turn_id} aborted (${ws.data.ua})`);
        if (c!.parked === parked && c!.status === "running" && !c!.finishing) {
          record(c!, { type: "aborted" });
          void finish(c!, "idle", null, true);
        }
        return;
      }
      if (c?.recovering) {
        // No socket to get the aborted frame on: end it here. The gateway abort is for a turn it still runs.
        record(c, { type: "aborted" });
        finish(c, "idle", null, true);
      }
      try {
        await api(ws.data.token, `/api/sessions/${encodeURIComponent(m.id)}/abort`, { method: "POST" });
      } catch (e) {
        if (!c?.recovering) fail(`abort: ${msg(e)}`);
      }
      return;
    }

    case "archive":
      return setArchived(m.id, m.archived, ws.data.ua);

    // Reset to here: history after history[keep - 1] is deleted, the model's context included.
    case "reset": {
      const ro = await notListed();
      if (ro) return fail(`reset: ${ro}`);
      const ch = channelOf(m.id);
      if (ch) return fail(`reset: ${ch} conversation: the channel keeps its own history cache, truncating it from here isn't supported`);
      await refresh();
      const c = conv(m.id);
      if (c.status === "running" || c.finishing || runningElsewhere.has(m.id)) return fail("reset: a turn is running, stop it first");
      // Fresh gateway socket for the next turn: it seeds from the truncated transcript.
      dropUpstream(c, "reset");
      try {
        const deleted = await truncateSession(ws.data.token, m.id, m.keep, m.seen);
        truncateTools(m.id, m.keep);
        truncateTurns(m.id, m.keep);
        console.log(`broker: reset ${m.id} to ${m.keep} messages, ${deleted} deleted (${ws.data.ua})`);
      } catch (e) {
        console.warn(`broker: reset ${m.id} to ${m.keep} of ${m.seen} failed: ${msg(e)}`);
        fail(`reset: ${msg(e)}`);
      }
      c.error = null;
      await refresh();
      return pushSnapshot(m.id);
    }

    case "model": {
      if (m.ref !== null && !/^[\w-]+\.[\w-]+$/.test(m.ref)) return fail(`model: bad provider ref ${JSON.stringify(m.ref)}`);
      const ro = await notListed();
      if (ro) return fail(`model: ${ro}`);
      const ch = channelOf(m.id);
      if (ch) return fail(`model: ${ch} conversation: runs on the channel's model (model_provider ignored there)`);
      if (m.ref) state.models[m.id] = m.ref;
      else delete state.models[m.id];
      save();
      console.log(`broker: model ${m.id} -> ${m.ref ?? "default"} (${ws.data.ua})`);
      // Idle: reopen now-ish (next turn). Running: the turn keeps its model, upstream() reopens before the next one.
      const c = convs.get(m.id);
      if (c?.up && c.status !== "running") dropUpstream(c, "model changed");
      if (outboxes.get(m.id)?.items.length) void retargetOutbox(m.id);
      return pushSnapshot(m.id);
    }

    case "engine":
      return setEngine(m.id, m.engine, ws.data.ua, fail);

    case "rename":
      if (engineOf(m.id) === "claude") {
        claudeStore.update(m.id, { name: m.name.trim() });
        state.titled[m.id] = true;
        save();
        console.log(`broker: ${m.id}: renamed (${ws.data.ua.slice(0, 80)})`);
        return broadcastList();
      }
      try {
        await api(ws.data.token, `/api/sessions/${encodeURIComponent(m.id)}`, { method: "PUT", body: JSON.stringify({ name: m.name.trim() }) });
        state.titled[m.id] = true;
        save();
        const s = session(m.id);
        if (s) s.name = m.name.trim();
        broadcastList();
        void refresh();
      } catch (e) {
        fail(`rename: ${msg(e)}`);
      }
      return;
  }
}

// ---------- Bun websocket glue ----------

/** Validates the browser's pairing token; the broker keeps the latest valid one to finish turns with no browser open.
 * Gateway unreachable (restarting, timeout): the token the broker already holds is trusted (it was valid last time),
 * any other one can't be checked right now. */
export async function authorize(token: string | null): Promise<"valid" | "invalid" | "unreachable"> {
  if (!token) return "invalid";
  const r = await checkToken(token);
  if (r === "unreachable" && token === state.token) {
    console.debug("broker: gateway unreachable, accepting the known token");
    return "valid";
  }
  if (r === "valid" && state.token !== token) {
    console.log("broker: new pairing token stored");
    state.token = token;
    save();
  }
  return r;
}

// ---------- server-wide pushes: build version, issues, gateway config ----------

let version = "none";
/** Build version (hash of dist/index.html, server.ts): sent in hello, pushed to every browser when it changes. */
export function setVersion(v: string) {
  if (v === version) return;
  version = v;
  console.log(`broker: new build ${v}, telling ${clients.size} browser(s)`);
  const m: ServerMsg = { type: "version", version: v };
  for (const ws of clients) send(ws, m);
}

onTodos((todos) => {
  const m: ServerMsg = { type: "todos", todos };
  for (const ws of clients) send(ws, m);
});
onConfig((config) => {
  const m: ServerMsg = { type: "config", config };
  for (const ws of clients) send(ws, m);
});
onModels((models) => {
  const m: ServerMsg = { type: "models", models };
  for (const ws of clients) send(ws, m);
});

/** Connected browsers changed: the issue poll and the gateway config poll run only while there is one. */
function watchersChanged() {
  setWatchers(clients.size);
  setConfigWatchers(clients.size);
}

/** ws upgrade data for a rejected token: open() tells the browser and closes with WS_UNAUTHORIZED. */
export const rejected = (ua: string): Client => ({ token: "", sub: null, ua, unauthorized: true });

const nonces = new Nonces();

export const websocket: WebSocketHandler<Client> = {
  open(ws: ServerWebSocket<Client>) {
    if (ws.data.unauthorized) {
      console.warn(`broker: browser (${ws.data.ua.slice(0, 80)}) connected with a rejected token: closing ${WS_UNAUTHORIZED}`);
      send(ws, { type: "unauthorized" });
      ws.close(WS_UNAUTHORIZED, "unauthorized");
      return;
    }
    clients.add(ws);
    console.debug(`broker: browser connected (${clients.size} now)`);
    send(ws, { type: "hello", version });
    send(ws, { type: "drafts", drafts: state.drafts, fresh: state.fresh, defaultEngine: state.defaultEngine });
    refresh();
    const u = usage();
    if (u.at || u.error) send(ws, { type: "usage", usage: u, limits });
    // first browser after a quiet spell: fresh numbers now, not at the next 5-min tick
    else pollUsage();
    const config = configStatus();
    if (config) send(ws, { type: "config", config });
    const models = modelConfig();
    if (models) send(ws, { type: "models", models });
    const todos = cachedTodos();
    if (todos) send(ws, { type: "todos", todos });
    else warmTodos(); // pushed once loaded
    watchersChanged();
  },
  message(ws: ServerWebSocket<Client>, raw: string | Buffer) {
    if (ws.data.unauthorized) return;
    let m: ClientMsg;
    try {
      m = JSON.parse(String(raw));
    } catch {
      send(ws, { type: "error", message: `bad message: ${String(raw).slice(0, 100)}` });
      return;
    }
    const nonce = "nonce" in m ? m.nonce : undefined;
    if (!nonce) return void handle(ws, m).catch((e) => send(ws, { type: "error", message: `${m.type}: ${msg(e)}` }));
    send(ws, { type: "ack", nonce });
    const answer = (o: Outcome) => send(ws, o.ok ? { type: "done", nonce } : { type: "rejected", nonce, message: o.message });
    if (m.type === "ping") return void answer({ ok: true });
    const known = nonces.seen(nonce);
    if (known) {
      console.warn(`broker: replayed nonce ${nonce} (${m.type})`);
      return void known.then(answer);
    }
    if ("replay" in m && m.replay) {
      console.warn(`broker: replayed nonce ${nonce} (${m.type}) unknown (restarted since?): answered done, not run again`);
      return void answer({ ok: true });
    }
    nonces.start(nonce);
    const t = performance.now();
    let rejected: string | null = null;
    handle(ws, m, (message) => void (rejected ??= message))
      .catch((e) => void (rejected ??= `${m.type}: ${msg(e)}`))
      .finally(() => {
        const o: Outcome = rejected ? { ok: false, message: rejected } : { ok: true };
        nonces.settle(nonce, o);
        console.debug(`broker: ${m.type} ${nonce} ${o.ok ? "done" : "rejected"} in ${Math.round(performance.now() - t)} ms`);
        answer(o);
      });
  },
  close(ws: ServerWebSocket<Client>) {
    if (!clients.delete(ws)) return;
    console.debug(`broker: browser disconnected (${clients.size} left)`);
    watchersChanged();
  },
};
