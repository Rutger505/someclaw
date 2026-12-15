// Serves the built UI (dist/), runs the conversation broker on /someclaw/ws (server/broker.ts: the browser's only
// persistent connection, it pushes everything) and relays the one gateway call a browser makes before it has a token
// (POST /api/pair; the gateway has no CORS). Everything else of the gateway is the broker's.
import { readdirSync, watch } from "node:fs";
import { archive, archivedThreads, authorize, claudeCli, post, rejected, setVersion, websocket, type Client } from "./server/broker";
import { closeAll } from "./server/claude";
import { GATEWAY } from "./server/gateway";
import { reload } from "./server/config";
import { download, upload } from "./server/uploads";
import { issue, setIssueState, todos } from "./server/todos";
import { flush } from "./server/state";
import * as pairing from "./server/pairing";
import * as cli from "./server/cli";

const PORT = Number(process.env.PORT ?? 42618);
const DIST = `${import.meta.dir}/dist`;
const PUBLIC = new Set(readdirSync(`${import.meta.dir}/public`));

// The version is the hash of dist/index.html: it references the content-hashed bundles, so it changes with any UI change.
// The broker sends it in `hello` on every (re)connect and pushes `version` when it changes; open pages reload (when idle).
const hashIndex = async () => Bun.hash(await Bun.file(`${DIST}/index.html`).text()).toString(36);
let version = await hashIndex().catch((e) => {
  console.warn(`version: no dist/index.html yet (${(e as Error).message})`);
  return "none";
});
setVersion(version);
let debounce: Timer | undefined;
// Watch the repo dir, not dist/: build.ts swaps dist/ in by rename.
watch(import.meta.dir, (_, file) => {
  if (file !== "dist") return;
  clearTimeout(debounce);
  debounce = setTimeout(async () => {
    const v = await hashIndex().catch(() => version);
    if (v === version) return;
    version = v;
    setVersion(v);
  }, 150);
});
// Restart (deploy): exit right away, but keep the state save that's still in its debounce.
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { flush(); closeAll(sig); process.exit(0); });

const bearer = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";

