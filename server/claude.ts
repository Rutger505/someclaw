// Claude engine (Claude Agent SDK): one live `query` per claude-engine conversation, fed from a push queue so the broker
// can start turns, steer the running one (no priority: folded in) or queue one after it (priority later) on the same
// Claude Code process. The broker translates its messages into gateway-shaped frames (server/claudeframes.ts).
// Created lazily on a conversation's first turn (sessionId = conversation id; later queries `resume` it), closed after
// IDLE_MS without a turn (one native claude process each, the VM has 6 GB; kept longer while background tasks run,
// server/claudebackground.ts) and on shutdown.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { query as sdkQuery, type CanUseTool, type HookCallback, type Options, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { splitAttachments } from "../shared/attachments";
import type { SdkMsg } from "./claudeframes";
import { idleDelay, liveBackground } from "./claudebackground";
import { rulesMessage, type RepoRules } from "./reporules";

export const CLAUDE_MODEL = process.env.SOMECLAW_CLAUDE_MODEL || "opus";
export const CLAUDE_CWD = process.env.SOMECLAW_CLAUDE_CWD || "/home/zeroclaw/Source";
export const CLAUDE_WORKSPACE = process.env.SOMECLAW_CLAUDE_WORKSPACE || "/home/zeroclaw/.zeroclaw/agents/rocky/workspace";
const PROMPT_NOTE = `${import.meta.dir}/claude-prompt.md`;
const WORKSPACE_FILES = ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md"];

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    console.warn(`claude: can't read ${path}: ${(e as Error).message}`);
    return null;
  }
};

/** System prompt append: the engine note + rocky's workspace files, each under `# <file>`. Read fresh per query. */
export function systemAppend(read: (path: string) => string | null = readText, workspace = CLAUDE_WORKSPACE, note = PROMPT_NOTE): string {
  const parts = [read(note)?.trim() ?? ""];
  for (const f of WORKSPACE_FILES) {
    const text = read(`${workspace}/${f}`)?.trim();
    if (text) parts.push(`# ${f}\n\n${text}`);
  }
  return parts.filter(Boolean).join("\n\n");
}

/** Plugin dir in someclaw's state dir exposing rocky's workspace skills as `rocky:<name>` (skills = symlink, verified
 * to load through it). Idempotent; returns the dir. */
export function ensurePlugin(stateDir: string, workspace = CLAUDE_WORKSPACE): string {
  const dir = `${stateDir}/claude-plugin`;
  mkdirSync(`${dir}/.claude-plugin`, { recursive: true, mode: 0o700 });
  const manifest = `${dir}/.claude-plugin/plugin.json`;
  const json = JSON.stringify({ name: "rocky", version: "0.0.0" });
  if (!existsSync(manifest) || readFileSync(manifest, "utf8") !== json) writeFileSync(manifest, json);
  const link = `${dir}/skills`;
  const target = `${workspace}/skills`;
  let current: string | null = null;
  try {
    current = lstatSync(link).isSymbolicLink() ? readlinkSync(link) : "(not a symlink)";
  } catch {}
  if (current !== target) {
    if (current !== null) unlinkSync(link);
    symlinkSync(target, link);
    console.log(`claude: plugin skills linked to ${target}`);
  }
  return dir;
}

/** Hooks feeding `rules` (server/reporules.ts): repo rules before a call's first touch of a repo, Claude Code's own
 * loads and compactions tracked so nothing is added twice or lost. Also fires for subagents (agent_id). */
export function repoRulesHooks(rules: RepoRules): Options["hooks"] {
  const ok = { continue: true } as const;
  const preToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return ok;
    const d = rules.check(input.agent_id ?? "", input.tool_name, input.tool_input, input.cwd);
    if (!d.rules.length) return ok;
    const text = rulesMessage(d);
    return {
      hookSpecificOutput: d.block
        ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: text }
        : { hookEventName: "PreToolUse", additionalContext: text },
    };
  };
  const event: HookCallback = async (input) => {
    const agent = input.agent_id ?? "";
    if (input.hook_event_name === "InstructionsLoaded") rules.loaded(agent, input.file_path);
    else if (input.hook_event_name === "PostCompact") rules.compacted(agent);
    else if (input.hook_event_name === "SubagentStop") rules.ended(input.agent_id);
    return ok;
  };
  return {
    PreToolUse: [{ hooks: [preToolUse] }],
    InstructionsLoaded: [{ hooks: [event] }],
    PostCompact: [{ hooks: [event] }],
    SubagentStop: [{ hooks: [event] }],
  };
}

