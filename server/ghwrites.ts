// Issue writes in rocky's shell commands: `gh issue create|edit|close|…` and `gh api` writes on issues. The broker
// feeds every finished shell call here (server/todos.ts refreshes the sidebar list from it). Pure: command + output in,
// the writes found out; the repo/number come from the args (`-R`, issue URL) or from gh's output (URL, `owner/repo#n`).

export const ISSUE_ACTIONS = ["create", "edit", "close", "reopen", "delete", "transfer", "comment", "pin", "unpin", "lock", "unlock"] as const;
export type IssueAction = (typeof ISSUE_ACTIONS)[number] | "api";
/** One write; repo + number only when known (repo as typed: owner case not canonical). */
export type GhWrite = { action: IssueAction; repo?: string; number?: number };

/** Output scanned for issue refs, in chars: enough for gh's own output, bounded for huge tool results. */
const MAX_OUTPUT = 64_000;

/** Shell words per simple command: quotes and escapes honored, split at ; & | newlines ( ) and backticks, heredoc
 * bodies skipped (a file written with `cat <<EOF` isn't run). Good enough to find gh invocations. */
export function shellCommands(command: string): string[][] {
  const cmds: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) cmds.push(words);
    words = [];
  };
  /** Heredocs opened on the current line: delimiter + whether leading tabs are stripped (<<-). */
  const heredocs: { delim: string; tabs: boolean }[] = [];
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (command.startsWith("<<<", i)) {
      endWord();
      i += 2; // here-string: no body to skip
      continue;
    }
    if (command.startsWith("<<", i)) {
      const m = /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/.exec(command.slice(i));
      if (m) {
        heredocs.push({ delim: m[2] ?? m[3] ?? m[4]!, tabs: m[1] === "-" });
        endWord();
        i += m[0].length - 1;
        continue;
      }
    }
    if (ch === "\n" && heredocs.length) {
      endCmd();
      // skip each body up to its delimiter line, in order
      let pos = i + 1;
      for (const h of heredocs.splice(0)) {
        for (;;) {
          const nl = command.indexOf("\n", pos);
          const line = command.slice(pos, nl < 0 ? undefined : nl);
          pos = nl < 0 ? command.length : nl + 1;
          if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.delim || nl < 0) break;
        }
      }
      i = pos - 1;
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      word += command.slice(i + 1, end < 0 ? undefined : end);
      inWord = true;
      i = end < 0 ? command.length : end;
    } else if (ch === '"') {
      inWord = true;
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1]!)) i++;
        word += command[i];
      }
    } else if (ch === "\\") {
      if (command[i + 1] === "\n") i++;
      else if (i + 1 < command.length) (word += command[++i]), (inWord = true);
    } else if (";&|\n()`".includes(ch)) endCmd();
    else if (/\s/.test(ch)) endWord();
    else (word += ch), (inWord = true);
  }
  endCmd();
  return cmds;
}

/** Words that may come before `gh` in a simple command: env assignments and plain wrappers. */
const WRAPPERS = new Set(["env", "command", "exec", "time", "sudo", "nice", "nohup", "timeout"]);
function ghArgs(words: string[]): string[] | null {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === "gh" || w.endsWith("/gh")) return words.slice(i + 1);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w) || (i > 0 && (w.startsWith("-") || /^\d+[smhd]?$/.test(w)))) continue;
    return null;
  }
  return null;
}

