import type { Attachment } from "./attachments";
import type { ConfigStatus, ModelConfig } from "./config";
import type { IssueRef, Todos } from "./todos";

// Browser <-> someclaw server protocol over /someclaw/ws. The server (broker) owns the gateway sockets, so turns
// and status survive tab switches, reloads and closed browsers. It is the browser's only persistent connection: the
// server pushes everything over it (conversations, usage, version, issues, gateway config), the browser never talks
// to the gateway itself (only POST /api/pair, before it has a token).
//
// Auth: /someclaw/ws?token=<pairing token>. A token the gateway rejects is still upgraded, then gets `unauthorized`
// and close code WS_UNAUTHORIZED (also sent to every open socket when the gateway starts rejecting the broker's token):
// back to pairing. Any other close (incl. 1006 when the gateway can't be asked right now: HTTP 503 on upgrade) =
// reconnect.

/** Close code: pairing token rejected, pair again. Never reconnect with the same token. */
export const WS_UNAUTHORIZED = 4001;

/** Raw gateway /ws/chat event (chunk, message, done, aborted, tool_call, tool_result, error, session_start,
 * ask_user (the broker stamps `asked_at`/`deadline`/`timeout` on it, server/questions.ts), ...), plus `user` for a
 * message the broker sent (`steer`; `next_turn`: ZeroClaw runs it as its own turn), `ask_user_answered` for an answer
 * it passed on and `notice` for its own remarks (restarts, reattach). Channel turns:
 * `user` also for any message steered into them (gateway `steer`/`steer_queued` frames, zeroclaw-patches 0019), with
 * `message_id` (one event per message) and `origin` web|channel; `carried`: queued in the previous turn, shown until
 * its own turn starts. */
export type GatewayEvent = { type: string; [k: string]: unknown };

/** Agent engine a conversation runs on: ZeroClaw's gateway, or Claude Code (Claude Agent SDK) inside someclaw
 * (server/claude.ts). Fixed once the conversation has messages; channel conversations are always zeroclaw. */
export type Engine = "zeroclaw" | "claude";

/** A turn ZeroClaw parked on a 429 stays "running" (with `parked`): ZeroClaw resumes it itself. */
export type ConvStatus = "idle" | "running" | "error";

/** Legacy (persisted by older someclaw, only read to migrate into ZeroClaw's outbox): messages held for a rate limit. */
export type Resume = {
  at: string;
  /** What `at` is based on: usage window that is full (e.g. seven_day), or why the fixed interval is used. */
  reason: string;
  attempt: number;
  /** Attempts before the broker gives up (absent in waits saved by older versions). */
  max?: number;
  /** Messages typed while rate-limited: sent at `at`, one turn each (outbox). Enter-steer joins into the last one. */
  queued?: string[];
  /** Usage window that is full (absent: short limit / reset unknown, or a wait saved by an older version). */
  window?: string;
  /** Always set now (older versions also resumed failed turns themselves; those entries are dropped on load). */
  queuedOnly?: true;
  /** Provider the conversation runs on and what holds it: usage = Anthropic plan window, 429 = ZeroClaw's per-provider
   * limit (absent in waits saved by older versions: usage). */
  provider?: string | null;
  source?: "usage" | "429";
};

/** Turn ZeroClaw parked on a provider 429 (`rate_limit_wait`, zeroclaw-patches 0020): it resumes it itself at resume_at,
 * gives up (RATE_LIMITED error) after max_parks. */
export type Parked = {
  turn_id: string;
  /** Provider ref "<family>.<alias>" that hit the limit. */
  provider: string;
  window?: string;
  reset_at?: string;
  resume_at: string;
  retry_after_secs?: number;
  park: number;
  max_parks: number;
};

/** A provider ZeroClaw saw a 429 from (GET /api/rate-limits), limited until resume_at. */
export type ProviderLimit = { provider: string; resume_at: string; window?: string };
export type Limits = { providers: ProviderLimit[]; error: string | null };