/** Query options. resume: a transcript exists already (continue it), else a new session with the conversation id. */
export function buildOptions(o: { id: string; resume: boolean; append: string; plugin: string; canUseTool: CanUseTool; abort: AbortController; hooks?: Options["hooks"]; model?: string; cwd?: string }): Options {
  return {
    ...(o.resume ? { resume: o.id } : { sessionId: o.id }),
    model: o.model ?? CLAUDE_MODEL,
    cwd: o.cwd ?? CLAUDE_CWD,
    settingSources: ["project"],
    plugins: [{ type: "local", path: o.plugin }],
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    canUseTool: o.canUseTool,
    abortController: o.abort,
    ...(o.hooks && { hooks: o.hooks }),
    systemPrompt: { type: "preset", preset: "claude_code", append: o.append, excludeDynamicSections: true },
    stderr: (data) => console.debug(`claude: ${o.id}: stderr: ${data.trimEnd().slice(0, 500)}`),
  };
}

const MEDIA: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

type Block = { type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } };
export type Content = string | Block[];

/** User text -> message content: leading [IMAGE:<path>] markers become image blocks (base64) before the text;
 * [Document: …] markers stay text. An unreadable image stays a marker (the model can still Read the path). */
export function userContent(text: string, read: (path: string) => Buffer | null = readImage): Content {
  const { files, text: rest } = splitAttachments(text);
  if (!files.some((f) => f.image)) return text;
  const images: Block[] = [];
  const kept: string[] = [];
  for (const f of files) {
    const media = MEDIA[extname(f.path).toLowerCase()];
    const data = f.image && media ? read(f.path) : null;
    if (data) images.push({ type: "image", source: { type: "base64", media_type: media!, data: data.toString("base64") } });
    else kept.push(f.image ? `[IMAGE:${f.path}]` : `[Document: ${f.name}] ${f.path}`);
  }
  const body = [...kept, rest].filter(Boolean).join("\n");
  return [...images, ...(body ? [{ type: "text" as const, text: body }] : [])];
}
function readImage(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (e) {
    console.warn(`claude: image ${path} unreadable, sent as a marker: ${(e as Error).message}`);
    return null;
  }
}

export type Handlers = {
  /** Every SDK message of the query, in order. */
  onMessage(m: SdkMsg): void;
  /** The query ended: closed by us (null) or failed. Pushes after this start a new query. */
  onEnd(error: string | null): void;
  /** The live background tasks changed (descriptions; empty: none left). */
  onBackground(tasks: string[]): void;
  canUseTool: CanUseTool;
  /** Options for a new query (resume or not, fresh system prompt). */
  options(abort: AbortController, canUseTool: CanUseTool): Options;
};

const sessions = new Set<ClaudeSession>();
let shuttingDown = false;
/** closeAll ran: background tasks die with the processes but stay recorded, so the restart resumes those threads. */
export const isShuttingDown = () => shuttingDown;

export class ClaudeSession {
  private q: Query | null = null;
  private inbox: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closing = false;
  private abort: AbortController | null = null;
  private idleTimer: Timer | undefined;
  private idleWanted = false;
  private startedAt = 0;
  private tasks: string[] = [];

  constructor(
    readonly id: string,
    private h: Handlers,
    private query: typeof sdkQuery = sdkQuery,
  ) {}

  get alive() {
    return this.q !== null;
  }

