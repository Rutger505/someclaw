// Gateway config state for browsers (shared/config.ts), pushed over /someclaw/ws by the broker only when it changes:
// reload-status + drift (polled while a browser is connected), provider profiles + rocky's default model (also what
// the broker runs conversations on by default), and the gateway reload itself. Browsers never call /api/config/*.
import { AGENT, api, GATEWAY, gatewayDown } from "./gateway";
import { state } from "./state";
import { parseConfigStatus, parseModelConfig, type ConfigStatus, type ModelConfig, type ReloadState } from "../shared/config";

const POLL_MS = 5_000;
/** Gateway down or slow (restarting): look again soon, so the banner clears right after it's back. */
const DOWN_RETRY_MS = 1_000;
const REQUEST_TIMEOUT_MS = 4_000;
const MODELS_STALE_MS = 5 * 60_000;
const MODELS_RETRY_MS = 30_000;
const RELOAD_TIMEOUT_MS = 30_000;
const HEALTH_TIMEOUT_MS = 60_000;
const HEALTH_INTERVAL_MS = 250;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const timedOut = (e: unknown) => e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
const timeout = () => ({ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

let status: ConfigStatus = { pendingReload: false, pending: [], drifted: [], error: null, reload: { running: false, error: null, at: null } };
let statusLoaded = false;
let models: ModelConfig | null = null;
let modelsAt = 0;
let modelsPoll: Promise<void> | null = null;

const statusListeners = new Set<(s: ConfigStatus) => void>();
const modelListeners = new Set<(m: ModelConfig) => void>();
/** Called with the new status on every change (broker → browsers). */
export const onConfig = (f: (s: ConfigStatus) => void) => (statusListeners.add(f), () => void statusListeners.delete(f));
/** Called with the new model config on every change (broker → browsers). */
export const onModels = (f: (m: ModelConfig) => void) => (modelListeners.add(f), () => void modelListeners.delete(f));
/** Current status; null until the first poll (or reload) produced one. */
export const configStatus = (): ConfigStatus | null => (statusLoaded || status.reload.at || status.reload.running ? status : null);
/** Current model config; null until the first load. */
export const modelConfig = (): ModelConfig | null => models;
/** rocky's default provider ref (agents.rocky.model_provider); null = none set or not loaded. */
export const defaultModel = () => models?.defaultRef ?? null;

const flags = (s: ConfigStatus) => JSON.stringify([s.pendingReload, s.pending, s.drifted]);

/** force: push even when equal (the first poll's result, which browsers don't have yet). */
function setStatus(next: ConfigStatus, force = false) {
  if (!force && JSON.stringify(next) === JSON.stringify(status)) return;
  const prev = status;
  status = next;
  if (flags(prev) !== flags(next))
    console.log(`config: reload pending ${next.pendingReload ? `(${next.pending.join(", ") || "unknown paths"})` : "no"}, drifted: ${next.drifted.map((d) => d.path).join(", ") || "none"}`);
  if (prev.error !== next.error) {
    if (next.error) console.warn(`config: status poll failed: ${next.error}`);
    else if (prev.error) console.log("config: status poll ok again");
  }
  for (const f of statusListeners) f(status);
}

const setReload = (reload: ReloadState) => setStatus({ ...status, reload });

let watchers = 0;
let timer: Timer | undefined;
let polling = false;

/** Number of connected browsers: reload-status + drift are polled (and models kept fresh) only while there is one. */
export function setConfigWatchers(n: number) {
  const was = watchers;
  watchers = n;
  if (n > 0 && was === 0) {
    console.debug(`config: ${n} browser(s) connected, polling status every ${POLL_MS / 1000} s`);
    void pollStatus();
    void refreshModels();
  } else if (n === 0 && was > 0) {
    console.debug("config: no browser connected, status poll stopped");
    clearTimeout(timer);
    timer = undefined;
  }
}

async function pollStatus() {
  clearTimeout(timer);
  if (polling) return; // the running poll schedules the next one
  polling = true;
  let wait = POLL_MS;
  try {
    if (status.reload.running) console.debug("config: status poll skipped, reload running");
    else {
      if (!state.token) throw new Error("no gateway token: no browser paired yet");
      const [s, d] = await Promise.all([
        api<unknown>(state.token, "/api/config/reload-status", timeout()),
        api<unknown>(state.token, "/api/config/drift", timeout()),
      ]);
      const next = { ...status, ...parseConfigStatus(s, d), error: null };
      const first = !statusLoaded;
      const changed = !first && flags(next) !== flags(status);
      statusLoaded = true;
      setStatus(next, first);
      // a config write, sync or reload may have changed the provider profiles or rocky's default
      if (changed) void refreshModels(true);
      else if (Date.now() - modelsAt > MODELS_STALE_MS) void refreshModels();
    }
  } catch (e) {
    if (gatewayDown(e) || timedOut(e)) wait = DOWN_RETRY_MS;
    const first = !statusLoaded;
    statusLoaded = true;
    setStatus({ ...status, error: msg(e) }, first);
  } finally {
    polling = false;
    if (watchers > 0) timer = setTimeout(pollStatus, wait);
  }
}

function setModels(next: ModelConfig) {
  const prev = models;
  models = next;
  if (JSON.stringify(prev) === JSON.stringify(next)) return;
  if (prev?.defaultRef !== next.defaultRef) console.log(`config: ${AGENT}'s default provider: ${next.defaultRef ?? "none"}`);
  if (JSON.stringify(prev?.options ?? []) !== JSON.stringify(next.options)) console.log(`config: ${next.options.length} provider profile(s): ${next.options.map((o) => o.ref).join(", ")}`);
  if (prev?.error !== next.error) {
    if (next.error) console.error(`config: provider profiles / default model: ${next.error}`);
    else if (prev?.error) console.log("config: provider profiles loaded again");
  }
  for (const f of modelListeners) f(next);
}

async function loadModels(token: string) {
  modelsAt = Date.now();
  try {
    const [list, current] = await Promise.all([
      api<unknown>(token, "/api/config/list?prefix=providers.models", timeout()),
      api<unknown>(token, `/api/config/prop?path=agents.${AGENT}.model_provider`, timeout()),
    ]);
    setModels({ ...parseModelConfig(list, current), error: null });
  } catch (e) {
    setModels({ ...(models ?? { options: [], defaultRef: null, ttls: {} }), error: msg(e) });
  }
}

/** Provider profiles + rocky's default, reloaded when older than 5 min (failed: 30 s) or forced. Never throws. */
export async function refreshModels(force = false): Promise<void> {
  if (modelsPoll) {
    await modelsPoll;
    if (!force) return;
  }
  const stale = models?.error ? MODELS_RETRY_MS : MODELS_STALE_MS;
  if (!force && models && Date.now() - modelsAt < stale) return;
  if (!state.token) return console.debug("config: models not loaded, no gateway token yet");
  modelsPoll ??= loadModels(state.token).finally(() => (modelsPoll = null));
  return modelsPoll;
}

async function waitHealthy() {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  for (;;) {
    await Bun.sleep(HEALTH_INTERVAL_MS);
    let last: string;
    try {
      const h = await fetch(`${GATEWAY}/health`, { signal: AbortSignal.timeout(2_000) });
      if (h.ok) return;
      last = `${h.status} ${(await h.text()).slice(0, 200)}`;
    } catch (e) {
      last = `unreachable (${msg(e)})`;
    }
    if (Date.now() >= deadline) throw new Error(`gateway not healthy ${HEALTH_TIMEOUT_MS / 1000} s after reload: /health ${last}`);
  }
}

let reloading: Promise<void> | null = null;

/** Gateway reload (POST /admin/reload, then waits for /health). The gateway takes /admin/reload only from loopback
 * (allow_remote_admin is off): callers check the pairing token first. A reload while one runs joins it. Throws the real
 * error (status + body, or the /health timeout). */
export function reload(who: string): Promise<void> {
  if (reloading) {
    console.debug(`config: reload by ${who} joins the running one`);
    return reloading;
  }
  return (reloading = (async () => {
    console.log(`config: gateway reload requested by ${who}`);
    const started = Date.now();
    setReload({ running: true, error: null, at: status.reload.at });
    try {
      const res = await fetch(`${GATEWAY}/admin/reload`, { method: "POST", signal: AbortSignal.timeout(RELOAD_TIMEOUT_MS) }).catch((e) => {
        throw new Error(`POST /admin/reload: ${msg(e)}`);
      });
      if (!res.ok) throw new Error(`POST /admin/reload: ${res.status} ${(await res.text()).slice(0, 300)}`);
      console.debug(`config: /admin/reload answered ${res.status}, waiting for /health`);
      await waitHealthy();
      console.log(`config: gateway reloaded, healthy after ${Date.now() - started} ms`);
      setReload({ running: false, error: null, at: new Date().toISOString() });
    } catch (e) {
      console.error(`config: gateway reload failed after ${Date.now() - started} ms: ${msg(e)}`);
      setReload({ running: false, error: msg(e), at: new Date().toISOString() });
      throw e;
    } finally {
      reloading = null;
      void pollStatus();
      void refreshModels(true);
    }
  })());
}
