// Repo rules for the Claude engine: conversations start in ~/Source, above the repos, so Claude Code only loads a
// repo's CLAUDE.md when Read opens a file in it. Work done through Bash never gets the rules. A PreToolUse hook asks
// `RepoRules.check` which repos a tool call touches and adds each one's CLAUDE.md/AGENTS.md once per context.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export const TRUSTED_OWNERS = (process.env.SOMECLAW_TRUSTED_OWNERS || "Rutger505,Rutger505-Org,salvemundi,Habico-Fontys")
  .split(",")
  .map((o) => o.trim().toLowerCase())
  .filter(Boolean);
const RULE_FILES = ["CLAUDE.md", "AGENTS.md"];
/** Tools that can't change anything: their first touch of a repo goes ahead with the rules added as context. */
const READ_ONLY = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
const MAX_PATHS = 30;
const MAX_RULES_CHARS = 40_000;

/** Candidate paths a tool call touches (absolute, unresolved symlinks). Bash is best effort. */
export function toolPaths(tool: string, input: unknown, cwd: string, home: string): string[] {
  const i = (input ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof i[k] === "string" && i[k] ? [i[k] as string] : []);
  const abs = (p: string) => resolve(cwd, expandHome(p, home));
  switch (tool) {
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
      return str("file_path").map(abs);
    case "NotebookEdit":
    case "NotebookRead":
      return str("notebook_path").map(abs);
    case "Glob":
    case "Grep":
    case "LS":
      return (str("path").length ? str("path") : [cwd]).map(abs);
    case "Bash":
      return typeof i.command === "string" ? bashPaths(i.command, cwd, home) : [];
    default:
      return [];
  }
}

