// Sidebar issues: open issues across Rutger's repos via `gh search issues` (gh runs authenticated as the service user;
// PRs are excluded by default). Cached in memory for a minute; ?refresh=1 skips the cache. One issue + comments for a
// conversation's context: /someclaw/todos/issue (not cached). POST there closes/reopens it (gh issue close/reopen).
// Kept current without the agent: rocky's own gh issue writes (broker → ghCommandRan, debounced) refetch the list and
// override the issues they touched until search catches up; a 5 min poll runs while a browser is connected to
// /someclaw/ws. Every change of the cached list goes out to those browsers (onTodos, pushed by the broker). Titles and bodies are never logged.
import { dropIssue, type IssueDetail, type IssueStateChange, type Todo, type TodoLabel, type TodoRepo, type Todos } from "../shared/todos";
import { tokenValid } from "./gateway";
import { ghIssueWrites, type GhWrite } from "./ghwrites";

const OWNERS = ["Rutger505", "Rutger505-Org"];
const LIMIT = 300;
const TIMEOUT_MS = 20_000;
const TTL_MS = 60_000;
/** gh search's index lags behind a close: issues closed here stay out of the list this long. */
const CLOSED_HIDE_MS = 10 * 60_000;
/** Same lag for created/edited/reopened ones: rocky's gh writes show from gh issue view this long, or until search has them. */
const OVERRIDE_MS = CLOSED_HIDE_MS;
/** Quiet time after rocky's last issue write before the list is refetched (several writes in a turn → one refetch). */
const TRIGGER_DEBOUNCE_MS = 1500;
/** Background refetch while ≥1 browser is connected (pushed only when the list changed). */
const POLL_MS = 5 * 60_000;
/** Issue refs looked up per triggered refresh (gh issue view each); the rest just wait for search. */
const MAX_TRIGGER_REFS = 10;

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
    todos = groupIssues(withoutClosed(withOverrides(JSON.parse(out))));
  } catch (e) {
    throw new GhError(502, `gh search issues: ${(e as Error).message}`);
  }
  console.log(`todos: fetched ${todos.total} open issue(s) in ${todos.repos.length} repo(s) in ${ms} ms${todos.truncated ? `, hit the ${LIMIT} limit` : ""}`);
  return todos;
}

/** `repo#n` (lowercase) → when it was closed from here (CLOSED_HIDE_MS). */
const closedHere = new Map<string, number>();
const key = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

/** An issue rocky just wrote, as gh issue view has it (search hit shape), shown until search catches up. */
export type Override = { at: number; hit: { repository: { nameWithOwner: string }; number: number; updatedAt: string } & Record<string, unknown> };
const overrides = new Map<string, Override>();

/**
 * Search hits with rocky's recent writes merged in: an override replaces its hit while search's copy is older (by
 * updatedAt), is added while search doesn't list it, and is dropped once search caught up or after OVERRIDE_MS.
 */
export function withOverrides(raw: unknown, over: Map<string, Override> = overrides, now = Date.now()): unknown {
  for (const [k, o] of over) if (now - o.at > OVERRIDE_MS) over.delete(k);
  if (!Array.isArray(raw) || !over.size) return raw;
  const listed = new Set<string>();
  const merged = raw.map((r: any) => {
    const k = key(String(r?.repository?.nameWithOwner), Number(r?.number));
    const o = over.get(k);
    if (!o) return r;
    listed.add(k);
    if (String(r?.updatedAt ?? "") >= o.hit.updatedAt) {
      console.debug(`todos: search caught up with ${o.hit.repository.nameWithOwner}#${o.hit.number}, override dropped`);
      over.delete(k);
      return r;
    }
    return o.hit;
  });
  for (const [k, o] of over) if (!listed.has(k)) merged.push(o.hit);
  return merged;
}

/** Search hits minus the issues closed here recently (search may still list them as open). */
export function withoutClosed(raw: unknown, closed: Map<string, number> = closedHere, now = Date.now()): unknown {
  for (const [k, at] of closed) if (now - at > CLOSED_HIDE_MS) closed.delete(k);
  if (!Array.isArray(raw) || !closed.size) return raw;
  return raw.filter((r: any) => !closed.has(key(String(r?.repository?.nameWithOwner), Number(r?.number))));
}

