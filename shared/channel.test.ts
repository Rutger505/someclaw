import { expect, test } from "bun:test";
import { keptChannels, OPEN_REFUSALS, reconnectDelay, refusalText, SEND_REFUSALS } from "./channel";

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