/** Paths in a shell command: the cwd, `cd X`, `git -C X`, absolute and `~` paths (also after `=`). */
export function bashPaths(command: string, cwd: string, home: string): string[] {
  const tokens = command.split(/[\s;|&()`'"<>]+/).filter(Boolean);
  const out = new Set<string>([cwd]);
  const add = (p: string) => out.add(resolve(cwd, expandHome(cleanPath(p), home)));
  tokens.forEach((t, n) => {
    const next = tokens[n + 1];
    if ((t === "cd" || t === "pushd") && next && !next.startsWith("-")) add(next);
    else if (t === "-C" && tokens[n - 1] === "git" && next) add(next);
    const value = t.includes("=") ? t.slice(t.indexOf("=") + 1) : t;
    if (/^(\/|~\/|~$|\$HOME\/|\$\{HOME\}\/)/.test(value)) add(value);
  });
  return [...out].slice(0, MAX_PATHS);
}

const expandHome = (p: string, home: string) => p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
/** `file.ts:12`, globs and trailing punctuation off, so the walk up starts at a real directory. */
const cleanPath = (p: string) => p.replace(/[*?[{].*$/, "").replace(/:\d+(:\d+)?$/, "").replace(/[,:]+$/, "") || "/";

export type Repo = { root: string; owner: string | null };

/** Git root above `path` (nearest existing ancestor walked up) and its origin's GitHub owner. Worktrees read the
 * main checkout's config. */
export function findRepo(path: string): Repo | null {
  let dir = isAbsolute(path) ? path : resolve(path);
  while (!isDir(dir)) {
    if (dir === "/") return null;
    dir = dirname(dir);
  }
  for (;;) {
    const git = `${dir}/.git`;
    if (existsSync(git)) return { root: dir, owner: originOwner(readGitConfig(git)) };
    if (dir === "/") return null;
    dir = dirname(dir);
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readGitConfig(git: string): string {
  try {
    if (isDir(git)) return readFileSync(`${git}/config`, "utf8");
    const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"))?.[1]?.trim();
    if (!gitdir) return "";
    const dir = resolve(dirname(git), gitdir);
    const common = existsSync(`${dir}/commondir`) ? resolve(dir, readFileSync(`${dir}/commondir`, "utf8").trim()) : dir;
    return readFileSync(`${common}/config`, "utf8");
  } catch {
    return "";
  }
}

/** GitHub owner of `[remote "origin"]` in a git config (ssh or https url), else null. */
export function originOwner(config: string): string | null {
  const section = /\[remote "origin"\]([^[]*)/.exec(config)?.[1] ?? "";
  const url = /^\s*url\s*=\s*(\S+)/m.exec(section)?.[1] ?? "";
  return /github\.com[:/]([^/]+)\//.exec(url)?.[1] ?? null;
}

export type Rules = { repo: string; file: string; text: string; key: string };

/** The repo root's CLAUDE.md, else AGENTS.md (a symlink between them is one file). key = content hash. */
export function readRules(root: string): Rules | null {
  for (const name of RULE_FILES) {
    const file = `${root}/${name}`;
    let text: string;
    try {
      text = readFileSync(file, "utf8").trim();
    } catch {
      continue;
    }
    if (!text) continue;
    return { repo: root, file: realpathSafe(file), text, key: hash(text) };
  }
  return null;
}

const hash = (text: string) => createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export type Decision = { rules: Rules[]; block: boolean };

/** Which rules a context has: one set for the main thread (persisted through `onSave`) and one per subagent. A key is
 * the rules' content hash, so worktrees with the same file share it and a changed file is added again. */
export class RepoRules {
  private contexts = new Map<string, Set<string>>();

  constructor(
    private conv: string,
    saved: string[] = [],
    private onSave: (keys: string[]) => void = () => {},
    private trusted: string[] = TRUSTED_OWNERS,
    private home = process.env.HOME || "/home/zeroclaw",
  ) {
    this.contexts.set("", new Set(saved));
  }

  private seen(agent: string): Set<string> {
    let s = this.contexts.get(agent);
    if (!s) this.contexts.set(agent, (s = new Set()));
    return s;
  }

  private mark(agent: string, key: string) {
    this.seen(agent).add(key);
    if (!agent) this.onSave([...this.seen("")]);
  }

  /** Repos the call touches whose rules this context lacks, marked as added. block: the call may write, so it is
   * held back once with the rules as the reason (context after the call would come too late). */
  check(agent: string, tool: string, input: unknown, cwd: string): Decision {
    const roots = new Set<string>();
    const rules: Rules[] = [];
    for (const path of toolPaths(tool, input, cwd, this.home)) {
      const repo = findRepo(path);
      if (!repo || roots.has(repo.root)) continue;
      roots.add(repo.root);
      if (!repo.owner || !this.trusted.includes(repo.owner.toLowerCase())) {
        console.debug(`reporules: ${this.conv}: ${repo.root} skipped, owner ${repo.owner ?? "none"} not trusted`);
        continue;
      }
      const r = readRules(repo.root);
      if (!r || this.seen(agent).has(r.key)) continue;
      this.mark(agent, r.key);
      rules.push(r);
      console.log(`reporules: ${this.conv}${agent ? ` (agent ${agent})` : ""}: adding ${r.file} for ${r.repo} (${r.text.length} chars, ${tool})`);
    }
    if (!rules.length) console.debug(`reporules: ${this.conv}: ${tool} touches no repo without its rules`);
    return { rules, block: rules.length > 0 && !READ_ONLY.has(tool) };
  }

  /** Claude Code loaded an instructions file itself (session start, nested traversal): don't add it again. */
  loaded(agent: string, file: string) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return;
    }
    if (!text.trim()) return;
    console.debug(`reporules: ${this.conv}: Claude Code loaded ${file} itself`);
    this.mark(agent, hash(text));
  }

  /** Compaction summarised the context: the rules in it are gone. */
  compacted(agent: string) {
    console.log(`reporules: ${this.conv}${agent ? ` (agent ${agent})` : ""}: compacted, repo rules will be added again`);
    this.seen(agent).clear();
    if (!agent) this.onSave([]);
  }

  /** A subagent finished: its context is gone. */
  ended(agent: string) {
    this.contexts.delete(agent);
  }
}

/** Text for the model: the rules, and for a held-back call what to do next. */
export function rulesMessage(d: Decision): string {
  const head = d.block
    ? "someclaw held this call back once: it is the first in this context to touch the repo(s) below, and their rules must be read before anything changes. Check the call against these rules, then retry it (adjusted if a rule requires)."
    : "someclaw: first touch of the repo(s) below in this context; their rules follow. Follow them.";
  const blocks = d.rules.map((r) => {
    const text = r.text.length > MAX_RULES_CHARS ? `${r.text.slice(0, MAX_RULES_CHARS)}\n[truncated: read ${r.file} for the rest]` : r.text;
    return `<repo-rules repo="${r.repo}" file="${r.file}">\n${text}\n</repo-rules>`;
  });
  return [head, ...blocks].join("\n\n");
}
