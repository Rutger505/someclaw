// someclaw's own state (the gateway has no archive/tool history). JSON files in SOMECLAW_STATE_DIR, written atomically.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IssueRef } from "../shared/todos";
import type { GwOutbox } from "./outbox";
import type { Draft, Engine, ForkRef, LegacyOutbox, LegacyScheduled, Resume, TitleRun, ToolLog, TurnModel } from "../shared/protocol";

export const DIR = process.env.SOMECLAW_STATE_DIR ?? `${process.env.HOME}/.local/state/someclaw`;
mkdirSync(`${DIR}/tools`, { recursive: true, mode: 0o700 });
mkdirSync(`${DIR}/turns`, { recursive: true, mode: 0o700 });

export function read<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`state: ${file} unreadable, ignoring:`, e);
    return fallback;
  }
}

export function write(file: string, data: string) {
  try {
    writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    console.error(`state: writing ${file} failed:`, e);
  }
}

export type State = {
  archived: Record<string, string>; // id -> archived at
  seen: Record<string, string>; // id -> last_activity the user has seen
  titled: Record<string, true>; // auto-title done, or renamed by hand: never auto-titled again
  /** Channel sessions are one long thread per contact: retitled on new activity. id -> last_activity + name at titling. */
  channelTitles: Record<string, { at: string; name: string }>;
  /** Titler runs per conversation, last TITLE_RUNS_KEPT. */
  titleRuns: Record<string, TitleRun[]>;
  previews: Record<string, string>; // first message of conversations started here
  /** Issue a conversation was started from (its first message's <issue> block); null: checked, none. */
  issues: Record<string, IssueRef | null>;
  // Legacy: someclaw's own holds / outbox / scheduled sends before ZeroClaw's outbox (zeroclaw-patches 0024). Only
  // read to migrate them there (server/outbox.ts migrateLegacy); left here only while the gateway can't take them.
  resume: Record<string, Resume>;
  outbox: Record<string, LegacyOutbox>;
  scheduled: Record<string, LegacyScheduled[]>;
  /** Session created_at at first sighting. Channel session ids are fixed per contact and come back after a delete:
   * a changed created_at means a new conversation, so its archive/title/preview state is dropped. */
  created: Record<string, string>;
  /** Per-conversation model: provider ref (e.g. anthropic.opus) passed to /ws/chat. Absent = rocky's configured default. */
  models: Record<string, string>;
  /** Latest valid gateway token a browser connected with: lets the broker run turns with no browser open.
   * Same trust level as the browser's localStorage; file is 0600. */
  token: string | null;
  /** Composer drafts per conversation, shared by all browsers. Empty ones are deleted. */
  drafts: Record<string, Draft>;
  /** Turns started here that are running: reattached after a someclaw restart. */
  inflight: Record<string, Inflight>;
  /** Id of the new-conversation slot: one shared draft across devices, replaced once it gets its first message. */
  fresh: string;
  /** Conversations on the claude engine (server/claude.ts); absent = zeroclaw. */
  engines: Record<string, Engine>;
  /** Engine new conversations (the fresh slot) start on: the last one picked. */
  defaultEngine: Engine;
  /** Claude-engine threads (not gateway sessions): list metadata. History in claude/<id>.json (server/claudestore.ts). */
  claude: Record<string, ClaudeMeta>;
  /** Outbox of claude-engine threads (server/localoutbox.ts), ZeroClaw's shape; the broker sends its items itself. */
  claudeOutbox: Record<string, GwOutbox>;
};

export type ClaudeMeta = {
  name?: string;
  created_at: string;
  last_activity: string;
  message_count: number;
  /** A Claude Code transcript exists (first query ran): later queries `resume` it instead of creating it. */
  started?: boolean;
  /** Restart resumes of the current turn (max 2); reset when a turn starts normally. */
  resumes?: number;
  /** Claude Code rate-limit reset time in Unix milliseconds; the inflight turn resumes after this time. */
  rateLimitResetAt?: number;
  /** Live background tasks of the claude process (descriptions); kept across a restart, which kills them, to resume. */
  background?: string[];
  /** Content keys of the repo rules in the main context (server/reporules.ts); cleared on compaction. */
  rules?: string[];
};