const ISSUE_URL = /https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/issues\/(\d+)/g;
const SHORT_REF = /(?<![\w/.-])([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)#(\d+)\b/g;

/** Issue refs in text (URLs and `owner/repo#n`), first seen first, deduplicated. */
export function issueRefs(text: string): { repo: string; number: number }[] {
  const s = text.slice(0, MAX_OUTPUT);
  const seen = new Map<string, { repo: string; number: number }>();
  for (const re of [ISSUE_URL, SHORT_REF])
    for (const m of s.matchAll(re)) {
      const ref = { repo: m[1]!.replace(/\.git$/, ""), number: Number(m[2]) };
      const k = `${ref.repo.toLowerCase()}#${ref.number}`;
      if (!seen.has(k)) seen.set(k, ref);
    }
  return [...seen.values()];
}

/** gh issue flags that take no value (all others with a leading dash are assumed to take the next word). */
const BOOL_FLAGS = new Set(["-w", "--web", "--yes", "--remove-milestone", "--edit-last", "--delete-last", "--create-if-none", "--confirm", "-c", "--comments"]);
const repoFlag = (args: string[]) => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-R" || a === "--repo") return args[i + 1];
    if (a.startsWith("--repo=")) return a.slice(7);
    if (a.startsWith("-R") && a.length > 2) return a.slice(2);
  }
  return undefined;
};
/** First positional word (flags and their values skipped). */
function positional(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") return args[i + 1];
    if (!a.startsWith("-") || a === "-") return a;
    if (!a.includes("=") && !BOOL_FLAGS.has(a) && !(a.startsWith("-R") && a.length > 2)) i++;
  }
  return undefined;
}
/** `12`, `#12` or an issue URL → number (+ repo from the URL). */
function issueArg(a: string | undefined): { repo?: string; number: number } | null {
  if (!a) return null;
  const n = /^#?(\d+)$/.exec(a);
  if (n) return { number: Number(n[1]) };
  const u = issueRefs(a)[0];
  return u ?? null;
}

const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const BODY_FLAGS = /^(-f|-F|--field|--raw-field|--input)(=|$)|^-[fF]./;
/** `gh api` args → whether it writes to issues (REST path with "issues", or a graphql mutation on issues/comments). */
function apiWrite(args: string[]): boolean {
  let method: string | undefined;
  let body = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-X" || a === "--method") method = args[++i];
    else if (a.startsWith("--method=")) method = a.slice(9);
    else if (a.startsWith("-X") && a.length > 2) method = a.slice(2);
    else if (BODY_FLAGS.test(a)) body = true;
  }
  const write = method ? WRITE_METHODS.has(method.toUpperCase()) : body;
  if (!write) return false;
  const endpoint = positional(args) ?? "";
  if (endpoint === "graphql") return args.some((a) => /\bmutation\b/.test(a) && /Issue|addComment|updateIssueComment/.test(a));
  return /(^|\/)issues(\/|$|\?)/.test(endpoint);
}

/**
 * Issue writes in one shell command (any of its chained/piped commands). `output` is the tool result: created issues,
 * and repos of bare numbers (`gh issue close 5` prints `owner/repo#5`), come from there.
 */
export function ghIssueWrites(command: string, output = ""): GhWrite[] {
  const out: GhWrite[] = [];
  let printed: ReturnType<typeof issueRefs> | null = null;
  const fromOutput = () => (printed ??= issueRefs(output));
  for (const words of shellCommands(command)) {
    const args = ghArgs(words);
    if (!args) continue;
    if (args[0] === "issue" && (ISSUE_ACTIONS as readonly string[]).includes(args[1] ?? "")) {
      const action = args[1] as IssueAction;
      const rest = args.slice(2);
      if (action === "create") {
        const refs = fromOutput();
        if (refs.length) out.push(...refs.map((r) => ({ action, ...r })));
        else out.push({ action });
        continue;
      }
      const arg = issueArg(positional(rest));
      const repo = arg?.repo ?? repoFlag(rest);
      if (arg && repo) out.push({ action, repo, number: arg.number });
      else if (arg) {
        const hit = fromOutput().find((r) => r.number === arg.number);
        out.push(hit ? { action, ...hit } : { action, number: arg.number });
      } else out.push({ action });
    } else if (args[0] === "api" && apiWrite(args.slice(1))) {
      const endpoint = positional(args.slice(1)) ?? "";
      const m = /repos\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(endpoint);
      if (m && !m[1]!.includes("{")) out.push({ action: "api", repo: m[1]!, number: Number(m[2]) });
      else {
        // created via the API: its html_url is in the output
        const refs = fromOutput().slice(0, 5);
        out.push(...(refs.length ? refs.map((r) => ({ action: "api" as const, ...r })) : [{ action: "api" as const }]));
      }
    }
  }
  return out;
}