  /** Sends a user message (starting the query if needed); returns its uuid (stamped back on the turn consuming it). */
  push(content: Content, priority?: "later"): string {
    clearTimeout(this.idleTimer);
    this.idleWanted = false;
    const uuid = crypto.randomUUID();
    this.inbox.push({ type: "user", message: { role: "user", content: content as SDKUserMessage["message"]["content"] }, parent_tool_use_id: null, uuid: uuid as `${string}-${string}-${string}-${string}-${string}`, ...(priority && { priority }) });
    if (!this.q) this.start();
    this.wake?.();
    return uuid;
  }

  private start() {
    this.closing = false;
    this.abort = new AbortController();
    this.startedAt = Date.now();
    const opts = this.h.options(this.abort, this.h.canUseTool);
    console.log(`claude: ${this.id}: starting query (${opts.resume ? "resume" : "new session"}, model ${opts.model}, cwd ${opts.cwd})`);
    sessions.add(this);
    const q = (this.q = this.query({ prompt: this.input(), options: opts }));
    void this.read(q);
  }

  private async *input(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.inbox.length) yield this.inbox.shift()!;
      if (this.closing) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }

  private async read(q: Query) {
    let error: string | null = null;
    try {
      for await (const m of q) {
        const live = liveBackground(m as { type?: unknown });
        if (live) this.backgroundChanged(live);
        this.h.onMessage(m as unknown as SdkMsg);
      }
    } catch (e) {
      error = (e as Error).message || String(e);
    }
    if (this.q !== q) return;
    this.q = null;
    this.abort = null;
    this.wake = null;
    sessions.delete(this);
    clearTimeout(this.idleTimer);
    this.idleWanted = false;
    this.tasks = [];
    const lived = Math.round((Date.now() - this.startedAt) / 1000);
    if (error && !this.closing) console.error(`claude: ${this.id}: query failed after ${lived}s: ${error}`);
    else console.log(`claude: ${this.id}: query closed after ${lived}s`);
    this.h.onEnd(this.closing ? null : (error ?? "claude process ended unexpectedly"));
  }

  /** Clean stop of the running turn (result error_during_execution); the query stays usable. */
  async interrupt() {
    if (!this.q) return;
    console.log(`claude: ${this.id}: interrupting the running turn`);
    await this.q.interrupt();
  }

  /** Claude started a turn by itself (background task done, late steer): no idle close mid-turn. */
  busy() {
    clearTimeout(this.idleTimer);
    this.idleWanted = false;
  }

  get background(): readonly string[] {
    return this.tasks;
  }

  private backgroundChanged(live: string[]) {
    const was = this.tasks.length;
    this.tasks = live;
    console.log(`claude: ${this.id}: ${live.length} background task(s) live${live.length ? `: ${live.join(", ")}` : ""}`);
    this.h.onBackground(live);
    if (this.idleWanted && (was > 0) !== (live.length > 0)) this.idle();
  }

  /** No turn running: closes the query after IDLE_MS, or the background cap while background tasks live (they die with
   * the process, and Claude starts a turn when one finishes). A push cancels it. */
  idle() {
    clearTimeout(this.idleTimer);
    if (!this.q) return;
    this.idleWanted = true;
    const ms = idleDelay(this.tasks.length);
    const why = this.tasks.length ? `idle ${Math.round(ms / 1000)}s, ${this.tasks.length} background task(s) still live, killed` : `idle ${Math.round(ms / 1000)}s`;
    this.idleTimer = setTimeout(() => this.close(why), ms);
  }

  /** Ends the query: input closed, then (hard, or still alive after 5 s) the process killed. */
  close(reason: string, hard = false) {
    clearTimeout(this.idleTimer);
    if (!this.q) return;
    console.log(`claude: ${this.id}: closing query (${reason})`);
    this.closing = true;
    this.inbox = [];
    this.wake?.();
    const abort = this.abort;
    const q = this.q;
    if (hard) abort?.abort();
    else setTimeout(() => this.q === q && abort?.abort(), 5_000);
  }
}

/** Shutdown: kill every claude process now (their transcripts stay; running turns resume after the restart). */
export function closeAll(reason: string) {
  shuttingDown = true;
  for (const s of sessions) s.close(reason, true);
}