let cache: { at: number; todos: Todos } | null = null;
let inflight: Promise<Todos> | null = null;

/** Same list apart from when it was fetched. */
const sameList = (a: Todos, b: Todos) => a.total === b.total && a.truncated === b.truncated && JSON.stringify(a.repos) === JSON.stringify(b.repos);

type Listener = (t: Todos) => void;
const listeners = new Set<Listener>();
/** Called with the list whenever the cached one changes (the broker pushes it over /someclaw/ws). */
export const onTodos = (f: Listener) => (listeners.add(f), () => void listeners.delete(f));

function setCache(todos: Todos, why: string, at = Date.now()) {
  const changed = !cache || !sameList(cache.todos, todos);
  cache = { at, todos };
  if (!changed) return console.debug(`todos: ${why}: list unchanged`);
  console.debug(`todos: ${why}: list changed, pushing to ${listeners.size} listener(s)`);
  for (const f of listeners) f(todos);
}

/** Last fetched list (any age), null before the first gh run succeeded: what a browser gets on connect. */
export const cachedTodos = (): Todos | null => cache?.todos ?? null;

/** Nothing cached yet (fresh start): load in the background; onTodos pushes it. Never throws. */
export function warmTodos() {
  if (cache || inflight) return;
  console.debug("todos: no list cached, loading for the connected browser");
  load(false).catch((e) => console.warn(`todos: initial load failed: ${(e as Error).message}`));
}

async function load(refresh: boolean): Promise<Todos> {
  if (!refresh && cache && Date.now() - cache.at < TTL_MS) {
    console.debug(`todos: cache hit (${Math.round((Date.now() - cache.at) / 1000)} s old)`);
    return cache.todos;
  }
  // One gh run at a time: a refresh while one runs gets that run's result.
  inflight ??= runGh()
    .then((todos) => (setCache(todos, refresh ? "refresh" : "load"), todos))
    .finally(() => (inflight = null));
  return inflight;
}

/** A fresh gh run even when one is already going (that one may predate the change that asked for this). */
async function refetch(): Promise<Todos> {
  await inflight?.catch(() => {});
  return load(true);
}

/** OWNERS' spelling of a repo's owner, or null when it isn't one of them (search only covers those). */
function ownRepo(repo: string): string | null {
  const [owner, name, ...extra] = repo.split("/");
  const own = OWNERS.find((o) => o.toLowerCase() === owner?.toLowerCase());
  return own && name && !extra.length && REPO.test(`${own}/${name}`) ? `${own}/${name}` : null;
}

const pendingWrites: GhWrite[] = [];
let triggerTimer: Timer | undefined;

