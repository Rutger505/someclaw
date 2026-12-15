// Read-only session routes for dev-env bin/someclaw-thread (list/show/wait). CLI-only: browsers get everything over
// /someclaw/ws. Pure pass-through of a fixed allowlist of gateway GETs with the CLI's own pairing token (checked in
// server.ts like /someclaw/send): status codes and bodies (gateway errors included) come back unchanged. Claude-engine
// threads (not gateway sessions) come from the broker (`local`) in the gateway's shapes: merged into the session lists,
// their messages answered here.
import { GATEWAY } from "./gateway";

const PREFIX = "/someclaw/sessions";
/** Session ids: uuids, `gw_…`, channel keys (`whatsapp_default_…`). No `/`, `%` or dot-only segments. */
const ID = /^[A-Za-z0-9_.:@+-]{1,200}$/;

/** Gateway path for an allowed CLI path, `null` = not ours (404), `"bad-id"` = invalid session id (400). */
export function gatewayPath(pathname: string): string | null | "bad-id" {
  if (pathname === PREFIX) return "/api/sessions";
  if (pathname === `${PREFIX}/running`) return "/api/sessions/running";
  const m = pathname.match(/^\/someclaw\/sessions\/([^/]+)\/messages$/);
  if (!m) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[1]!);
  } catch {
    return "bad-id";
  }
  if (!ID.test(id) || /^\.+$/.test(id)) return "bad-id";
  return `/api/sessions/${encodeURIComponent(id)}/messages`;
}

/** Claude-engine threads in the gateway's shapes (broker.claudeCli). */
export type Local = { sessions(): object[]; running(): object[]; messages(id: string): object | null };

/** Relays an allowed GET (caller checked method + token). `base`: gateway URL (tests). */
export async function relay(url: URL, token: string, base = GATEWAY, local?: Local): Promise<Response> {
  const path = gatewayPath(url.pathname);
  if (path === null) {
    console.debug(`cli: GET ${url.pathname} refused (not an allowed session route)`);
    return new Response("not found\n", { status: 404 });
  }
  if (path === "bad-id") {
    console.debug(`cli: GET ${url.pathname} refused (invalid session id)`);
    return Response.json({ error: "invalid session id" }, { status: 400 });
  }
  if (local && path.endsWith("/messages")) {
    const own = local.messages(decodeURIComponent(path.split("/")[3]!));
    if (own) {
      console.debug(`cli: GET ${path}: claude thread, answered from someclaw's store`);
      return Response.json(own);
    }
  }
  const merge = local && (path === "/api/sessions" ? local.sessions : path === "/api/sessions/running" ? local.running : null);
  try {
    const res = await fetch(base + path + url.search, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    (res.ok ? console.debug : console.warn)(`cli: GET ${path}${url.search ? " (with query)" : ""}: gateway answered ${res.status}`);
    if (merge && res.ok) {
      const body = (await res.json()) as { sessions?: object[] };
      const own = merge();
      return Response.json({ ...body, sessions: [...(body.sessions ?? []), ...own] });
    }
    return new Response(res.body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "text/plain" } });
  } catch (e) {
    console.warn(`cli: GET ${path}: gateway unreachable: ${(e as Error).message}`);
    return new Response(`gateway unreachable: ${(e as Error).message}`, { status: 502 });
  }
}

export const isCliPath = (pathname: string) => pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
