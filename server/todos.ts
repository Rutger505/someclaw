// Sidebar issues: open issues across Rutger's repos via `gh search issues` (gh runs authenticated as the service user;
// PRs are excluded by default). Cached in memory for a minute; ?refresh=1 skips the cache. One issue + comments for a
// conversation's context: /someclaw/todos/issue (not cached). Titles and bodies are never logged.
import type { IssueDetail, Todo, TodoLabel, TodoRepo, Todos } from "../shared/todos";
import { tokenValid } from "./gateway";

const OWNERS = ["Rutger505", "Rutger505-Org"];
const LIMIT = 300;
const TIMEOUT_MS = 20_000;
const TTL_MS = 60_000;

export class GhError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const labels = (raw: unknown): TodoLabel[] =>
  (Array.isArray(raw) ? raw : []).map((l: any) => ({
    name: String(l?.name ?? ""),
    color: /^[0-9a-f]{6}$/i.test(l?.color ?? "") ? l.color.toLowerCase() : "",
  })).filter((l) => l.name);
const logins = (raw: unknown): string[] => (Array.isArray(raw) ? raw : []).map((a: any) => String(a?.login ?? "")).filter(Boolean);

/** gh's JSON (array of search hits) grouped per repo; throws on an unexpected shape. */
export function groupIssues(raw: unknown, limit = LIMIT, at = new Date()): Todos {
  if (!Array.isArray(raw)) throw new Error(`gh output: expected an array, got ${typeof raw}`);
  const byRepo = new Map<string, Todo[]>();
  for (const r of raw as any[]) {
    const repo = r?.repository?.nameWithOwner;
    if (typeof repo !== "string" || typeof r.number !== "number") throw new Error("gh output: issue without repository.nameWithOwner or number");
    const issue: Todo = {
      number: r.number,
      title: String(r.title ?? ""),
      url: String(r.url ?? ""),
      updatedAt: String(r.updatedAt ?? ""),
      labels: labels(r.labels),
      assignees: logins(r.assignees),
    };
    let list = byRepo.get(repo);
    if (!list) byRepo.set(repo, (list = []));
    list.push(issue);
  }
  const repos: TodoRepo[] = [...byRepo].map(([repo, issues]) => {
    issues.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number);
    return { repo, updatedAt: issues[0]!.updatedAt, issues };
  });
  repos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.repo.localeCompare(b.repo));
  return { at: at.toISOString(), total: raw.length, truncated: raw.length >= limit, repos };
}

