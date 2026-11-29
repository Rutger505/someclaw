// When does the Anthropic rate limit reset? First choice: the 429 error frame's `reset_at` (zeroclaw-patches 0012,
// resolved from the reset headers / retry-after). Else ask the usage endpoint Claude Code uses for /usage (same
// account), with Claude Code's OAuth token. Undocumented: on any failure the broker falls back to a short fixed
// retry and shows why.
// The token lives ~8 h and nothing refreshes it unless Claude Code runs, so we run `claude auth status`
// (refreshes and rewrites the credentials file) instead of reimplementing Claude Code's OAuth flow.
import { readFileSync } from "node:fs";
import type { Usage, UsageWindow } from "../shared/protocol";

const CREDENTIALS = process.env.CLAUDE_CREDENTIALS ?? `${process.env.HOME}/.claude/.credentials.json`;
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const REFRESH_BEFORE_MS = 5 * 60_000;

type Window = { utilization: number | null; resets_at: string | null } | null;

export type Reset = { at: string; window: string };

function readToken(): { token: string; expiresAt: number } {
  try {
    const o = JSON.parse(readFileSync(CREDENTIALS, "utf8")).claudeAiOauth;
    return { token: o.accessToken, expiresAt: Number(o.expiresAt) || 0 };
  } catch (e) {
    throw new Error(`no Claude Code token in ${CREDENTIALS}: ${e instanceof Error ? e.message : e}`);
  }
}

let refreshing: Promise<void> | null = null;

/** Let Claude Code refresh its own token. One at a time: concurrent refreshes would race on the refresh token. */
function refresh(): Promise<void> {
  refreshing ??= (async () => {
    let p;
    try {
      p = Bun.spawn([CLAUDE_BIN, "auth", "status"], { stdout: "pipe", stderr: "pipe" });
    } catch (e) {
      throw new Error(`claude auth status: ${e instanceof Error ? e.message : e}`);
    }
    const timer = setTimeout(() => p.kill(), 30_000);
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    clearTimeout(timer);
    if (code !== 0) throw new Error(`claude auth status exited ${code}: ${(err || out).trim().slice(0, 200)}`);
  })().finally(() => (refreshing = null));
  return refreshing;
}

async function fetchUsage(token: string) {
  return fetch(USAGE_URL, {
    headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "user-agent": "claude-code/someclaw" },
    signal: AbortSignal.timeout(10_000),
  });
}

type Raw = Record<string, unknown>;

// Dev/e2e: usage JSON from a file instead of the endpoint, to test the queue without hitting a limit.
const FAKE = process.env.SOMECLAW_USAGE_FILE;

async function fetchRaw(): Promise<Raw> {
  if (FAKE) return JSON.parse(readFileSync(FAKE, "utf8"));
  let { token, expiresAt } = readToken();
  if (expiresAt - Date.now() < REFRESH_BEFORE_MS) {
    await refresh();
    ({ token, expiresAt } = readToken());
    if (expiresAt - Date.now() < REFRESH_BEFORE_MS) throw new Error("Claude Code token still expired after refresh: run `claude` on the VM to log in");
  }
  let res = await fetchUsage(token);
  if (res.status === 401) {
    console.log("usage: 401, refreshing the Claude Code token");
    await refresh();
    res = await fetchUsage(readToken().token);
  }
  const body = await res.text();
  // 429 = the usage endpoint's own rate limit, not ours; the broker treats it like any failure (short retry).
  if (!res.ok) throw new Error(`usage endpoint: ${res.status} ${body.slice(0, 200)}`);
  return JSON.parse(body) as Raw;
}

const LABELS: Record<string, string> = {
  five_hour: "Session",
  seven_day: "Weekly",
  seven_day_opus: "Weekly Opus",
  seven_day_sonnet: "Weekly Sonnet",
};

/** Resets come as hh:59:59.8: rounded to the minute, so every time shown (and sends based on it) reads hh:00. */
const roundMinute = (iso: string) => new Date(Math.round(Date.parse(iso) / 60_000) * 60_000).toISOString();

/** Plan windows: top-level { utilization, resets_at } objects (null = not on this plan). */
function windows(raw: Raw): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const [key, w] of Object.entries(raw)) {
    if (!w || typeof w !== "object" || Array.isArray(w) || !("resets_at" in w)) continue;
    const { utilization, resets_at } = w as Window & object;
    if (typeof utilization !== "number") continue;
    out.push({ key, label: LABELS[key] ?? key, percent: utilization, resets_at: resets_at ? roundMinute(resets_at) : null });
  }
  const order = (k: string) => (k in LABELS ? Object.keys(LABELS).indexOf(k) : 99);
  return out.sort((a, b) => order(a.key) - order(b.key));
}

function extra(raw: Raw): Usage["extra"] {
  const e = raw.extra_usage as {
    is_enabled?: boolean; used_credits?: number; monthly_limit?: number | null; currency?: string; decimal_places?: number;
    disabled_reason?: string | null; user_disabled?: boolean; spend_limit_reached?: boolean;
  } | null | undefined;
  if (!e || typeof e !== "object") return null;
  const unit = 10 ** (e.decimal_places ?? 2);
  const used = (e.used_credits ?? 0) / unit;
  const limit = typeof e.monthly_limit === "number" ? e.monthly_limit / unit : null;
  const blocked = !e.is_enabled
    ? "extra usage is off"
    : e.user_disabled
      ? "extra usage turned off by you"
      : e.disabled_reason
        ? `extra usage disabled: ${e.disabled_reason}`
        : e.spend_limit_reached || (limit !== null && used >= limit)
          ? "extra usage spend limit reached"
          : null;
  return { enabled: !!e.is_enabled, used, currency: e.currency ?? "", limit, available: !blocked, blocked };
}

