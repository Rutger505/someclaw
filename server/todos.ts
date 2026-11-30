// Todos view: open issues across Rutger's repos via `gh search issues` (gh runs authenticated as the service user;
// PRs are excluded by default). Cached in memory for a minute; ?refresh=1 skips the cache. Titles are never logged.
import type { Todo, TodoRepo, Todos } from "../shared/todos";
import { tokenValid } from "./gateway";

const OWNERS = ["Rutger505", "Rutger505-Org"];
const LIMIT = 300;
const TIMEOUT_MS = 20_000;
const TTL_MS = 60_000;

export class GhError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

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
      labels: (Array.isArray(r.labels) ? r.labels : []).map((l: any) => ({
        name: String(l?.name ?? ""),
        color: /^[0-9a-f]{6}$/i.test(l?.color ?? "") ? l.color.toLowerCase() : "",
      })),
      assignees: (Array.isArray(r.assignees) ? r.assignees : []).map((a: any) => String(a?.login ?? "")).filter(Boolean),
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

async function runGh(): Promise<Todos> {
  const argv = ["gh", "search", "issues", ...OWNERS.flatMap((o) => ["--owner", o]), "--state", "open",
    "--json", "repository,number,title,labels,url,updatedAt,assignees", "--limit", String(LIMIT)];
  const started = performance.now();
  let proc;
  try {
    proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  } catch (e) {
    throw new GhError(500, `spawning gh: ${(e as Error).message}`);
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, TIMEOUT_MS);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  const ms = Math.round(performance.now() - started);
  if (timedOut) throw new GhError(504, `gh search issues: timed out after ${TIMEOUT_MS / 1000} s`);
  if (code !== 0) throw new GhError(502, `gh search issues: exit ${code}: ${err.trim() || "(no stderr)"}`);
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

/** GET /someclaw/todos[?refresh=1], pairing token like /someclaw/upload. */
export async function todos(req: Request): Promise<Response> {
  const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!token || !(await tokenValid(token).catch(() => false))) return new Response("unauthorized: pair again", { status: 401 });
  const refresh = new URL(req.url).searchParams.get("refresh") === "1";
  try {
    return Response.json(await load(refresh), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    const status = e instanceof GhError ? e.status : 500;
    const message = e instanceof Error ? e.message : String(e);
    (status === 504 ? console.warn : console.error)(`todos: ${message}`);
    return new Response(message, { status, headers: { "cache-control": "no-store" } });
  }
}
