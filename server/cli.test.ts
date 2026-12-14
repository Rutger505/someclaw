import { afterAll, expect, test } from "bun:test";
import { gatewayPath, isCliPath, relay } from "./cli";

test("gatewayPath maps only the allowlisted routes", () => {
  expect(gatewayPath("/someclaw/sessions")).toBe("/api/sessions");
  expect(gatewayPath("/someclaw/sessions/running")).toBe("/api/sessions/running");
  expect(gatewayPath("/someclaw/sessions/0b1c-2d/messages")).toBe("/api/sessions/0b1c-2d/messages");
  expect(gatewayPath("/someclaw/sessions/whatsapp_default_1_lid__316")).toBeNull();
  expect(gatewayPath("/someclaw/sessions/x/messages/extra")).toBeNull();
  expect(gatewayPath("/someclaw/sessions/x/outbox")).toBeNull();
  expect(gatewayPath("/someclaw/sessions/")).toBeNull();
});

test("gatewayPath rejects ids that could leave the session path", () => {
  for (const id of ["..", ".", "%2e%2e", "a%2Fb", "a%2fb", "a%5Cb", "%", "a b", "a%3Fx", "x".repeat(201)])
    expect(gatewayPath(`/someclaw/sessions/${id}/messages`)).toBe("bad-id");
  expect(gatewayPath("/someclaw/sessions/gw_abc%3A1/messages")).toBe("/api/sessions/gw_abc%3A1/messages");
});

test("isCliPath", () => {
  expect(isCliPath("/someclaw/sessions")).toBe(true);
  expect(isCliPath("/someclaw/sessions/running")).toBe(true);
  expect(isCliPath("/someclaw/sessionsx")).toBe(false);
  expect(isCliPath("/someclaw/send")).toBe(false);
});

// Fake gateway: echoes what it got, 404 with a JSON error for unknown sessions.
const seen: { path: string; auth: string | null }[] = [];
const gw = Bun.serve({
  port: 0,
  fetch(req) {
    const u = new URL(req.url);
    seen.push({ path: u.pathname + u.search, auth: req.headers.get("authorization") });
    if (u.pathname === "/api/sessions/missing/messages") return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({ path: u.pathname, search: u.search });
  },
});
afterAll(() => gw.stop(true));
const base = `http://127.0.0.1:${gw.port}`;
const call = (p: string) => relay(new URL(`http://someclaw${p}`), "tok", base);

test("relay passes path, query string and the CLI's token through", async () => {
  const res = await call("/someclaw/sessions/abc/messages?limit=5&offset=2");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ path: "/api/sessions/abc/messages", search: "?limit=5&offset=2" });
  expect(seen.at(-1)).toEqual({ path: "/api/sessions/abc/messages?limit=5&offset=2", auth: "Bearer tok" });
  expect(await (await call("/someclaw/sessions?agent=rocky")).json()).toEqual({ path: "/api/sessions", search: "?agent=rocky" });
  expect(await (await call("/someclaw/sessions/running")).json()).toEqual({ path: "/api/sessions/running", search: "" });
});

test("relay keeps gateway error status + body", async () => {
  const res = await call("/someclaw/sessions/missing/messages");
  expect(res.status).toBe(404);
  expect(await res.text()).toBe('{"error":"not_found"}');
});

test("relay refuses without calling the gateway", async () => {
  const n = seen.length;
  expect((await call("/someclaw/sessions/x/outbox")).status).toBe(404);
  expect((await call("/someclaw/sessions/..%2Fstatus/messages")).status).toBe(400);
  expect(seen.length).toBe(n);
});

test("relay: unreachable gateway = 502", async () => {
  const res = await relay(new URL("http://someclaw/someclaw/sessions"), "tok", "http://127.0.0.1:1");
  expect(res.status).toBe(502);
});
