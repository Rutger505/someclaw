import { expect, test } from "bun:test";
import { ERROR_TTL_MS, Expiry, type Clock } from "./autodismiss";

/** Manual clock: advance(ms) fires everything due. */
function fakeClock() {
  let now = 0;
  let next = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const clock: Clock = {
    set: (fn, ms) => (pending.set(++next, { at: now + ms, fn }), next),
    clear: (h) => void pending.delete(h as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [h, t] of [...pending].sort((a, b) => a[1].at - b[1].at))
      if (t.at <= now && pending.delete(h)) t.fn();
  };
  return { clock, advance, pending };
}

test("expires each key after the ttl", () => {
  const { clock, advance } = fakeClock();
  const gone: string[] = [];
  const e = new Expiry<string>(ERROR_TTL_MS, (k) => gone.push(k), clock);
  e.start("a");
  advance(4000);
  e.start("b");
  advance(5999);
  expect(gone).toEqual([]);
  advance(1);
  expect(gone).toEqual(["a"]);
  advance(4000);
  expect(gone).toEqual(["a", "b"]);
  expect(e.size).toBe(0);
});

test("starting a key again resets its countdown (same error again stays 10 s more)", () => {
  const { clock, advance } = fakeClock();
  const gone: number[] = [];
  const e = new Expiry<number>(ERROR_TTL_MS, (k) => gone.push(k), clock);
  e.start(0);
  advance(9000);
  e.start(0);
  advance(9000);
  expect(gone).toEqual([]);
  advance(1000);
  expect(gone).toEqual([0]);
  // shown again after it expired: counts down again
  e.start(0);
  advance(ERROR_TTL_MS);
  expect(gone).toEqual([0, 0]);
});

test("cancel and clear stop timers (manual dismiss, unmount)", () => {
  const { clock, advance, pending } = fakeClock();
  const gone: number[] = [];
  const e = new Expiry<number>(ERROR_TTL_MS, (k) => gone.push(k), clock);
  e.start(1);
  e.start(2);
  e.start(3);
  e.cancel(2);
  e.cancel(42); // unknown key: no-op
  expect(e.size).toBe(2);
  e.clear();
  expect(e.size).toBe(0);
  expect(pending.size).toBe(0);
  advance(ERROR_TTL_MS * 2);
  expect(gone).toEqual([]);
});
