// Server-wide state the broker pushes over /someclaw/ws (build version, gateway config status, model profiles): set by
// useBroker (src/lib/broker.ts), read anywhere with the hooks below. Models are cached in IndexedDB so the picker and the
// prompt-cache hint have them on page load before the socket delivers.
import { useSyncExternalStore } from "react";
import type { ConfigStatus, ModelConfig } from "../../shared/config";
import { cacheGet, cachePut } from "./cache";

function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(v: T) {
      value = v;
      for (const f of listeners) f();
    },
    subscribe(f: () => void) {
      listeners.add(f);
      return () => void listeners.delete(f);
    },
  };
}

/** Latest build version from hello/version ("none" = the server had no dist/ yet: ignored). */
export const versionStore = store<string | null>(null);
/** null until the server's first config poll came back (no banner until then). */
export const configStore = store<ConfigStatus | null>(null);
/** stale: the IndexedDB copy, the broker's hasn't arrived yet. */
export const modelsStore = store<(ModelConfig & { stale?: true }) | null>(null);

const MODELS_KEY = "models";
void cacheGet<ModelConfig>(MODELS_KEY).then((m) => m && !modelsStore.get() && modelsStore.set({ ...m, stale: true }));

export function modelsPushed(m: ModelConfig) {
  if (m.error) console.warn(`models: server could not load provider profiles: ${m.error}`);
  else console.debug(`models: ${m.options.length} profile(s), default ${m.defaultRef ?? "none"}`);
  modelsStore.set(m);
  if (!m.error || m.options.length) void cachePut(MODELS_KEY, m);
}

export const useServerVersion = () => useSyncExternalStore(versionStore.subscribe, versionStore.get);
export const useConfigStatus = () => useSyncExternalStore(configStore.subscribe, configStore.get);
export const useModels = () => useSyncExternalStore(modelsStore.subscribe, modelsStore.get);
