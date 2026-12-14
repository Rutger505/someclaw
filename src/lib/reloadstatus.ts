// Reload banner content (src/components/ReloadBanner.tsx) from the pushed gateway config status (shared/config.ts).
import type { ConfigStatus } from "../../shared/config";

export type Banner = { text: string; shown: string[]; sig: string } | null;

/** Pending + drifted paths as the banner lists them; null = nothing to reload. pendingReload without paths (older
 * gateways, no records): "(unknown paths)". */
export function reloadBanner(c: Pick<ConfigStatus, "pendingReload" | "pending" | "drifted"> | null): Banner {
  if (!c) return null;
  const pending = c.pendingReload ? (c.pending.length ? c.pending : ["(unknown paths)"]) : [];
  const drifted = c.drifted.map((d) => d.path + (d.secret ? " (secret)" : ""));
  if (!pending.length && !drifted.length) return null;
  const text =
    pending.length && drifted.length
      ? "Config changed and config.toml differs from the running daemon: reload the gateway to apply"
      : pending.length
        ? "Config changed: reload the gateway to apply"
        : "config.toml differs from what the daemon loaded: reload the gateway to apply";
  return { text, shown: [...pending, ...drifted.map((d) => `${d} (on disk)`)], sig: `${pending.join(",")}|${drifted.join(",")}` };
}
