// Steers pushed into a running claude turn, until the CLI takes them in (folded into the running turn). Each push
// carries a uuid; a turn's assistant messages list consumed uuids (user_message_uuids), but live the fold of a steer
// into a typed-prompt turn was never stamped: not relied on, whatever is left at the result counts as folded. A steer
// that missed the turn starts one by itself, which the broker follows as an unannounced turn. Messages queued as their
// own turn (Ctrl+Enter, handoffs) don't come here: they wait in someclaw's outbox (server/localoutbox.ts). Pure.

export type Queued = { uuid: string; text: string };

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

  /** A turn starts with these messages (prompt, resume note). */
  started(uuids: string[]) {
    this.own = new Set(uuids);
  }

  /** user_message_uuids of a main assistant message: steers it reports taken into the running turn (removed). */
  consumed(uuids: string[]): Queued[] {
    const set = new Set(uuids.filter((u) => !this.own.has(u)));
    const folded = this.items.filter((q) => set.has(q.uuid));
    this.items = this.items.filter((q) => !set.has(q.uuid));
    return folded;
  }

  /** At a result: every steer left was folded into the turn. */
  settle(): Queued[] {
    const folded = this.items;
    this.items = [];
    this.own.clear();
    return folded;
  }

  /** The query closed (or died): nothing pushed survives. */
  clear(): Queued[] {
    return this.settle();
  }
}