/** The broker saw a finished shell call: issue writes in it refetch the list (debounced) and push it to open pages. */
export function ghCommandRan(command: string, output: string) {
  const writes = ghIssueWrites(command, output);
  if (!writes.length) return;
  for (const w of writes) console.debug(`todos: trigger gh ${w.action}${w.number ? ` ${w.repo ?? "?"}#${w.number}` : ""}`);
  pendingWrites.push(...writes);
  clearTimeout(triggerTimer);
  triggerTimer = setTimeout(() => void flushWrites(), TRIGGER_DEBOUNCE_MS);
}

/** Writes that take the issue out of the list; delete/transfer are hidden right away (gh issue view can't confirm them),
 * the rest go by what gh issue view says (a failed close stays listed). */
const GONE: ReadonlySet<string> = new Set(["close", "delete", "transfer"]);
const HIT_FIELDS = "number,title,url,updatedAt,labels,assignees,state";

/** One write's issue into closedHere / overrides (gh issue view for all but close/delete/transfer). */
async function applyWrite(action: string, repo: string, number: number) {
  const k = key(repo, number);
  const ref = `${repo}#${number}`;
  if (action === "delete" || action === "transfer") {
    closedHere.set(k, Date.now());
    overrides.delete(k);
    return console.debug(`todos: ${ref} ${action}d by rocky, hidden from the list`);
  }
  const { out } = await gh(["issue", "view", String(number), "-R", repo, "--json", HIT_FIELDS], `gh issue view ${ref}`);
  const v = JSON.parse(out);
  if (typeof v?.number !== "number") throw new Error(`gh issue view ${ref}: expected an issue object with a number`);
  // the URL has GitHub's spelling of owner/name (the command may not)
  const canonical = /github\.com\/([^/]+\/[^/]+)\/issues\//.exec(String(v.url ?? ""))?.[1] ?? repo;
  const ck = key(canonical, number);
  if (v.state !== "OPEN") {
    closedHere.set(ck, Date.now());
    overrides.delete(ck);
    return console.debug(`todos: ${ref} reads ${v.state} after rocky's ${action}, hidden from the list`);
  }
  closedHere.delete(ck);
  const { state: _, ...hit } = v;
  overrides.set(ck, { at: Date.now(), hit: { ...hit, updatedAt: String(v.updatedAt ?? ""), repository: { nameWithOwner: canonical } } });
  console.debug(`todos: ${ref} override set after rocky's ${action}`);
}

async function flushWrites() {
  const writes = pendingWrites.splice(0);
  const refs = new Map<string, { action: string; repo: string; number: number }>();
  for (const w of writes) {
    const repo = w.repo && ownRepo(w.repo);
    if (!repo || !w.number) continue;
    const prev = refs.get(key(repo, w.number));
    // a close/delete in the same batch wins over edits/comments
    if (!prev || GONE.has(w.action) || !GONE.has(prev.action)) refs.set(key(repo, w.number), { action: w.action, repo, number: w.number });
  }
  if (refs.size > MAX_TRIGGER_REFS) console.warn(`todos: ${refs.size} issues written in one batch, looking up the first ${MAX_TRIGGER_REFS}`);
  for (const { action, repo, number } of [...refs.values()].slice(0, MAX_TRIGGER_REFS)) {
    try {
      await applyWrite(action, repo, number);
    } catch (e) {
      console.warn(`todos: looking up ${repo}#${number} after rocky's ${action} failed, list refetch only: ${(e as Error).message}`);
    }
  }
  try {
    await refetch();
  } catch (e) {
    console.warn(`todos: refetch after rocky's gh write(s) (${writes.length}) failed: ${(e as Error).message}`);
  }
}

let pollTimer: Timer | undefined;
/** Number of browsers connected to /someclaw/ws: the background poll runs only while there is one. */
export function setWatchers(n: number) {
  if (n > 0 && !pollTimer) {
    console.debug(`todos: ${n} browser(s) connected, polling every ${POLL_MS / 60_000} min`);
    pollTimer = setInterval(() => {
      if (cache && Date.now() - cache.at < TTL_MS) return console.debug("todos: poll skipped, cache fresh");
      refetch().catch((e) => console.warn(`todos: background poll failed: ${(e as Error).message}`));
    }, POLL_MS);
  } else if (n === 0 && pollTimer) {
    console.debug("todos: no browser connected, poll stopped");
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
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
    stateReason: String(raw.stateReason ?? ""),
    labels: labels(raw.labels),
    assignees: logins(raw.assignees),
    author: login(raw.author),
    createdAt: String(raw.createdAt ?? ""),
    body: String(raw.body ?? ""),
    comments: (Array.isArray(raw.comments) ? raw.comments : []).map((c: any) => ({ author: login(c?.author), createdAt: String(c?.createdAt ?? ""), body: String(c?.body ?? "") })),
  };
}

const REPO = /^([A-Za-z0-9-]+)\/[A-Za-z0-9._-]+$/;
/** repo is one of Rutger's owners' and number a positive integer. */
export const validRef = (repo: string, number: number) => {
  const owner = REPO.exec(repo)?.[1];
  return !!owner && OWNERS.includes(owner) && Number.isInteger(number) && number >= 1;
};
const BAD_REF = `repo must be ${OWNERS.join("|")}/<name>, number a positive integer`;

const VIEW_FIELDS = "number,title,url,state,stateReason,labels,assignees,author,body,comments,createdAt";
async function viewIssue(repo: string, number: number): Promise<{ detail: IssueDetail; ms: number }> {
  const what = `gh issue view ${repo}#${number}`;
  const { out, ms } = await gh(["issue", "view", String(number), "-R", repo, "--json", VIEW_FIELDS], what);
  try {
    return { detail: parseIssue(JSON.parse(out), repo), ms };
  } catch (e) {
    throw new GhError(502, `${what}: ${(e as Error).message}`);
  }
}

/** GET /someclaw/todos/issue?repo=owner/name&number=n: one issue + comments (gh issue view), only Rutger's owners. */
export async function issue(req: Request): Promise<Response> {
  if (!(await authorized(req))) return new Response("unauthorized: pair again", { status: 401 });
  const q = new URL(req.url).searchParams;
  const repo = q.get("repo") ?? "";
  const number = Number(q.get("number"));
  if (!validRef(repo, number)) {
    console.warn(`todos: issue: bad request repo=${JSON.stringify(repo.slice(0, 100))} number=${JSON.stringify(q.get("number")?.slice(0, 20))}`);
    return new Response(`bad request: ${BAD_REF}`, { status: 400, headers: NO_STORE });
  }
  try {
    const { detail, ms } = await viewIssue(repo, number);
    console.log(`todos: fetched ${repo}#${number} (${detail.comments.length} comment(s), ${detail.body.length} body chars) in ${ms} ms`);
    return Response.json(detail, { headers: NO_STORE });
  } catch (e) {
    return failed(e, "issue");
  }
}

const REASONS = ["completed", "not planned"] as const;

/** POST body → the change; a string is what's wrong with it. */
export function parseStateChange(body: unknown): IssueStateChange | string {
  const b = body as any;
  if (!b || typeof b !== "object") return "body must be a JSON object";
  if (typeof b.repo !== "string" || !validRef(b.repo, b.number)) return BAD_REF;
  if (b.state !== "closed" && b.state !== "open") return 'state must be "closed" or "open"';
  if (b.state === "open") return b.reason === undefined ? { repo: b.repo, number: b.number, state: "open" } : "reason only goes with state closed";
  if (b.reason !== undefined && !REASONS.includes(b.reason)) return `reason must be ${REASONS.map((r) => JSON.stringify(r)).join(" or ")}`;
  return { repo: b.repo, number: b.number, state: "closed", reason: b.reason ?? "completed" };
}

/**
 * POST /someclaw/todos/issue {repo, number, state: "closed" | "open", reason?}: gh issue close/reopen, then the issue as
 * it is now (gh issue view). Keeps the list cache in step: a close drops the issue (and hides it from search a while),
 * a reopen clears the cache so the next list load has it.
 */
export async function setIssueState(req: Request): Promise<Response> {
  if (!(await authorized(req))) return new Response("unauthorized: pair again", { status: 401 });
  const change = parseStateChange(await req.json().catch(() => null));
  if (typeof change === "string") {
    console.warn(`todos: state change: bad request: ${change}`);
    return new Response(`bad request: ${change}`, { status: 400, headers: NO_STORE });
  }
  const { repo, number, state } = change;
  const ref = `${repo}#${number}`;
  try {
    const argv = state === "closed" ? ["issue", "close", String(number), "-R", repo, "--reason", change.reason!] : ["issue", "reopen", String(number), "-R", repo];
    const { ms } = await gh(argv, `gh issue ${state === "closed" ? "close" : "reopen"} ${ref}`);
    if (state === "closed") {
      closedHere.set(key(repo, number), Date.now());
      overrides.delete(key(repo, number));
      if (cache) setCache(dropIssue(cache.todos, repo, number), `closed ${ref}`, cache.at);
    } else {
      closedHere.delete(key(repo, number));
      cache = null;
    }
    console.info(`todos: ${state === "closed" ? `closed ${ref} as ${change.reason}` : `reopened ${ref}`} in ${ms} ms`);
  } catch (e) {
    return failed(e, `${state === "closed" ? "close" : "reopen"} ${ref}`);
  }
  try {
    const { detail } = await viewIssue(repo, number);
    if (detail.state !== (state === "closed" ? "CLOSED" : "OPEN")) console.warn(`todos: ${ref} reads ${detail.state} right after the ${state === "closed" ? "close" : "reopen"}`);
    return Response.json(detail, { headers: NO_STORE });
  } catch (e) {
    // The change went through; only the refetch failed. 502 with that said, so the UI retries the view.
    return failed(new GhError(e instanceof GhError ? e.status : 500, `${state === "closed" ? "closed" : "reopened"}, but refetching failed: ${(e as Error).message}`), `refetch ${ref}`);
  }
}