// ---------- cached poll ----------
// One shared view for the sidebar and the broker's queue decision. Polled every POLL_MS while someone needs it.

const POLL_MS = 5 * 60_000;
let current: Usage = { windows: [], extra: null, at: null, error: null };
let polling: Promise<Usage> | null = null;
const listeners = new Set<(u: Usage) => void>();

export const usage = () => current;
export const onUsage = (fn: (u: Usage) => void) => listeners.add(fn);

/** Fetches now (joins a running poll). Never throws: failures land in usage().error. */
export function pollUsage(): Promise<Usage> {
  polling ??= (async () => {
    try {
      const raw = await fetchRaw();
      current = { windows: windows(raw), extra: extra(raw), at: new Date().toISOString(), error: null };
    } catch (e) {
      current = { ...current, error: e instanceof Error ? e.message : String(e) };
      console.error(`usage: ${current.error}`);
    }
    for (const fn of listeners) fn(current);
    return current;
  })().finally(() => (polling = null));
  return polling;
}

/** Polls every POLL_MS while `needed()` (browser open, messages queued), right after a full window resets too. */
export function startUsagePoller(needed: () => boolean) {
  let last = 0;
  const tick = async () => {
    const reset = fullUntil();
    const resetPassed = reset && Date.parse(reset.at) < Date.now();
    if (needed() && Date.now() - last >= (resetPassed ? 60_000 : POLL_MS)) {
      last = Date.now();
      await pollUsage();
    }
    setTimeout(tick, 15_000);
  };
  tick();
}

/** Latest reset among the windows at 100% in the cached usage, or null when none is (or it's unknown). */
export function fullUntil(u = current): Reset | null {
  let latest: Reset | null = null;
  for (const w of u.windows) {
    if (!w.resets_at || w.percent < 100) continue;
    if (!latest || w.resets_at > latest.at) latest = { at: w.resets_at, window: w.key };
  }
  return latest;
}

/** Latest reset among the windows at 100% right now, or null when none is full (short per-minute limit). Throws when
 * the usage endpoint can't be read. */
export async function rateLimitReset(): Promise<Reset | null> {
  const u = await pollUsage();
  if (u.error) throw new Error(u.error);
  return fullUntil(u);
}

// ---------- reset from the gateway's 429 frame (zeroclaw-patches 0012) ----------

/** Rate-limit fields of a gateway error frame. */
export type LimitFrame = { reset_at?: unknown; retry_after_secs?: unknown; rate_limit_window?: unknown };
/** window: absent when the frame names none (short limit). */
export type FrameReset = { at: string; window?: string };

/** Reset from a 429 frame: `reset_at`, else now + `retry_after_secs`; null when neither is usable. */
export function frameReset(m: LimitFrame, now = Date.now()): FrameReset | null {
  const window = typeof m.rate_limit_window === "string" && m.rate_limit_window ? m.rate_limit_window : undefined;
  let at = typeof m.reset_at === "string" ? Date.parse(m.reset_at) : NaN;
  if (!Number.isFinite(at) && typeof m.retry_after_secs === "number" && m.retry_after_secs >= 0) at = now + m.retry_after_secs * 1000;
  if (!Number.isFinite(at)) return null;
  return { at: new Date(at).toISOString(), ...(window && { window }) };
}

let lastFrame: FrameReset | null = null;
/** Latest 429 frame reset: the limit is account-wide, so it also queues messages of other conversations. */
export function noteFrameReset(r: FrameReset) {
  if (!lastFrame || r.at > lastFrame.at || Date.parse(lastFrame.at) <= Date.now()) lastFrame = r;
}

/** Until when new messages wait: the later of a full usage window and the last 429 frame's reset, if still ahead. */
export function limitedUntil(now = Date.now()): FrameReset | null {
  const full = fullUntil();
  const frame = lastFrame && Date.parse(lastFrame.at) > now ? lastFrame : null;
  if (!frame) return full && Date.parse(full.at) > now ? full : null;
  return full && full.at > frame.at ? full : frame;
}

export type ResumePlan = { reset: number | null; reason: string; window?: string; source: "frame" | "usage" | "fallback" };

/** When a rate-limited turn may resume: the frame's reset when present, else the usage endpoint (`poll`), else
 * null (caller retries after a fixed delay). Never throws. */
export async function planResume(frame: FrameReset | null, poll: () => Promise<Reset | null> = rateLimitReset): Promise<ResumePlan> {
  if (frame) {
    const reason = frame.window ? `${frame.window} rate limit, resets ${frame.at} (gateway 429)` : `rate limited, retry after ${frame.at} (gateway 429)`;
    return { reset: Date.parse(frame.at), reason, ...(frame.window && { window: frame.window }), source: "frame" };
  }
  try {
    const r = await poll();
    if (r) return { reset: Date.parse(r.at), reason: `${r.window} usage at 100%, resets ${r.at}`, window: r.window, source: "usage" };
    return { reset: null, reason: "no usage window full (short rate limit)", source: "fallback" };
  } catch (e) {
    return { reset: null, reason: `reset time unknown (${e instanceof Error ? e.message : String(e)})`, source: "fallback" };
  }
}
