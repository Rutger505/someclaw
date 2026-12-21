import { parseIssueMessage, type IssueMark } from "../../shared/todos";
import { assistantParts, parseHandoff, parseResume, toolResult, type CronJob, type CronRun, type ForkRef, type GatewayEvent, type Handoff, type LoadedSkill, type TurnModel } from "../../shared/protocol";
import { errorText } from "../../shared/frames";
import type { Snapshot } from "./broker";

/** Steps of a subagent call (spawn_subagent; Claude Code: Agent/Task), from subagent_event frames keyed by parent_call_id. ended: subagent_end seen; truncated: broker hit its limit. */
export type Subagent = { steps: Tool[]; ended: boolean; success?: boolean; error?: string | null; truncated?: number };
export type Tool = { id: string; name: string; args: unknown; output?: string; sub?: Subagent };
export type PlanEntry = { content: string; activeForm?: string; status: string };
export type Item =
  /** at: index in the persisted history (reset to here); absent for the running turn. */
  /** nextTurn: steer ZeroClaw took as the next turn (past the running one's last step), or the prompt of that turn.
   * unprocessed: steer an older broker found the turn never took in (old tool logs only). */
  | { kind: "user"; text: string; steer?: boolean; nextTurn?: boolean; unprocessed?: boolean; fork?: ForkRef; skills?: LoadedSkill[]; handoff?: Handoff; cronJob?: CronJob; issue?: IssueMark; at?: number; sent?: string;
      /** Sent from this browser, not in the broker's state yet (optimistic overlay, lib/optimistic.ts). */
      pending?: boolean }
  /** step: text before a tool call, not the turn's reply. turn: model, tokens, duration, when known (turns finished in someclaw since this was added). */
  | { kind: "agent"; text: string; live?: boolean; step?: boolean; at?: number; turn?: TurnModel; sent?: string }
  | { kind: "tools"; tools: Tool[]; live?: boolean }
  /** Run result of a cron job, posted by an older broker (<cron-run> block). */
  | { kind: "cron"; text: string; cron: CronRun; at: number }
  /** TodoWrite plan (gateway "plan" event); a newer one in the same turn replaces it. */
  | { kind: "plan"; entries: PlanEntry[]; live?: boolean }
  /** ask_user question of the running turn. outcome: tool result when it closed without an answer (timeout, error).
   * deadline: when ZeroClaw gives up waiting (stamped by the broker; timeout "default": frame had no timeout_secs). */
  | { kind: "ask"; requestId: string; question: string; choices: string[]; answer?: string; outcome?: string; open: boolean; deadline?: string; timeout?: string }
  | { kind: "meta"; text: string; error?: boolean };

/** User message text without its hidden blocks: <issue> (shown as the issue above the message), <handoff>. */
function userParts(content: string) {
  const { text, issue } = parseIssueMessage(content);
  return { ...parseHandoff(text), ...(issue && { issue }) };
}

const RESUME_META = "↻ auto-resumed after rate limit reset";

/** Consecutive tool calls collapse into one "tools" item (shown as its latest call, expandable). */
function addEvent(items: Item[], e: GatewayEvent, live: boolean) {
  let last = items.at(-1);
  switch (e.type) {
    case "user":
      {
        const r = parseResume(String(e.content ?? ""));
        if (r.resume) items.push({ kind: "meta", text: RESUME_META });
        if (r.text) items.push({ kind: "user", ...userParts(r.text), steer: !!e.steer, ...(e.next_turn ? { nextTurn: true } : {}), ...(e.unprocessed ? { unprocessed: true } : {}), ...(e.pending ? { pending: true } : {}), fork: e.fork as ForkRef | undefined, skills: e.skills as LoadedSkill[] | undefined, sent: typeof e.time === "string" ? e.time : undefined });
      }
      break;
    case "chunk":
      if (last?.kind === "agent" && last.at === undefined) last.text += String(e.content ?? "");
      else {
        if (last?.kind === "tools") last.live = false;
        items.push({ kind: "agent", text: String(e.content ?? ""), live });
      }
      break;
    case "message":
    case "done": {
      const full = String(e.full_response ?? e.content ?? "").trim();
      // Streamed chunks already show it; only fill in when nothing streamed after the last tool call.
      const sent = typeof e.time === "string" ? e.time : undefined;
      if (full && !items.slice(items.findLastIndex((x) => x.kind === "tools") + 1).some((x) => x.kind === "agent")) items.push({ kind: "agent", text: full, sent });
      for (const x of items) {
        if (x.kind === "agent" || x.kind === "tools" || x.kind === "plan") x.live = false;
        // streamed replies have no stored time until history reloads: the turn's end stands in
        if (x.kind === "agent" && !x.step && !x.sent && sent) x.sent = sent;
      }
      break;
    }
    case "tool_call": {
      const tool = { id: String(e.id ?? ""), name: String(e.name ?? "?"), args: e.args ?? {} };
      if (last?.kind === "agent" && last.at === undefined) {
        if (last.text.trim()) Object.assign(last, { live: false, step: true });
        else {
          items.pop();
          last = items.at(-1);
        }
      }
      if (last?.kind === "tools") {
        last.tools.push(tool);
        last.live = live;
      } else items.push({ kind: "tools", tools: [tool], live });
      break;
    }
    case "ask_user":
      items.push({
        kind: "ask",
        requestId: String(e.request_id ?? ""),
        question: String(e.question ?? ""),
        choices: Array.isArray(e.choices) ? e.choices.map(String) : [],
        open: live,
        ...(typeof e.deadline === "string" && { deadline: e.deadline, timeout: String(e.timeout ?? "") }),
      });
      if (last?.kind === "agent") last.live = false;
      break;
    case "ask_user_answered": {
      const q = items.findLast((x) => x.kind === "ask" && x.requestId === e.request_id);
      if (q?.kind === "ask") Object.assign(q, { answer: String(e.answer ?? ""), open: false });
      break;
    }
    case "tool_result": {
      if (e.name === "ask_user") {
        const q = items.findLast((x) => x.kind === "ask");
        if (q?.kind === "ask" && q.open) Object.assign(q, { open: false, outcome: String(e.output ?? "") });
      }
      // Claude Code: one ask per question of the call (request_id "<tool_use_id>#<i>"); still open = not answered
      if (e.name === "AskUserQuestion" && e.id)
        for (const q of items) if (q.kind === "ask" && q.open && q.requestId.startsWith(`${e.id}#`)) Object.assign(q, { open: false, outcome: String(e.output ?? "") });
      const t = items
        .flatMap((x) => (x.kind === "tools" ? x.tools : []))
        .findLast((t) => (e.id ? t.id === e.id : t.name === e.name && t.output === undefined));
      if (t) t.output = String(e.output ?? "");
      else items.push({ kind: "tools", tools: [{ id: String(e.id ?? ""), name: String(e.name ?? "?"), args: {}, output: String(e.output ?? "") }] });
      break;
    }
    case "plan": {
      const entries = (Array.isArray(e.entries) ? e.entries : []).map((x: Record<string, unknown>) => ({
        content: String(x.content ?? ""),
        activeForm: typeof x.activeForm === "string" ? x.activeForm : undefined,
        status: String(x.status ?? "pending"),
      }));
      // one plan per turn, shown at its latest update
      for (let i = items.length - 1; i >= 0 && items[i].kind !== "user"; i--) if (items[i].kind === "plan") items.splice(i, 1);
      items.push({ kind: "plan", entries, live });
      if (last?.kind === "agent") last.live = false;
      break;
    }
    case "subagent_event":
      addSubagentEvent(items, e);
      break;
    case "error":
      items.push({ kind: "meta", text: `error: ${errorText(e)}`, error: true });
      break;
    case "aborted":
      items.push({ kind: "meta", text: "aborted", error: true });
      break;
    case "notice": // broker: restart mid-turn, reattach/resume
      items.push({ kind: "meta", text: `↻ ${String(e.message ?? "")}` });
      break;
    default:
      items.push({ kind: "meta", text: JSON.stringify(e) });
  }
}

