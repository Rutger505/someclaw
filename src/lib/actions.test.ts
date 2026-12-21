import { describe, expect, test } from "bun:test";
import type { ClientMsg, Delivered } from "../../shared/protocol";
import { expired, GIVE_UP_MS, nextExpiry, onLost, resendMsg, type Action } from "./actions";

const map = (o: Record<string, Action>) => new Map(Object.entries(o));

describe("onLost", () => {
  test("retried ones are kept and marked lost, others settle like before", () => {
    const a = map({
      draftAcked: { acked: true, retry: false, lostAt: null },
      draftNew: { acked: false, retry: false, lostAt: null },
      archive: { acked: false, retry: true, lostAt: null },
    });
    expect(onLost(a, 100)).toEqual({ resolve: ["draftAcked"], reject: ["draftNew"], kept: ["archive"] });
    expect(a.get("archive")!.lostAt).toBe(100);
  });

  test("a second loss keeps the first loss time", () => {
    const a = map({ x: { acked: false, retry: true, lostAt: 50 } });
    onLost(a, 100);
    expect(a.get("x")!.lostAt).toBe(50);
  });
});

describe("expired", () => {
  test("acked ones resolve, unacked reject, recent and in-flight stay", () => {
    const a = map({
      acked: { acked: true, retry: true, lostAt: 0 },
      unacked: { acked: false, retry: true, lostAt: 0 },
      recent: { acked: false, retry: true, lostAt: GIVE_UP_MS },
      live: { acked: false, retry: true, lostAt: null },
    });
    expect(expired(a, GIVE_UP_MS)).toEqual({ resolve: ["acked"], reject: ["unacked"] });
  });
});

describe("nextExpiry", () => {
  test("oldest lost one", () => {
    expect(nextExpiry(map({ a: { acked: false, retry: true, lostAt: 1000 }, b: { acked: false, retry: true, lostAt: 500 } }), 1500)).toBe(GIVE_UP_MS - 1000);
  });
  test("none lost", () => {
    expect(nextExpiry(map({ a: { acked: false, retry: true, lostAt: null } }), 0)).toBeNull();
  });
});

describe("resendMsg", () => {
  test("same nonce, replay only when acked", () => {
    const m: ClientMsg & Delivered = { type: "archive", id: "c", archived: true };
    expect(resendMsg(m, "n", false)).toEqual({ ...m, nonce: "n" });
    expect(resendMsg(m, "n", true)).toEqual({ ...m, nonce: "n", replay: true });
  });
});