/** Item of ZeroClaw's session outbox (zeroclaw-patches 0024): ZeroClaw sends it as its own turn when the session is
 * free and its provider isn't rate limited (one turn per message, never joined). source steer: a steer that came after
 * the turn's last step. */
export type OutboxItem = { id: string; text: string; source: string };

/** Outbox items sent at a time (`send_at`): scheduled for a usage window's reset (label: that window, when `at`
 * matches its reset + margin), also messages typed at a full window. */
export type Scheduled = OutboxItem & { at: string; label: string | null };

/** Outbox items without a time, in ZeroClaw's dispatch order. held: ZeroClaw paused the outbox (a turn of it failed
 * or was stopped): nothing goes out until resumed (flush). */
export type Outbox = { items: OutboxItem[]; held: string | null };

/** Legacy shapes persisted by older someclaw (state.outbox / state.scheduled), only read to migrate them. */
export type LegacyOutbox = { items: string[]; held: string | null; wait?: string | null };
export type LegacyScheduled = { text: string; at: string; window: string; label: string };

/** Anthropic plan usage (Claude Code's /usage endpoint, same account as ZeroClaw). */
export type UsageWindow = { key: string; label: string; percent: number; resets_at: string | null };
export type Usage = {
  windows: UsageWindow[];
  /** Extra usage credits (pay-as-you-go past the plan limits); used in the currency's minor unit / 10^decimals. */
  extra: {
    enabled: boolean;
    used: number;
    currency: string;
    /** Monthly cap in the same unit; null = none set. */
    limit: number | null;
    /** Turns past a full plan window run on extra usage right now; else `blocked` says why not. */
    available: boolean;
    blocked: string | null;
  } | null;
  /** Last successful poll; error: last poll's failure (windows then from the poll before). */
  at: string | null;
  error: string | null;
};

/** A message (or the title) matching a search. at: history index; snippet: text around the first hit. */
export type SearchHit = { at: number; role: "user" | "assistant"; snippet: string };
export type SearchResult = { id: string; hits: SearchHit[]; total: number };

export type Conversation = {
  id: string;
  name: string | null;
  /** Non-null for channel sessions (e.g. whatsapp.default): written into over the channel's queue (zeroclaw-patches
   * 0016), replies stay here; runs on the channel's model, no reset. */
  channel: string | null;
  created_at: string;
  last_activity: string;
  message_count: number;
  status: ConvStatus;
  /** Last error of this conversation, until the next turn starts. */
  error: string | null;
  /** First user message, shown until the auto-title lands. */
  preview: string | null;
  /** Started from a GitHub issue (first message's <issue> block): listed under that issue in the sidebar. */
  issue: IssueRef | null;
  archived: boolean;
  unread: boolean;
  /** Last auto-title failure (e.g. no titler agent); retried after the next turn. */
  titleError: string | null;
  /** Auto-title runs (titler agent) that named this conversation, oldest first; channel threads get one per retitle. */
  titleRuns: TitleRun[];
  /** Running turn parked by ZeroClaw on a 429 (status stays "running"). Absent in cached lists of older versions. */
  parked?: Parked | null;
  /** ZeroClaw's outbox of this session, split: items without a time, items with one (oldest first). */
  outbox: Outbox | null;
  scheduled: Scheduled[];
  /** rocky's ask_user question of the running turn still waiting for an answer (server/questions.ts): sidebar badge,
   * tab marker, browser notification. Absent in cached lists of older versions. */
  question?: PendingQuestion | null;
  /** Engine it runs on. Absent in cached lists of older versions (= zeroclaw). */
  engine?: Engine;
};

/** Open ask_user question (gateway `ask_user` frame, zeroclaw-patches 0003). deadline = first seen + timeout_secs;
 * timeout: "gateway" when the frame carried timeout_secs, "default" when it didn't (ask_user's 300 s assumed). */
export type PendingQuestion = {
  request_id: string;
  /** Clipped question text, for the notification. */
  question: string;
  asked_at: string;
  deadline: string;
  timeout_secs: number;
  timeout: "gateway" | "default";
};

