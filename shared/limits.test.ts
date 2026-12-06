import { describe, expect, test } from "bun:test";
import { anthropic, dropTurnResumes, holdFor, joinHeld, parseLimits, parseParked } from "./limits";
import type { Resume, UsageWindow } from "./protocol";

const NOW = Date.parse("2026-12-06T14:00:00Z");
const full: UsageWindow[] = [
  { key: "five_hour", label: "Session", percent: 100, resets_at: "2026-12-06T16:00:00.000Z" },
  { key: "seven_day", label: "Weekly", percent: 40, resets_at: "2026-12-10T00:00:00.000Z" },
];

describe("holdFor", () => {
  test("a full Anthropic window holds anthropic conversations only", () => {
    expect(holdFor("anthropic.opus", full, [], NOW)).toEqual({ at: "2026-12-06T16:00:00.000Z", source: "usage", provider: "anthropic.opus", window: "five_hour", label: "Session" });
    expect(holdFor("openai.free14", full, [], NOW)).toBeNull();
    expect(holdFor("copilot.opus", full, [], NOW)).toBeNull();
    // unknown provider (default not loaded): conservative, like before
    expect(holdFor(null, full, [], NOW)?.source).toBe("usage");
  });

  test("429 limits hold exactly their provider", () => {
    const limits = [{ provider: "openai.free14", resume_at: "2026-12-06T14:30:00Z", window: "minute" }];
    expect(holdFor("openai.free14", [], limits, NOW)).toEqual({ at: "2026-12-06T14:30:00Z", source: "429", provider: "openai.free14", window: "minute" });
    expect(holdFor("openai.free11", [], limits, NOW)).toBeNull();
    expect(holdFor("anthropic.opus", [], limits, NOW)).toBeNull();
    expect(holdFor(null, [], limits, NOW)).toBeNull();
  });

  test("later of both; passed resets don't hold", () => {
    const limits = [{ provider: "anthropic.opus", resume_at: "2026-12-06T17:00:00Z" }];
    expect(holdFor("anthropic.opus", full, limits, NOW)?.source).toBe("429");
    expect(holdFor("anthropic.opus", full, limits, Date.parse("2026-12-06T18:00:00Z"))).toBeNull();
  });

  test("anthropic()", () => {
    expect(anthropic("anthropic.haiku")).toBe(true);
    expect(anthropic(null)).toBe(true);
    expect(anthropic("openrouter.x")).toBe(false);
  });
});

test("parseParked: frame, attached's rate_limit_wait, garbage", () => {
  const frame = { type: "rate_limit_wait", turn_id: "t1", provider: "anthropic.opus", window: "five_hour", reset_at: "2026-12-06T16:00:00Z", resume_at: "2026-12-06T16:00:20Z", retry_after_secs: 7200, park: 2, max_parks: 3 };
  expect(parseParked(frame)).toEqual({ turn_id: "t1", provider: "anthropic.opus", window: "five_hour", reset_at: "2026-12-06T16:00:00Z", resume_at: "2026-12-06T16:00:20Z", retry_after_secs: 7200, park: 2, max_parks: 3 });
  expect(parseParked({ type: "x", provider: "openai.free14", resume_at: "2026-12-06T16:00:20Z", park: 1, max_parks: 3 }, "t2")).toMatchObject({ turn_id: "t2", provider: "openai.free14", park: 1 });
  expect(parseParked({ type: "rate_limit_wait", turn_id: "t1", resume_at: "soon" })).toBeNull();
  expect(parseParked({ type: "rate_limit_wait", resume_at: "2026-12-06T16:00:20Z" })).toBeNull();
  expect(parseParked(undefined)).toBeNull();
});

test("parseLimits keeps well-formed providers", () => {
  expect(parseLimits({ providers: [{ provider: "openai.free14", resume_at: "2026-12-06T14:30:00Z", noted_at: "x" }, { provider: 3 }, { provider: "a.b", resume_at: "nope" }], parked: [] })).toEqual([{ provider: "openai.free14", resume_at: "2026-12-06T14:30:00Z" }]);
  expect(parseLimits(null)).toEqual([]);
  expect(parseLimits({ error: "not found" })).toEqual([]);
});

test("dropTurnResumes: old turn resumes go (queued kept for the outbox), queued waits stay", () => {
  const resume: Record<string, Resume> = {
    old: { at: "2026-12-06T16:00:00Z", reason: "seven_day usage at 100%", attempt: 2, max: 3, queued: ["later"] },
    bare: { at: "2026-12-06T16:00:00Z", reason: "rate limited", attempt: 1 },
    q: { at: "2026-12-06T16:00:00Z", reason: "queued", attempt: 0, queued: ["hi"], queuedOnly: true },
  };
  expect(dropTurnResumes(resume)).toEqual([{ id: "old", queued: ["later"] }, { id: "bare", queued: [] }]);
  expect(Object.keys(resume)).toEqual(["q"]);
});

describe("joinHeld", () => {
  const held = (queued?: string[]): Resume => ({ at: "2026-12-06T16:01:00.000Z", reason: "r", attempt: 0, queued, queuedOnly: true });

  test("joins into the last held message only", () => {
    const r = held(["one", "two"]);
    expect(joinHeld(r, "three")).toBe(1);
    expect(r.queued).toEqual(["one", "two\n\nthree"]);
  });

  test("again: still one message", () => {
    const r = held(["one"]);
    joinHeld(r, "two");
    joinHeld(r, "[IMAGE:/u/x.png]\nthree");
    expect(r.queued).toEqual(["[IMAGE:/u/x.png]\none\n\ntwo\n\nthree"]);
  });

  test("nothing held: null, untouched", () => {
    expect(joinHeld(undefined, "x")).toBeNull();
    const r = held([]);
    expect(joinHeld(r, "x")).toBeNull();
    expect(r.queued).toEqual([]);
    expect(joinHeld(held(), "x")).toBeNull();
  });
});
