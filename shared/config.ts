// Gateway config state the server pushes over /someclaw/ws (server/config.ts polls the gateway, the browser never calls
// /api/config/* itself): what needs a gateway reload, and the provider profiles the model picker offers.
import type { ModelOption } from "./protocol";

/** Same signals as the official dashboard's reload banner. */
export type ConfigStatus = {
  /** Config writes that only apply after a gateway reload (reload-status pending_reload). */
  pendingReload: boolean;
  /** Their paths (records queued_for_reload); empty with pendingReload on gateways without records. */
  pending: string[];
  /** config.toml on disk differs from what the daemon loaded (e.g. after a sync). */
  drifted: { path: string; secret: boolean }[];
  /** Last poll's failure (gateway down mid-reload, ...); the fields above are then from the poll before. */
  error: string | null;
  /** Gateway reload triggered from someclaw (client `reload`, POST /someclaw/reload). */
  reload: ReloadState;
};

/** running: reload sent, waiting for the gateway's /health. error: last reload's failure (null = ok or none yet);
 * at: when the last one finished (ISO). */
export type ReloadState = { running: boolean; error: string | null; at: string | null };

/** Provider profiles (providers.models.<family>.<alias>) + rocky's default ref + cache TTLs. */
export type ModelConfig = {
  options: ModelOption[];
  /** agents.rocky.model_provider; null = none set. */
  defaultRef: string | null;
  /** cache_ttl per provider ref, raw ("1h", "<unset>"). */
  ttls: Record<string, unknown>;
  /** Last load's failure; options/defaultRef are then from the load before (empty before the first success). */
  error: string | null;
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

/** GET /api/config/reload-status + /api/config/drift bodies → pending + drifted. */
export function parseConfigStatus(status: unknown, drift: unknown): Pick<ConfigStatus, "pendingReload" | "pending" | "drifted"> {
  const s = obj(status);
  const records = Array.isArray(obj(s.application).records) ? (obj(s.application).records as unknown[]) : [];
  const pending = records
    .map(obj)
    .filter((r) => r.outcome === "queued_for_reload")
    .map((r) => (Array.isArray(r.path) ? r.path.map(String).join(".") : String(r.path ?? "?")));
  const pendingReload = s.pending_reload === true;
  const d = obj(drift).drifted;
  return {
    pendingReload,
    pending: pendingReload ? [...new Set(pending)] : [],
    drifted: (Array.isArray(d) ? d : []).map(obj).map((x) => ({ path: String(x.path ?? "?"), secret: x.secret === true })),
  };
}

/** GET /api/config/list?prefix=providers.models entries + agents.<agent>.model_provider value → ModelConfig (no error). */
export function parseModelConfig(list: unknown, current: unknown): Omit<ModelConfig, "error"> {
  const entries = obj(list).entries;
  const options: ModelOption[] = [];
  const ttls: Record<string, unknown> = {};
  for (const e of (Array.isArray(entries) ? entries : []).map(obj)) {
    const m = /^providers\.models\.([^.]+)\.([^.]+)\.(model|cache_ttl)$/.exec(String(e.path ?? ""));
    if (!m) continue;
    if (m[3] === "cache_ttl") ttls[`${m[1]}.${m[2]}`] = e.value;
    else options.push({ ref: `${m[1]}.${m[2]}`, family: m[1]!, alias: m[2]!, model: typeof e.value === "string" ? e.value : "" });
  }
  options.sort((a, b) => a.family.localeCompare(b.family) || a.model.localeCompare(b.model) || a.alias.localeCompare(b.alias));
  const v = obj(current).value;
  return { options, defaultRef: typeof v === "string" && v ? v : null, ttls };
}