const FILE = `${DIR}/state.json`;
export const state: State = { archived: {}, seen: {}, titled: {}, channelTitles: {}, titleRuns: {}, previews: {}, issues: {}, created: {}, resume: {}, outbox: {}, scheduled: {}, models: {}, inflight: {}, drafts: {}, fresh: crypto.randomUUID(), token: null, engines: {}, defaultEngine: "claude", claude: {}, claudeOutbox: {}, ...read(FILE, {}) };
// Dropped features' keys in old state files.
for (const k of ["queues", "paused", "unpinned", "unprocessed", "cron"]) delete (state as Record<string, unknown>)[k];

let timer: Timer | undefined;
export function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 200);
}
/** Writes a pending save now (on SIGTERM: a restart within the 200 ms debounce would lose it). */
export function flush() {
  clearTimeout(timer);
  timer = undefined;
  write(FILE, JSON.stringify(state, null, 1));
}

// Tool logs per conversation, one file each (outputs can be large).
const toolFile = (id: string) => `${DIR}/tools/${encodeURIComponent(id)}.json`;
export const readTools = (id: string): ToolLog[] => read(toolFile(id), []);
/** Reset to here: drops the tool logs of the deleted turns (shown before history[at], so the kept ones are at < keep). */
export function truncateTools(id: string, keep: number) {
  const logs = readTools(id);
  const kept = logs.filter((l) => l.at < keep);
  if (kept.length !== logs.length) write(toolFile(id), JSON.stringify(kept));
}
export function appendTools(id: string, log: ToolLog) {
  if (!log.events.length) return;
  write(toolFile(id), JSON.stringify([...readTools(id), log]));
}

// Model of each finished turn, from its done frame (gateway history doesn't keep it). at: history index of the reply.
const turnFile = (id: string) => `${DIR}/turns/${encodeURIComponent(id)}.json`;
export const readTurns = (id: string): TurnModel[] => read(turnFile(id), []);
export function appendTurn(id: string, t: TurnModel) {
  write(turnFile(id), JSON.stringify([...readTurns(id).filter((x) => x.at !== t.at), t]));
}
export function truncateTurns(id: string, keep: number) {
  const turns = readTurns(id);
  const kept = turns.filter((t) => t.at < keep);
  if (kept.length !== turns.length) write(turnFile(id), JSON.stringify(kept));
}

/** Running turn started here. Its steps come from the gateway (`attach` replays them), so only what the gateway
 * doesn't have yet: the prompt as typed + send time (stored by the gateway only at turn end). Dropped on finish. */
export type Inflight = {
  /** What the user typed (fork context not included). */
  text: string;
  /** Claude Code started this turn itself (for example, a background task or late steer). */
  autonomous?: boolean;
  /** Restored after a restart killed background tasks of an idle claude thread (ClaudeMeta.background). */
  background?: boolean;
  fork?: ForkRef;
  /** ms epoch the gateway turn started. */
  startedAt: number;
  /** ISO time the user sent the message. */
  time: string;
  /** Claude engine: history length before this turn's prompt was appended (the running turn's messages are hidden
   * from snapshots until it ends, like the gateway storing them at turn end). */
  base?: number;
};

// Older versions kept running turns (with every step) in inflight/: moved into state.inflight once.
const OLD_INFLIGHT = `${DIR}/inflight`;
if (existsSync(OLD_INFLIGHT)) {
  for (const f of readdirSync(OLD_INFLIGHT).filter((f) => f.endsWith(".json"))) {
    const r = read<{ id?: string; text?: string; fork?: ForkRef; startedAt?: number; time?: string } | null>(`${OLD_INFLIGHT}/${f}`, null);
    if (!r?.id || typeof r.text !== "string" || !r.startedAt) continue;
    state.inflight[r.id] = { text: r.text, ...(r.fork && { fork: r.fork }), startedAt: r.startedAt, time: r.time ?? new Date(r.startedAt).toISOString() };
    console.log(`state: moved running turn ${r.id} from inflight/ into state.json`);
  }
  flush();
  rmSync(OLD_INFLIGHT, { recursive: true, force: true });
}
