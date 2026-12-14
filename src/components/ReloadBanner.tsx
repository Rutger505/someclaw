import { RefreshCw, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ClientMsg, Delivered } from "../../shared/protocol";
import { useTransient } from "../lib/autodismiss";
import { useConfigStatus } from "../lib/pushed";
import { reloadBanner } from "../lib/reloadstatus";

type Deliver = (m: ClientMsg & Delivered, quiet?: boolean, onAck?: () => void) => Promise<void>;

/**
 * Same signals as the official dashboard's ReloadBanner: config writes that only apply after a gateway reload
 * (pending_reload), and config.toml on disk differing from what the daemon loaded (drift, e.g. after a sync). The
 * server polls them and pushes `config` (shared/config.ts); the button sends `reload` over the broker socket.
 * busy: someclaw has turns running; a reload restarts the gateway, so the button waits.
 */
export function ReloadBanner({ busy, deliver }: { busy: boolean; deliver: Deliver }) {
  const config = useConfigStatus();
  const [dismissed, setDismissed] = useState<string | null>(null);
  /** This page's reload: sent, acked (server waits for the gateway's /health), or none. */
  const [mine, setMine] = useState<"sent" | "acked" | null>(null);
  const [reloadError, setReloadError] = useTransient<string>("reload");

  // Reloads started elsewhere (other browser, POST /someclaw/reload) that failed: show their error too. The one in the
  // first config of this page is old news.
  const seenAt = useRef<string | null | undefined>(undefined);
  const last = config?.reload;
  useEffect(() => {
    if (!last) return;
    if (seenAt.current !== undefined && last.at !== seenAt.current && last.error) setReloadError(last.error);
    seenAt.current = last.at;
  }, [last?.at, last?.error]);

  const run = () => {
    setMine("sent");
    setReloadError(null);
    console.info("reload: asking the server to reload the gateway");
    deliver({ type: "reload" }, true, () => setMine("acked")).then(
      () => console.info("reload: gateway healthy again"),
      (e: Error) => {
        console.warn("reload: failed:", e.message);
        setReloadError(e.message);
      },
    ).finally(() => setMine(null));
  };

  const running = !!mine || !!config?.reload.running;
  const banner = reloadBanner(config);
  const sig = `${banner?.sig ?? ""}|${reloadError ?? ""}`;
  if ((!banner && !reloadError && !running) || dismissed === sig) return null;
  const shown = banner?.shown ?? [];
  const label = mine === "sent" ? "Sending…" : running ? "Reloading…" : "Reload gateway";

  return (
    <div className="flex shrink-0 items-start gap-2.5 border-b border-warn/25 bg-warn/[0.06] px-4 py-2.5 text-sm">
      <TriangleAlert size={16} className="mt-0.5 shrink-0 text-warn" />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-fg">{banner?.text ?? (running ? "Reloading the gateway, waiting for /health" : "Gateway reload failed")}</p>
        {shown.length > 0 && (
          <p className="font-mono text-xs break-words text-fg-2">
            {shown.slice(0, 4).join(" · ")}
            {shown.length > 4 && ` · +${shown.length - 4} more`}
          </p>
        )}
        {reloadError && <p className="font-mono text-xs break-words text-err">{reloadError}</p>}
        {config?.error && <p className="font-mono text-xs break-words text-err">{config.error}</p>}
      </div>
      <button
        onClick={run}
        disabled={busy || running}
        title={busy ? "A turn is running: reloading restarts the gateway. Wait until it's done." : "POST /admin/reload"}
        className="flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-elevated px-2.5 text-xs text-fg ring-1 ring-line-strong transition-colors hover:bg-warn/15 hover:ring-warn/40 disabled:opacity-50 disabled:hover:bg-elevated disabled:hover:ring-line-strong"
      >
        <RefreshCw size={13} className={running ? "animate-spin" : ""} />
        {label}
      </button>
      <button onClick={() => setDismissed(sig)} title="Dismiss until something else changes" className="-mr-1 grid size-7 shrink-0 place-items-center rounded text-muted hover:bg-line-strong hover:text-fg">
        <X size={14} />
      </button>
    </div>
  );
}
