// Gateway REST + /ws/chat helpers. The token is whatever a browser paired with; the broker keeps the latest valid one.
export const GATEWAY = (process.env.ZEROCLAW_GATEWAY ?? "http://127.0.0.1:42617").replace(/\/+$/, "");
export const AGENT = "rocky";

export class GatewayError extends Error {
  /** body: raw response body (may be JSON `{error}`). */
  constructor(public status: number, message: string, public body = "") { super(message); }
}

/** Gateway not answering (restarting): connection refused/reset, or its 503 while it reloads. Worth a fast retry. */
export const gatewayDown = (e: unknown) =>
  e instanceof GatewayError ? e.status === 503 : typeof (e as { code?: unknown })?.code === "string";

export async function api<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(GATEWAY + path, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...init.headers },
    signal: init.signal ?? AbortSignal.timeout(15_000),
  });
  const body = await res.text();
  if (!res.ok) throw new GatewayError(res.status, `${init.method ?? "GET"} ${path}: ${res.status} ${body.slice(0, 300)}`, body);
  return (body ? JSON.parse(body) : null) as T;
}

/** Readable error for a failed truncate (zeroclaw-patches 0011): status + gateway error code stay in the text. */
export function truncateError(status: number, body: string, keep: number, seen: number): string {
  let code = body.trim();
  try {
    code = String((JSON.parse(body) as { error?: unknown }).error ?? code);
  } catch {}
  const tag = `(${status} ${code.slice(0, 200)})`;
  if (status === 409 && code === "turn_running") return `a turn is running, stop it first ${tag}`;
  if (status === 409 && code === "history_changed") return `history changed meanwhile (${seen} messages shown): reload and retry ${tag}`;
  if (status === 400) return `bad reset point: keep ${keep} of ${seen} ${tag}`;
  if (status === 404) return `session not found ${tag}`;
  if (status === 501) return `the gateway's session backend can't truncate ${tag}`;
  return `truncate failed ${tag}`;
}

/** Reset to here: keeps the first `keep` messages of session `id` (plain or gw_ id, the gateway resolves both).
 * `seen`: history length the user saw, the gateway refuses (409 history_changed) when the transcript moved meanwhile.
 * Returns how many messages were deleted. */
export async function truncateSession(token: string, id: string, keep: number, seen: number): Promise<number> {
  try {
    const r = await api<{ kept: number; deleted?: number }>(token, `/api/sessions/${encodeURIComponent(id)}/truncate`, {
      method: "POST",
      body: JSON.stringify({ keep, expected_len: seen }),
    });
    return r?.deleted ?? seen - keep;
  } catch (e) {
    if (e instanceof GatewayError) throw new Error(truncateError(e.status, e.body, keep, seen));
    throw e;
  }
}

export async function tokenValid(token: string) {
  const res = await fetch(`${GATEWAY}/api/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
  return res.status !== 401;
}

/** Pairing token check that tells a rejected token (401) from a gateway that can't answer (down, 5xx, timeout). */
export async function checkToken(token: string): Promise<"valid" | "invalid" | "unreachable"> {
  try {
    const res = await fetch(`${GATEWAY}/api/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
    if (res.status === 401) return "invalid";
    return res.ok ? "valid" : "unreachable";
  } catch {
    return "unreachable";
  }
}

/** model: provider ref for this session (model_provider query param); omitted = the agent's configured default. */
export function chatSocket(token: string, sessionId: string, { model, agent = AGENT }: { model?: string; agent?: string } = {}) {
  const q = new URLSearchParams({ session_id: sessionId, agent }); // token as subprotocol: kept out of URLs/logs
  if (model) q.set("model_provider", model);
  return new WebSocket(`${GATEWAY.replace(/^http/, "ws")}/ws/chat?${q}`, ["zeroclaw.v1", `bearer.${token}`]);
}

export type GatewaySession = {
  session_id: string;
  agent_alias: string | null;
  channel_id: string | null;
  name?: string | null;
  created_at: string;
  last_activity: string;
  message_count: number;
};