Bun.serve<Client, never>({
  port: PORT,
  hostname: "0.0.0.0",

  async fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname === "/someclaw/ws") {
      const token = url.searchParams.get("token");
      const ua = req.headers.get("user-agent") ?? "?";
      const auth = await authorize(token);
      // Can't ask the gateway (restarting) about a token the broker doesn't know: no upgrade, the browser retries.
      if (auth === "unreachable") {
        console.warn("ws: gateway unreachable, can't check an unknown token: 503");
        return new Response("gateway unreachable: can't check the token, retry", { status: 503 });
      }
      // A rejected token is upgraded anyway: browsers can't read the upgrade's status, the close code (WS_UNAUTHORIZED) they can.
      const data: Client = auth === "valid" ? { token: token!, sub: null, ua } : rejected(ua);
      if (server.upgrade(req, { data })) return;
      if (auth === "invalid") return new Response("unauthorized: pair again", { status: 401 });
      return new Response("expected websocket", { status: 400 });
    }

    // Pairing: the browser has no token yet, so it can't use the broker socket. The only gateway call relayed.
    if (url.pathname === "/api/pair" && req.method === "POST") {
      const headers = new Headers(req.headers); // X-Forwarded-For etc. as before (the gateway rate-limits pairing)
      for (const h of ["host", "cookie", "authorization"]) headers.delete(h);
      try {
        const res = await fetch(`${GATEWAY}/api/pair`, { method: "POST", headers, body: await req.arrayBuffer(), signal: AbortSignal.timeout(15_000) });
        (res.ok ? console.log : console.warn)(`pair: gateway answered ${res.status}`);
        return new Response(res.body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "text/plain" } });
      } catch (e) {
        console.error(`pair: gateway unreachable: ${(e as Error).message}`);
        return new Response(`gateway unreachable: ${(e as Error).message}`, { status: 502 });
      }
    }
    if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
      console.debug(`proxy: ${req.method} ${url.pathname} refused (only POST /api/pair is relayed)`);
      return new Response("not found: the browser only talks to the gateway through /someclaw/ws", { status: 404 });
    }

    // Gateway reload (server/config.ts), for scripts; browsers send `reload` over the ws. Waits until the gateway is
    // healthy again: 200 ok, else 502 with the real error. The gateway takes /admin/reload only from loopback
    // (allow_remote_admin is off), so the pairing token is checked here first.
    if (url.pathname === "/someclaw/reload" && req.method === "POST") {
      if ((await authorize(bearer(req))) !== "valid") return new Response("unauthorized: pair again", { status: 401 });
      server.timeout(req, 120);
      try {
        await reload("POST /someclaw/reload");
        return new Response("ok\n");
      } catch (e) {
        return new Response(`${(e as Error).message}\n`, { status: 502 });
      }
    }

    // Handoffs from Claude Code or rocky himself (dev-env bin/someclaw-thread send), with that machine's own pairing token (kept like a browser's).
    if (url.pathname === "/someclaw/send" && req.method === "POST") {
      if ((await authorize(bearer(req))) !== "valid") return new Response("unauthorized: pair again", { status: 401 });
      const body = (await req.json().catch(() => null)) as { to?: unknown; text?: unknown } | null;
      if (typeof body?.text !== "string" || (body.to !== null && typeof body.to !== "string"))
        return Response.json({ error: 'expected {"to": "<id>" | null, "text": "..."}' }, { status: 400 });
      const r = await post(body.to, body.text);
      return "error" in r ? Response.json({ error: r.error }, { status: r.status }) : Response.json(r);
    }

    // Archive state for dev-env bin/someclaw-thread (list hides archived threads, archive/unarchive), same token as send.
    if (url.pathname === "/someclaw/archive" && (req.method === "GET" || req.method === "POST")) {
      if ((await authorize(bearer(req))) !== "valid") return new Response("unauthorized: pair again", { status: 401 });
      if (req.method === "GET") return Response.json(archivedThreads());
      const body = (await req.json().catch(() => null)) as { id?: unknown; archived?: unknown } | null;
      if (typeof body?.id !== "string" || typeof body.archived !== "boolean")
        return Response.json({ error: 'expected {"id": "<id>", "archived": true | false}' }, { status: 400 });
      const r = await archive(body.id, body.archived, req.headers.get("user-agent") ?? "?");
      return "error" in r ? Response.json({ error: r.error }, { status: r.status }) : Response.json(r);
    }

    // Read-only session routes for dev-env bin/someclaw-thread list/show/wait (server/cli.ts), same token as send.
    if (cli.isCliPath(url.pathname)) {
      if (req.method !== "GET") return new Response("method not allowed\n", { status: 405 });
      if ((await authorize(bearer(req))) !== "valid") return new Response("unauthorized: pair again", { status: 401 });
      return cli.relay(url, bearer(req), undefined, claudeCli);
    }

    if (url.pathname === "/someclaw/upload" && req.method === "POST") return upload(req);
    if (url.pathname === "/someclaw/upload" && req.method === "GET") return download(req);
    if (url.pathname === "/someclaw/todos" && req.method === "GET") return todos(req);
    if (url.pathname === "/someclaw/todos/issue" && req.method === "GET") return issue(req);
    if (url.pathname === "/someclaw/todos/issue" && req.method === "POST") return setIssueState(req);

    // Pairing by approval (server/pairing.ts): request + poll from the browser, list/approve/deny from bin/pair.
    if (url.pathname === "/someclaw/pair/request" && req.method === "POST") {
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || server.requestIP(req)?.address || "?";
      return pairing.create(ip, req.headers.get("user-agent") ?? "?");
    }
    if (url.pathname.startsWith("/someclaw/pair/request/") && req.method === "GET") {
      return pairing.poll(url.pathname.slice("/someclaw/pair/request/".length));
    }
    if (url.pathname.startsWith("/someclaw/pair/admin/")) {
      if (!pairing.isLocal(server.requestIP(req)?.address, req)) return new Response("loopback only\n", { status: 403 });
      const [action, code] = url.pathname.slice("/someclaw/pair/admin/".length).split("/");
      if ((action === "list") !== (req.method === "GET")) return new Response("method not allowed\n", { status: 405 });
      return pairing.admin(action!, code);
    }

    if (url.pathname === "/someclaw/version") {
      return new Response(version, { headers: { "cache-control": "no-store" } });
    }

    // Static: index.html and public/ files (manifest, icons) must revalidate, bundles are content-hashed and immutable.
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    if (!path.includes("..")) {
      const file = Bun.file(DIST + path);
      if (await file.exists()) {
        // The page's own version, hashed from exactly what's served (same as hashIndex): a deploy between page load and
        // the first socket connect is then still noticed. Injected here, not in dist/, or it would change the hash.
        if (path === "/index.html") {
          const html = await file.text();
          const v = Bun.hash(html).toString(36);
          return new Response(html.replace("<head>", `<head>\n<meta name="someclaw-version" content="${v}">`), {
            headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-cache" },
          });
        }
        const cache = path === "/index.html" || PUBLIC.has(path.slice(1)) ? "no-cache" : "public, max-age=31536000, immutable";
        return new Response(file, { headers: { "cache-control": cache } });
      }
    }
    return new Response("not found", { status: 404 });
  },

  websocket,
});

console.log(`someclaw on http://0.0.0.0:${PORT} -> ${GATEWAY}`);