/** Legacy: a conversation an older someclaw forked off a channel session (first message carried that thread as
 * context). Only parsed, so old forks still render. */
export type ForkRef = { id: string; channel: string; messages: number };

export type HistoryMessage = {
  role: "user" | "assistant" | "tool" | string;
  content: string;
  created_at: string;
  /** User message that continued a channel session (content is then only what the user typed). */
  fork?: ForkRef;
  /** Assistant message an older broker posted with a cron job's run result (content is then only the run's output). */
  cron?: CronRun;
  /** User message ZeroClaw appended for a cron run (`[cron:<id> <name>] <prompt>`, zeroclaw-patches 0015; content is
   * then only the prompt). The run's output follows as a normal assistant message. */
  cronJob?: CronJob;
  /** Pinned skills an older broker sent along with this user message (content is then only what the user typed). */
  skills?: LoadedSkill[];
};

/** A skill's SKILL.md as sent along; hash: of its content, so a changed skill is sent again. */
export type LoadedSkill = { name: string; hash: string };

/** A run of a cron job an older broker posted into this conversation (legacy <cron-run> block). */
export type CronRun = { job: string; name: string | null; run: number; status: string; at: string };

/** Cron job whose run ZeroClaw appended to this conversation. */
export type CronJob = { job: string; name: string | null };

/** Tool events of a finished turn + the text between them (chunk), shown before history[at] (its assistant reply). Gateway /ws/chat history has no tools. */
export type ToolLog = { at: number; events: GatewayEvent[] };

/** One titler turn: when, the title it produced, its model + tokens (from the done frame). */
export type TitleRun = Omit<TurnModel, "at"> & { at: string; name: string };
/** Model that answered history[at], from the turn's done frame. provider: serving provider ref (e.g. anthropic.opus).
 * Tokens summed over the turn's model calls (input includes cached + written); written: prompt-cache writes (zeroclaw-patches
 * 0018); last: input tokens of its last model call (the prefix a next turn re-sends); ms: send to done. Absent in turns saved before. */
export type TurnModel = { at: number; provider: string; model: string; input?: number; cached?: number; written?: number; last?: number; first?: number; output?: number; ms?: number; subInput?: number; subOutput?: number };

/** TurnModel.provider of claude-engine turns. */
export const CLAUDE_PROVIDER = "claude-code";

/** A configured provider profile (providers.models.<family>.<alias>). ref = "<family>.<alias>". */
export type ModelOption = { ref: string; family: string; alias: string; model: string };

/** Mutating messages carry a nonce: the broker acks it on receipt (liveness), then answers done or rejected once
 * handled. A nonce it saw before (server/nonces.ts) gets the original outcome again instead of running twice, so the
 * browser resends unanswered ones after a reconnect. replay: acked before the socket dropped; a broker that doesn't
 * know the nonce anymore (restarted) answers done without running it. */
export type Delivered = { nonce?: string; replay?: true };

/** Composer content, kept on the server so every device shows it (attachments only once uploaded). */
export type Draft = { text: string; files: Attachment[] };

