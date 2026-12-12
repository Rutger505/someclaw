import { expect, test } from "bun:test";
import { ago, stamp, countdown } from "./time";

const now = new Date(2026, 10, 24, 18, 0);
const t = (d: Date) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

test("stamp: time only today, day label before", () => {
  const today = new Date(2026, 10, 24, 0, 5);
  expect(stamp(today, now)).toBe(t(today));
  const yesterday = new Date(2026, 10, 23, 23, 55);
  expect(stamp(yesterday, now)).toBe(`Yesterday ${t(yesterday)}`);
  expect(stamp(new Date(2026, 10, 20, 9, 0), now)).toStartWith(new Date(2026, 10, 20).toLocaleDateString(undefined, { weekday: "short" }));
  expect(stamp(new Date(2025, 0, 3, 9, 0), now)).toContain("2025");
});

test("ago: minutes, hours, days, weeks, then a date", () => {
  const back = (ms: number) => new Date(now.getTime() - ms).toISOString();
  expect(ago(back(20_000), now)).toBe("just now");
  expect(ago(back(5 * 60_000), now)).toBe("5m ago");
  expect(ago(back(3 * 3_600_000), now)).toBe("3h ago");
  expect(ago(back(4 * 86_400_000), now)).toBe("4d ago");
  expect(ago(back(15 * 86_400_000), now)).toBe("2w ago");
  expect(ago(new Date(2025, 0, 3).toISOString(), now)).toContain("2025");
  expect(ago("nope", now)).toBe("nope");
});

test("countdown: m:ss, h:mm:ss, 0:00 once passed", () => {
  const now = Date.parse("2026-12-12T15:00:00Z");
  expect(countdown("2026-12-12T15:04:05Z", now)).toBe("4:05");
  expect(countdown("2026-12-12T15:00:00.400Z", now)).toBe("0:01");
  expect(countdown("2026-12-12T16:02:03Z", now)).toBe("1:02:03");
  expect(countdown("2026-12-12T14:59:00Z", now)).toBe("0:00");
});