/** Runs gh (TIMEOUT_MS), returns stdout + duration; failures as GhError with gh's stderr. `what` names it in errors. */
async function gh(argv: string[], what: string): Promise<{ out: string; ms: number }> {
  const started = performance.now();
  let proc;
  try {
    proc = Bun.spawn(["gh", ...argv], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  } catch (e) {
    throw new GhError(500, `spawning gh: ${(e as Error).message}`);
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, TIMEOUT_MS);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  const ms = Math.round(performance.now() - started);
  if (timedOut) throw new GhError(504, `${what}: timed out after ${TIMEOUT_MS / 1000} s`);
  if (code !== 0) throw new GhError(502, `${what}: exit ${code}: ${err.trim() || "(no stderr)"}`);
  return { out, ms };
}

async function runGh(): Promise<Todos> {
  const { out, ms } = await gh(["search", "issues", ...OWNERS.flatMap((o) => ["--owner", o]), "--state", "open",
    "--json", "repository,number,title,labels,url,updatedAt,assignees", "--limit", String(LIMIT)], "gh search issues");
  let todos: Todos;
  try {
    todos = groupIssues(JSON.parse(out));
  } catch (e) {
    throw new GhError(502, `gh search issues: ${(e as Error).message}`);
  }
  console.log(`todos: fetched ${todos.total} open issue(s) in ${todos.repos.length} repo(s) in ${ms} ms${todos.truncated ? `, hit the ${LIMIT} limit` : ""}`);
  return todos;
}

let cache: { at: number; todos: Todos } | null = null;
let inflight: Promise<Todos> | null = null;

async function load(refresh: boolean): Promise<Todos> {
  if (!refresh && cache && Date.now() - cache.at < TTL_MS) {
    console.debug(`todos: cache hit (${Math.round((Date.now() - cache.at) / 1000)} s old)`);
    return cache.todos;
  }
  // One gh run at a time: a refresh while one runs gets that run's result.
  inflight ??= runGh()
    .then((todos) => ((cache = { at: Date.now(), todos }), todos))
    .finally(() => (inflight = null));
  return inflight;
}

const authorized = async (req: Request) => {
  const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  return !!token && (await tokenValid(token).catch(() => false));
};
const NO_STORE = { "cache-control": "no-store" };

function failed(e: unknown, what: string): Response {
  const status = e instanceof GhError ? e.status : 500;
  const message = e instanceof Error ? e.message : String(e);
  (status === 504 ? console.warn : console.error)(`todos: ${what}: ${message}`);
  return new Response(message, { status, headers: NO_STORE });
}

/** GET /someclaw/todos[?refresh=1], pairing token like /someclaw/upload. */
export async function todos(req: Request): Promise<Response> {
  if (!(await authorized(req))) return new Response("unauthorized: pair again", { status: 401 });
  const refresh = new URL(req.url).searchParams.get("refresh") === "1";
  try {
    return Response.json(await load(refresh), { headers: NO_STORE });
  } catch (e) {
    return failed(e, "list");
  }
}

/** gh issue view's JSON → IssueDetail; throws on an unexpected shape. */
export function parseIssue(raw: any, repo: string): IssueDetail {
  if (!raw || typeof raw !== "object" || typeof raw.number !== "number") throw new Error("gh output: expected an issue object with a number");
  const login = (a: any) => String(a?.login ?? "ghost");
  return {
    repo,
    number: raw.number,
    title: String(raw.title ?? ""),
    url: String(raw.url ?? ""),
    state: String(raw.state ?? ""),
    labels: labels(raw.labels),
    assignees: logins(raw.assignees),
    author: login(raw.author),
    createdAt: String(raw.createdAt ?? ""),
    body: String(raw.body ?? ""),
    comments: (Array.isArray(raw.comments) ? raw.comments : []).map((c: any) => ({ author: login(c?.author), createdAt: String(c?.createdAt ?? ""), body: String(c?.body ?? "") })),
  };
}

const REPO = /^([A-Za-z0-9-]+)\/[A-Za-z0-9._-]+$/;

/** GET /someclaw/todos/issue?repo=owner/name&number=n: one issue + comments (gh issue view), only Rutger's owners. */
export async function issue(req: Request): Promise<Response> {
  if (!(await authorized(req))) return new Response("unauthorized: pair again", { status: 401 });
  const q = new URL(req.url).searchParams;
  const repo = q.get("repo") ?? "";
  const number = Number(q.get("number"));
  const owner = REPO.exec(repo)?.[1];
  if (!owner || !OWNERS.includes(owner) || !Number.isInteger(number) || number < 1) {
    console.warn(`todos: issue: bad request repo=${JSON.stringify(repo.slice(0, 100))} number=${JSON.stringify(q.get("number")?.slice(0, 20))}`);
    return new Response(`bad request: repo must be ${OWNERS.join("|")}/<name>, number a positive integer`, { status: 400, headers: NO_STORE });
  }
  const what = `gh issue view ${repo}#${number}`;
  try {
    const { out, ms } = await gh(["issue", "view", String(number), "-R", repo, "--json", "number,title,url,state,labels,assignees,author,body,comments,createdAt"], what);
    let detail: IssueDetail;
    try {
      detail = parseIssue(JSON.parse(out), repo);
    } catch (e) {
      throw new GhError(502, `${what}: ${(e as Error).message}`);
    }
    console.log(`todos: fetched ${repo}#${number} (${detail.comments.length} comment(s), ${detail.body.length} body chars) in ${ms} ms`);
    return Response.json(detail, { headers: NO_STORE });
  } catch (e) {
    return failed(e, "issue");
  }
}