/** Nests a subagent step under its parent call (parent_call_id: spawn_subagent, Agent, Task); no such call (anywhere in items): ignored. */
function addSubagentEvent(items: Item[], e: GatewayEvent) {
  const ev = e.event as GatewayEvent | undefined;
  if (!ev || typeof ev !== "object") return;
  let parent: Tool | undefined;
  for (let i = items.length - 1; i >= 0 && !parent; i--) {
    const x = items[i]!;
    if (x.kind === "tools") parent = x.tools.findLast((t) => t.id && t.id === e.parent_call_id);
  }
  if (!parent) return;
  const sub = (parent.sub ??= { steps: [], ended: false });
  switch (ev.type) {
    case "tool_call":
      sub.steps.push({ id: String(ev.id ?? ""), name: String(ev.name ?? "?"), args: ev.args ?? {} });
      break;
    case "tool_result": {
      const t = sub.steps.findLast((t) => (ev.id ? t.id === ev.id : t.name === ev.name && t.output === undefined));
      if (t) t.output = String(ev.output ?? "");
      else sub.steps.push({ id: String(ev.id ?? ""), name: String(ev.name ?? "?"), args: {}, output: String(ev.output ?? "") });
      break;
    }
    case "subagent_end":
      Object.assign(sub, { ended: true, success: ev.success !== false, error: ev.error == null ? null : String(ev.error) });
      break;
    case "truncated":
      sub.truncated = Number(ev.limit) || sub.steps.length;
      break;
  }
}

export function buildItems(s: Snapshot): Item[] {
  const items: Item[] = [];
  const toolsAt = (i: number) => {
    for (const log of s.tools) if (log.at === i) for (const e of log.events) addEvent(items, e, false);
  };
  s.history.forEach((m, i) => {
    toolsAt(i);
    if (m.role === "user") {
      const r = parseResume(m.content);
      if (r.resume) items.push({ kind: "meta", text: RESUME_META });
      if (r.text) items.push({ kind: "user", ...userParts(r.text), fork: m.fork, skills: m.skills, ...(m.cronJob && { cronJob: m.cronJob }), at: i, sent: m.created_at });
    }
    else if (m.role === "assistant" && m.cron) items.push({ kind: "cron", text: m.content, cron: m.cron, at: i });
    else if (m.role === "assistant") {
      // Channel sessions: tool-using turns are stored as native JSON (text + tool_calls), results as role "tool".
      const { text, calls } = assistantParts(m.content);
      if (text.trim() || !calls.length) items.push({ kind: "agent", text, at: i, sent: m.created_at, turn: s.turns.find((t) => t.at === i) });
      for (const c of calls) addEvent(items, { type: "tool_call", id: c.id, name: c.name, args: c.args }, false);
    } else if (m.role === "tool" && toolResult(m.content)) {
      const r = toolResult(m.content)!;
      addEvent(items, { type: "tool_result", id: r.id, output: r.output }, false);
    } else items.push({ kind: "meta", text: `${m.role}: ${m.content}` });
  });
  for (const log of s.tools) if (log.at >= s.history.length) for (const e of log.events) addEvent(items, e, false);
  const turn: Item[] = []; // own array: "done" only fills in text when this turn streamed none
  for (const e of s.turn) addEvent(turn, e, true);
  return [...items, ...turn];
}