export type ClientMsg =
  | { type: "subscribe"; id: string | null }
  /** Idle: starts a turn. Running: steers, i.e. goes into the running turn right away (the gateway folds it in);
   * answers rocky's open ask_user question instead when there is one. Rate-limit hold: joined into the last outbox
   * item (one turn), its own outbox item when there is none. */
  | ({ type: "send"; id: string; text: string } & Delivered)
  /** Running: goes out after this turn, as its own turn (ZeroClaw's outbox). Idle: same as send, but at a rate-limit
   * hold always its own outbox item (never joined). */
  | ({ type: "enqueue"; id: string; text: string } & Delivered)
  /** Answer the running turn's ask_user question (gateway ask_user frame, zeroclaw-patches 0003). */
  | ({ type: "answer"; id: string; request_id: string; answer: string } & Delivered)
  /** item: send that scheduled outbox item when the session is free instead of at its time. No item: resume the
   * outbox ZeroClaw paused after a failed/stopped turn. */
  | ({ type: "flush"; id: string; item?: string } & Delivered)
  /** Send `text` at the next reset of usage window `window` (five_hour, seven_day), even with usage left. */
  | ({ type: "schedule"; id: string; text: string; window: string } & Delivered)
  /** Drop outbox item `item` (the UI puts it back in the composer). */
  | ({ type: "unqueue"; id: string; item: string } & Delivered)
  /** Full-text search in user messages and rocky's replies (not tool calls). seq: echoed back, newest wins. */
  | { type: "search"; q: string; seq: number }
  /** Running (also parked on a 429): stops the turn; ZeroClaw pauses the outbox. */
  | ({ type: "abort"; id: string } & Delivered)
  | ({ type: "archive"; id: string; archived: boolean } & Delivered)
  | ({ type: "rename"; id: string; name: string } & Delivered)
  /** Model for this conversation's next turns; null = rocky's default. */
  | ({ type: "model"; id: string; ref: string | null } & Delivered)
  /** Engine for a conversation without messages (the new-conversation slot): also the default for new ones. Refused
   * (error) once it has messages or a turn runs, and for channel conversations. */
  | ({ type: "engine"; id: string; engine: Engine } & Delivered)
  /** Composer content of conversation `id` changed (empty = gone). Acked: the browser keeps it dirty until then. */
  | ({ type: "draft"; id: string; draft: Draft } & Delivered)
  /** Reset to here: keep history[0..keep), delete everything after. `seen`: history length the browser showed. */
  | ({ type: "reset"; id: string; keep: number; seen: number } & Delivered)
  /** Reload the gateway (POST /admin/reload); the server waits for its /health (60 s) itself. done = healthy again,
   * rejected = the real error. Progress also goes to every browser as `config.reload`. */
  | ({ type: "reload" } & Delivered)
  /** Liveness: only the ack matters. A socket that died silently (sleep, network switch, proxy) still reads OPEN. */
  | ({ type: "ping" } & Delivered);

export type ServerMsg =
  /** First message on every (re)connect, after the token checked out. version: build version (hash of
   * dist/index.html); differs from the page's = reload when idle. Then follow drafts, conversations, usage and, when
   * the server has them, config, models and todos. */
  | { type: "hello"; version: string }
  /** New build (deploy, build --watch). */
  | { type: "version"; version: string }
  /** Sidebar issues (server/todos.ts): on connect when cached, then on every change. */
  | { type: "todos"; todos: Todos }
  /** Gateway reload banner: pending reload + drift (polled by the server while a browser is connected) and the state
   * of a reload started here. On connect, then only on change. */
  | { type: "config"; config: ConfigStatus }
  /** Model picker: provider profiles + rocky's default. On connect, then only on change. */
  | { type: "models"; models: ModelConfig }
  | { type: "conversations"; list: Conversation[]; listError: string | null }
  /** Sent on subscribe and after each turn: persisted history, tool logs and the events of the running turn so far. */
  | { type: "snapshot"; id: string; history: HistoryMessage[]; tools: ToolLog[]; turns: TurnModel[]; turn: GatewayEvent[]; historyError: string | null;
      /** Chosen model provider ref; null = rocky's default (agents.rocky.model_provider). */
      model: string | null;
      /** Engine this conversation runs on (the new-conversation slot: the default for new ones). */
      engine: Engine }
  | { type: "event"; id: string; event: GatewayEvent }
  /** Anthropic plan usage + ZeroClaw's per-provider 429 limits. */
  | { type: "usage"; usage: Usage; limits: Limits }
  /** On connect: all drafts + `fresh`, the id of the new-conversation slot (same on every device, a URL without #id). */
  | { type: "drafts"; drafts: Record<string, Draft>; fresh: string;
      /** Engine new conversations start on (absent from older servers: zeroclaw). */
      defaultEngine?: Engine }
  /** Another browser changed a draft (null = cleared). */
  | { type: "draft"; id: string; draft: Draft | null }
  /** The new-conversation slot got its first message: this is the next one. */
  | { type: "fresh"; id: string }
  | { type: "search"; seq: number; q: string; results: SearchResult[]; error: string | null }
  | { type: "error"; message: string }
  /** Received the client message with this nonce; done or rejected follows once handled. */
  | { type: "ack"; nonce: string }
  /** Handled the client message with this nonce. */
  | { type: "done"; nonce: string }
  /** Refused the client message with this nonce (not sent, nothing recorded): the browser gives its text back. */
  | { type: "rejected"; nonce: string; message: string }
  | { type: "unauthorized" };

