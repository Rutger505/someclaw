import { describe, expect, test } from "bun:test";
import { Nonces } from "./nonces";

describe("Nonces", () => {
  test("unknown nonce is new", () => {
    expect(new Nonces().seen("a")).toBeNull();
  });

  test("replay of a settled nonce gets the original outcome", async () => {
    const n = new Nonces();
    n.start("a");
    n.settle("a", { ok: false, message: "nope" });
    expect(await n.seen("a")).toEqual({ ok: false, message: "nope" });
  });

  test("replay of a pending nonce resolves once it settles", async () => {
    const n = new Nonces();
    n.start("a");
    const replay = n.seen("a")!;
    let got: unknown = null;
    void replay.then((o) => (got = o));
    await Promise.resolve();
    expect(got).toBeNull();
    n.settle("a", { ok: true });
    expect(await replay).toEqual({ ok: true });
  });

  test("first outcome wins", async () => {
    const n = new Nonces();
    n.start("a");
    n.settle("a", { ok: true });
    n.settle("a", { ok: false, message: "late" });
    expect(await n.seen("a")).toEqual({ ok: true });
  });

  test("bounded by count, oldest dropped first", () => {
    const n = new Nonces(2);
    for (const k of ["a", "b", "c"]) {
      n.start(k);
      n.settle(k, { ok: true });
    }
    expect(n.size).toBe(2);
    expect(n.seen("a")).toBeNull();
    expect(n.seen("c")).not.toBeNull();
  });

  test("settled entries expire, pending ones stay", () => {
    let t = 0;
    const n = new Nonces(10, 1000, () => t);
    n.start("done");
    n.settle("done", { ok: true });
    n.start("running");
    t = 2000;
    expect(n.seen("done")).toBeNull();
    expect(n.seen("running")).not.toBeNull();
  });
});
