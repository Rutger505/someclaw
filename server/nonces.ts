export type Outcome = { ok: true } | { ok: false; message: string };

type Entry = { at: number; result: Promise<Outcome>; settle: (o: Outcome) => void; settled: boolean };

/** Recently handled client nonces → their outcome, so a message resent after a reconnect is answered instead of run
 * twice. Bounded by count (oldest first) and age. */
export class Nonces {
  private entries = new Map<string, Entry>();

  constructor(
    private max = 1000,
    private ttlMs = 15 * 60_000,
    private now = Date.now,
  ) {}

  /** Outcome of a nonce seen before (pending until it settles), or null for a new one. */
  seen(nonce: string): Promise<Outcome> | null {
    this.prune();
    return this.entries.get(nonce)?.result ?? null;
  }

  start(nonce: string) {
    let settle!: (o: Outcome) => void;
    const result = new Promise<Outcome>((r) => (settle = r));
    this.entries.delete(nonce);
    this.entries.set(nonce, { at: this.now(), result, settle, settled: false });
    this.prune();
  }

  settle(nonce: string, outcome: Outcome) {
    const e = this.entries.get(nonce);
    if (!e || e.settled) return;
    e.settled = true;
    e.settle(outcome);
  }

  get size() {
    return this.entries.size;
  }

  private prune() {
    const old = this.now() - this.ttlMs;
    for (const [nonce, e] of this.entries) {
      if (this.entries.size <= this.max && e.at >= old) break;
      // An expired pending one stays: dropping it would run its replay a second time.
      if (this.entries.size <= this.max && !e.settled) continue;
      this.entries.delete(nonce);
    }
  }
}
