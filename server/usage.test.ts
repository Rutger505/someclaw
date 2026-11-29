import { expect, test } from "bun:test";
import { frameReset, planResume } from "./usage";

const NOW = Date.parse("2026-11-29T02:00:00Z");

test("frameReset: reset_at first, else retry_after_secs, else null", () => {
  expect(frameReset({ reset_at: "2026-11-29T03:00:00Z", retry_after_secs: 30, rate_limit_window: "five_hour" }, NOW)).toEqual({ at: "2026-11-29T03:00:00.000Z", window: "five_hour" });
  expect(frameReset({ retry_after_secs: 30 }, NOW)).toEqual({ at: "2026-11-29T02:00:30.000Z" });
  expect(frameReset({ reset_at: "garbage", retry_after_secs: 30, rate_limit_window: "" }, NOW)).toEqual({ at: "2026-11-29T02:00:30.000Z" });
  expect(frameReset({}, NOW)).toBeNull();
  expect(frameReset({ retry_after_secs: "30" }, NOW)).toBeNull();
});

test("planResume prefers the frame and doesn't poll then", async () => {
  let polled = false;
  const p = await planResume({ at: "2026-11-29T03:00:00.000Z", window: "five_hour" }, async () => ((polled = true), null));
  expect(p).toMatchObject({ source: "frame", reset: Date.parse("2026-11-29T03:00:00Z"), window: "five_hour" });
  expect(polled).toBe(false);
});

test("planResume falls back to the usage endpoint, then to a fixed retry", async () => {
  expect(await planResume(null, async () => ({ at: "2026-11-29T05:00:00Z", window: "seven_day" }))).toMatchObject({ source: "usage", window: "seven_day", reason: "seven_day usage at 100%, resets 2026-11-29T05:00:00Z" });
  expect(await planResume(null, async () => null)).toMatchObject({ source: "fallback", reset: null });
  const failed = await planResume(null, async () => { throw new Error("401"); });
  expect(failed).toMatchObject({ source: "fallback", reset: null, reason: "reset time unknown (401)" });
});
