// Messages pushed into a running claude turn, until the CLI takes them in. Steers (no priority) are folded into the
// running turn; Ctrl+Enter ones (priority later) run as a turn of their own after it, all still queued at a result as
// one turn (the CLI drains its whole queue into the next turn). Each push carries a uuid; a turn's assistant messages
// list consumed uuids (user_message_uuids), but live the fold of a steer into a typed-prompt turn was never stamped,
// and queued_turn_count was 0 with a queued turn following: neither is relied on. A steer that missed the turn starts
// one by itself, which the broker follows as an unannounced turn. Pure.

export type Queued = { uuid: string; text: string; kind: "steer" | "later" };

export class Pending {
  private items: Queued[] = [];
  /** uuids of messages that started the current turn: their stamps are expected, not a fold. */
  private own = new Set<string>();

  get size() {
    return this.items.length;
  }

  add(q: Queued) {
    this.items.push(q);
  }

  /** A turn starts with these messages (prompt, or the queue drained at the last result). */
  started(uuids: string[]) {
    this.own = new Set(uuids);
  }

  /** user_message_uuids of a main assistant message: queued messages it reports taken into the running turn (removed). */
  consumed(uuids: string[]): Queued[] {
    const set = new Set(uuids.filter((u) => !this.own.has(u)));
    const folded = this.items.filter((q) => set.has(q.uuid));
    this.items = this.items.filter((q) => !set.has(q.uuid));
    return folded;
  }

  /** At a result: steers were folded into the turn, later ones start the next turn. */
  settle(): { folded: Queued[]; next: Queued[] } {
    const folded = this.items.filter((q) => q.kind === "steer");
    const next = this.items.filter((q) => q.kind === "later");
    this.items = [];
    this.started(next.map((q) => q.uuid));
    return { folded, next };
  }

  /** The query closed (or died): nothing queued survives. */
  clear(): Queued[] {
    const all = this.items;
    this.items = [];
    this.own.clear();
    return all;
  }
}
