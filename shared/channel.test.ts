import { expect, test } from "bun:test";
import { applySteer, carriedSteers, holdForSession, inRecentHistory, keptChannels, missingAfterReplay, OPEN_REFUSALS, outboxReady, reconnectDelay, refusalText, releaseWait, SEND_REFUSALS, sessionUnknown, shown } from "./channel";

test("reconnect backoff doubles up to the cap, refused waits long", () => {
  expect([0, 1, 2, 3].map((a) => reconnectDelay(a, false))).toEqual([500, 1000, 2000, 4000]);
  expect(reconnectDelay(20, false)).toBe(15_000);
  expect(reconnectDelay(0, true)).toBe(5 * 60_000);
});

test("refusal codes: send vs socket", () => {
  expect(SEND_REFUSALS.has("CHANNEL_BUSY")).toBe(true);
  expect(OPEN_REFUSALS.has("CHANNEL_SESSION_FORBIDDEN")).toBe(true);
  expect(SEND_REFUSALS.has("CHANNEL_SESSION_FORBIDDEN")).toBe(false);
  expect(refusalText({ code: "CHANNEL_BUSY", message: "queue full" })).toBe("CHANNEL_BUSY: queue full");
  expect(refusalText({ code: "CHANNELS_NOT_RUNNING" })).toBe("CHANNELS_NOT_RUNNING");
});

test("kept channels: recent first, capped, viewed old ones too, gateway sessions never", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const s = (id: string, ch: string | null, at: string) => ({ session_id: id, channel_id: ch, last_activity: at });
  const sessions = [
    s("gw", null, "2026-11-30T11:00:00Z"),
    s("a", "whatsapp.default", "2026-11-29T10:00:00.123456789Z"),
    s("b", "whatsapp.default", "2026-11-30T10:00:00Z"),
    s("c", "whatsapp.default", "2026-11-28T10:00:00Z"),
    s("d", "whatsapp.default", "2026-11-27T10:00:00Z"),
    s("old", "whatsapp.default", "2026-10-01T10:00:00Z"),
  ];
  expect(keptChannels(sessions, new Set(), now)).toEqual(["b", "a", "c"]);
  expect(keptChannels(sessions, new Set(["old", "gw", "b"]), now)).toEqual(["old", "b", "a", "c"]);
});

const T = "2026-12-05T18:00:00.000Z";
const steer = (id: string, origin = "channel", content = "hi") => ({ type: "steer", message_id: id, content, origin });
const queued = (id: string, origin = "channel", content = "hi") => ({ ...steer(id, origin, content), type: "steer_queued", next_turn: true });

test("steer frame: recorded once per message_id", () => {
  const turn: { type: string; [k: string]: unknown }[] = [{ type: "chunk", content: "x" }];
  const r = applySteer(turn, steer("wa-1"), T);
  expect(r).toEqual({ event: { type: "user", content: "hi", steer: true, message_id: "wa-1", origin: "channel", time: T }, changed: false });
  turn.push(r.event!);
  // replayed again (attach) or a second copy: skipped
  expect(applySteer(turn, steer("wa-1"), T)).toEqual({ event: null, changed: false });
  expect(shown(turn, "wa-1")).toBe(true);
  expect(shown(turn, "")).toBe(false);
});

test("web steer shown at accepted: its frame is skipped", () => {
  const turn = [{ type: "user", content: "hi", steer: true, message_id: "zcweb-1", origin: "web" }];
  expect(applySteer(turn, steer("zcweb-1", "web"), T)).toEqual({ event: null, changed: false });
});

test("steer_queued marks the shown steer, or records it as next turn", () => {
  const turn: { type: string; [k: string]: unknown }[] = [{ type: "user", content: "hi", steer: true, message_id: "zcweb-1" }];
  expect(applySteer(turn, queued("zcweb-1", "web"), T)).toEqual({ event: null, changed: true });
  expect(turn[0]!.next_turn).toBe(true);
  expect(applySteer(turn, queued("zcweb-1", "web"), T)).toEqual({ event: null, changed: false });
  const r = applySteer([], queued("wa-2"), T);
  expect(r.event).toMatchObject({ type: "user", steer: true, next_turn: true, message_id: "wa-2" });
});

test("carried steer gives way to the new turn's frame", () => {
  const turn = [{ type: "user", content: "hi", steer: true, next_turn: true, message_id: "wa-3", carried: true }];
  const r = applySteer(turn, steer("wa-3"), T);
  expect(turn).toEqual([]);
  expect(r.changed).toBe(true);
  expect(r.event).toMatchObject({ message_id: "wa-3", steer: true });
  expect(r.event!.next_turn).toBeUndefined();
});

test("carried steers: only queued ones with an id", () => {
  const turn = [
    { type: "user", content: "a", steer: true, message_id: "1" },
    { type: "user", content: "b", steer: true, next_turn: true, message_id: "2" },
    { type: "user", content: "c", steer: true, next_turn: true }, // gateway-session queued steer: no id
    { type: "chunk", content: "x" },
  ];
  expect(carriedSteers(turn)).toEqual([{ type: "user", content: "b", steer: true, next_turn: true, message_id: "2", carried: true }]);
});

test("queued steer in recent history = its turn started", () => {
  const h = [
    { role: "user", content: "old" },
    { role: "assistant", content: "reply" },
    { role: "user", content: "queued one " },
  ];
  expect(inRecentHistory(h, "queued one")).toBe(true);
  expect(inRecentHistory(h, "reply")).toBe(false);
  expect(inRecentHistory(h, "old", 1)).toBe(false);
});

test("replay truncation: steers it didn't bring back return", () => {
  const cut = [{ type: "user", message_id: "zcweb-1" }, { type: "user", message_id: "wa-1" }];
  expect(missingAfterReplay([{ type: "user", message_id: "wa-1" }], cut)).toEqual([{ type: "user", message_id: "zcweb-1" }]);
});

test("unknown channel session: message waits in the outbox, not held as failed; released at the next socket open", () => {
  const err = refusalText({ code: "CHANNEL_SESSION_UNKNOWN", message: "no channel conversation with this key" }) + " (socket closed 1008 channel session refused)";
  expect(sessionUnknown(err)).toBe(true);
  expect(sessionUnknown("CHANNEL_SESSION_FORBIDDEN: nope")).toBe(false);
  expect(sessionUnknown("gateway socket closed 1006")).toBe(false);

  const out = holdForSession({ items: ["second"], held: null }, "first", err);
  expect(out).toEqual({ items: ["first", "second"], held: null, wait: err });
  expect(outboxReady(out)).toBe(false);
  expect(holdForSession(undefined, "only", err).items).toEqual(["only"]);

  expect(releaseWait(out)).toBe(true);
  expect(out.wait).toBeNull();
  expect(outboxReady(out)).toBe(true);
  expect(releaseWait(out)).toBe(false); // nothing waiting anymore

  // a failed turn's pause survives the release: still the user's call
  const paused = { items: ["x"], held: "turn failed", wait: err };
  expect(releaseWait(paused)).toBe(false);
  expect(outboxReady(paused)).toBe(false);
  expect(outboxReady({ items: [], held: null })).toBe(false);
});
