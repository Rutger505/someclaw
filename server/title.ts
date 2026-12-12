// Auto-titles (like OpenClaw): one turn of a small, tool-less agent in a throwaway session, then PUT the name.
// The agent is defined in zeroclaw-config (agents.titler, cheap model); without it titling fails and the preview stays.
import { api, chatSocket } from "./gateway";
import { doneUsage } from "../shared/frames";
import { plainText, stripDatePrefix, type GatewayEvent, type HistoryMessage, type TitleRun } from "../shared/protocol";
import { issueSummary } from "../shared/todos";

export const TITLE_PREFIX = "someclaw-title-";
const TITLE_AGENT = process.env.SOMECLAW_TITLE_AGENT ?? "titler";

// Haiku drifted into Dutch titles, "Someclaw: X en Y" prefixes and "Dutch user: ..." descriptions; spelled out + examples.
const TITLE_RULES = [
  "Rules:",
  "- Always English, even when the chat is in Dutch or another language.",
  "- 2-6 words, Title Case, naming the task or topic itself (e.g. \"Fix Outbox Retry Bug\", \"English Titler Prompt\", \"Book December Bank Export\").",
  "- One topic: the main one. No lists joined with \"and\"/\"en\".",
  "- No prefixes or labels (no \"Someclaw:\", \"Chat:\", \"Title:\"), never describe the user or the language (no \"Dutch user ...\", \"User asks ...\").",
  "- No quotes, emojis or trailing punctuation.",
  "Reply with only the title.",
].join("\n");

function ask(token: string, sessionId: string, prompt: string): Promise<GatewayEvent> {
  return new Promise((resolve, reject) => {
    const sock = chatSocket(token, sessionId, { agent: TITLE_AGENT });
    const timer = setTimeout(() => { sock.close(); reject(new Error("title: timeout after 60 s")); }, 60_000);
    const end = (fn: () => void) => { clearTimeout(timer); sock.close(); fn(); };
    sock.onopen = () => sock.send(JSON.stringify({ type: "message", content: prompt }));
    sock.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.type === "done") end(() => resolve(m));
      if (m.type === "error") end(() => reject(new Error(`title: ${m.message ?? JSON.stringify(m)}`)));
    };
    sock.onclose = (e) => end(() => reject(new Error(`title: socket closed ${e.code} ${e.reason || `(is agent "${TITLE_AGENT}" configured?)`}`)));
  });
}

export function clean(raw: string) {
  const line = raw.trim().split("\n")[0] ?? "";
  return line.replace(/^(title:\s*)/i, "").replace(/^["'`*#\s]+|["'`*.\s]+$/g, "").slice(0, 60);
}

/** Web chats: titled by their first exchange. Channel sessions (`recent`): one endless thread, titled by its latest messages.
 * Returns the run (title + tokens), or null: nothing to title yet (no user message, e.g. a channel session just reset by /new). */
export async function generateTitle(token: string, id: string, history: HistoryMessage[], recent = false) {
  const chat = history
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({ ...m, content: plainText(m, false) ?? "" }))
    .filter((m) => m.content);
  const picked = recent
    ? chat.slice(-6)
    : [chat.find((m) => m.role === "user"), chat.find((m) => m.role === "assistant")].filter((m) => !!m);
  if (!picked.some((m) => m.role === "user")) return null;
  const max = recent ? 600 : 1500;
  const prompt = [
    recent
      ? "Write a title for what this chat is currently about (latest messages below)."
      : "Write a title for this chat.",
    TITLE_RULES,
    "",
    ...picked.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${(m.role === "user" ? issueSummary(stripDatePrefix(m.content)) : m.content).slice(0, max)}`),
  ].join("\n");
  const session = TITLE_PREFIX + id;
  const started = Date.now();
  try {
    const done = await ask(token, session, prompt);
    const name = clean(String(done.full_response ?? ""));
    if (!name) throw new Error("title: empty reply");
    const run: TitleRun = { at: new Date().toISOString(), name, ms: Date.now() - started, ...doneUsage(done) };
    console.debug(`title ${id}: ${run.model} ${run.input ?? "?"} in (${run.cached ?? "?"} cached) / ${run.output ?? "?"} out, ${run.ms} ms`);
    return run;
  } finally {
    api(token, `/api/sessions/${encodeURIComponent(session)}`, { method: "DELETE" }).catch(() => {});
  }
}