/** The runtime prefixes user messages with the date (gateway: [CURRENT DATE & TIME: ...], channels: [2026-...]); noise in a chat UI. */
export const stripDatePrefix = (s: string) => s.replace(/^\[(CURRENT DATE & TIME: [^\]]*|\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [^\]]*)\]\s*/, "");

/** Older brokers sent this to resume a rate-limited turn (ZeroClaw resumes them itself now): only parsed, so old
 * histories render it as a resume marker. */
export const RESUME_TEXT = "[someclaw] Rate limit reset: continue where you left off.";

export function parseResume(content: string): { resume: boolean; text: string } {
  if (content === RESUME_TEXT) return { resume: true, text: "" };
  if (content.startsWith(`${RESUME_TEXT}\n\n`)) return { resume: true, text: content.slice(RESUME_TEXT.length + 2) };
  return { resume: false, text: content };
}

// Legacy fork context block (older someclaw forked channel threads): only parsed, so old forks render without it.
const FORK_RE = /^<continued-from id="([^"]*)" channel="([^"]*)" messages="(\d+)">[\s\S]*?<\/continued-from>\n\n/;

export function parseFork(content: string): { text: string; fork?: ForkRef } {
  const m = FORK_RE.exec(content);
  if (!m) return { text: content };
  return { text: content.slice(m[0].length), fork: { id: m[1]!, channel: m[2]!, messages: Number(m[3]) } };
}

/** Channel sessions store tool-using turns natively, as JSON in content:
 * assistant {content, reasoning_content?, tool_calls: [{id, name, arguments}]}, tool {content, tool_call_id}. */
export type NativeCall = { id: string; name: string; args: unknown };

const json = (s: string): Record<string, unknown> | null => {
  if (!s.startsWith("{")) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** Assistant content: plain text, or a native tool-call turn (reasoning dropped, it's an opaque signature). */
export function assistantParts(content: string): { text: string; calls: NativeCall[] } {
  const v = json(content);
  if (!v || !("tool_calls" in v || "reasoning_content" in v)) return { text: content, calls: [] };
  const calls = (Array.isArray(v.tool_calls) ? v.tool_calls : []).map((c: Record<string, unknown>) => {
    const raw = c.arguments;
    let args: unknown = raw ?? {};
    if (typeof raw === "string") args = json(raw) ?? raw;
    return { id: String(c.id ?? ""), name: String(c.name ?? "?"), args };
  });
  return { text: typeof v.content === "string" ? v.content : "", calls };
}

/** Tool message content: native result, or null when it isn't one. */
export function toolResult(content: string): { id: string; output: string } | null {
  const v = json(content);
  if (!v || !("tool_call_id" in v)) return null;
  return { id: String(v.tool_call_id), output: typeof v.content === "string" ? v.content : JSON.stringify(v.content) };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} [...]` : s);

/** One history message as transcript text (titles); null = nothing worth showing. */
export function plainText(m: HistoryMessage, tools = true): string | null {
  if (m.role === "assistant") {
    const { text, calls } = assistantParts(m.content);
    const parts = [text.trim(), ...(tools ? calls.map((c) => `[tool ${c.name}: ${clip(typeof c.args === "string" ? c.args : JSON.stringify(c.args), 300)}]`) : [])];
    return parts.filter(Boolean).join("\n") || null;
  }
  if (m.role === "tool") {
    if (!tools) return null;
    const r = toolResult(m.content);
    return `[result: ${clip((r?.output ?? m.content).trim(), 500)}]`;
  }
  return m.content;
}

// ---------- legacy blocks ----------
// Older someclaw resent a turn cut off by a ZeroClaw restart (<cut-off-turn>) and carried steers a turn never took in to
// the next message (<unprocessed-steers>). ZeroClaw resumes killed turns and delivers steers itself now
// (zeroclaw-patches 0013). Only stripped, so old history renders without the blocks.

const CUT_RE = /^<cut-off-turn steps="\d+" restarted="[^"]*">[\s\S]*?<\/cut-off-turn>\n\n/;
const STEERS_RE = /^<unprocessed-steers count="\d+">[\s\S]*?<\/unprocessed-steers>\n\n/;

export const stripCutOff = (content: string) => content.replace(CUT_RE, "");
export const stripSteers = (content: string) => content.replace(STEERS_RE, "");

// ---------- cron results ----------
// ZeroClaw appends each scheduled run to the conversation the job was made in (zeroclaw-patches 0015): user
// `[cron:<id> <name>] <prompt>`, then the output as assistant. Older someclaw posted runs itself as an assistant
// message in a <cron-run> block: only parsed, so old history still renders as a cron card.

const CRON_RE = /^<cron-run job="([^"]*)" name="([^"]*)" run="(\d+)" status="([^"]*)" at="([^"]*)">\n(?:\[someclaw\][^\n]*\n\n)?([\s\S]*)\n<\/cron-run>$/;
const CRON_JOB_RE = /^\[cron:(\S+?)(?: (.*?))?\] ?([\s\S]*)$/;

export function parseCronJob(content: string): { text: string; cronJob?: CronJob } {
  const m = CRON_JOB_RE.exec(content);
  if (!m) return { text: content };
  return { text: m[3]!, cronJob: { job: m[1]!, name: m[2]?.trim() || null } };
}

export function parseCron(content: string): { text: string; cron?: CronRun } {
  const m = CRON_RE.exec(content);
  if (!m) return { text: content };
  return { text: m[6]!, cron: { job: m[1]!, name: m[2] || null, run: Number(m[3]), status: m[4]!, at: m[5]! } };
}

// ---------- pinned skills (legacy) ----------
// Older someclaw prepended <loaded-skill> blocks to user messages; ZeroClaw pins read_skill results itself now
// (zeroclaw-patches 0010). Only parsed, so old history renders without the blocks.

const SKILL_RE = /^<loaded-skill name="([^"]*)" hash="([^"]*)">[\s\S]*?<\/loaded-skill>\n\n/;

export function parseSkills(content: string): { text: string; skills?: LoadedSkill[] } {
  const skills: LoadedSkill[] = [];
  let text = content;
  for (let m = SKILL_RE.exec(text); m; m = SKILL_RE.exec(text)) {
    skills.push({ name: m[1]!, hash: m[2]! });
    text = text.slice(m[0].length);
  }
  return skills.length ? { text, skills } : { text };
}

// ---------- handoffs ----------
// Work handed over with bin/someclaw-thread send (dev-env): from Claude Code on one of Rutger's paired machines, or from
// rocky himself starting another thread (from="rocky", thread = the source conversation). The model reads the block
// (rocky's AGENTS.md says how to treat it); the UI shows its text with a "from Claude Code @ host" chip.

export type Handoff = { from: string; host: string; thread?: string };

const HANDOFF_RE = /^<handoff from="([^"]*)" host="([^"]*)"(?: thread="([^"]*)")?>\n?([\s\S]*?)\n?<\/handoff>\s*$/;

export function parseHandoff(content: string): { text: string; handoff?: Handoff } {
  const m = HANDOFF_RE.exec(content);
  if (!m) return { text: content };
  return { text: m[4]!, handoff: { from: m[1]!, host: m[2]!, ...(m[3] && { thread: m[3] }) } };
}
