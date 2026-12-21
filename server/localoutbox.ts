// someclaw's own outbox for conversations ZeroClaw doesn't run (claude engine): the same shape and rules as ZeroClaw's
// session outbox (server/outbox.ts), so the broker and UI treat both alike. Persisted in someclaw's state; the broker
// sends the items itself (one turn each, never joined) via `due`.
import { OutboxError, type GwOutbox, type GwOutboxItem } from "./outbox";

export type LocalBoxes = Record<string, GwOutbox>;

const notFound = (id: string, item: string) => new OutboxError(404, "outbox_item_not_found", `outbox ${id}: no item ${item} (already sent?)`);

/** What to do with an outbox now: send `item`, wake at `at` (ms) for the next timed one, or nothing (empty, paused). */
export type Due = { item: GwOutboxItem } | { at: number } | null;

/** Untimed items go when free, timed ones once their send_at passed; list order among those due. Paused: nothing. */
export function due(o: GwOutbox | undefined, now = Date.now()): Due {
  if (!o || o.paused || !o.items.length) return null;
  const ready = o.items.find((i) => i.send_at === null || i.send_at * 1000 <= now);
  if (ready) return { item: ready };
  return { at: Math.min(...o.items.map((i) => i.send_at! * 1000)) };
}

export class LocalOutbox {
  constructor(
    private boxes: LocalBoxes,
    private save: () => void,
    private now = () => Date.now(),
    private newId: () => string = () => crypto.randomUUID(),
  ) {}

  /** Conversations with items or a pause. */
  ids() {
    return Object.keys(this.boxes);
  }

  get(id: string): GwOutbox {
    return this.boxes[id] ?? { session_id: id, paused: false, paused_error: null, paused_at: null, items: [] };
  }

  has(id: string) {
    return id in this.boxes;
  }

  /** sendAt: unix seconds, null = when the conversation is free. */
  enqueue(id: string, content: string, sendAt: number | null, source = "web"): GwOutboxItem {
    const o = this.get(id);
    const item: GwOutboxItem = { id: this.newId(), content, send_at: sendAt, source, created_at: Math.floor(this.now() / 1000), model_provider: null };
    this.put({ ...o, items: [...o.items, item] });
    return item;
  }

  patch(id: string, itemId: string, p: { content?: string; send_at?: number | null }): GwOutboxItem {
    const o = this.get(id);
    const old = o.items.find((i) => i.id === itemId);
    if (!old) throw notFound(id, itemId);
    const item = { ...old, ...(p.content !== undefined && { content: p.content }), ...(p.send_at !== undefined && { send_at: p.send_at }) };
    this.put({ ...o, items: o.items.map((i) => (i.id === itemId ? item : i)) });
    return item;
  }

  /** Taken back (Edit) or sent: gone from the outbox. */
  remove(id: string, itemId: string): GwOutboxItem {
    const o = this.get(id);
    const item = o.items.find((i) => i.id === itemId);
    if (!item) throw notFound(id, itemId);
    this.put({ ...o, items: o.items.filter((i) => i.id !== itemId) });
    return item;
  }

  /** A turn failed or was stopped: what waits stays until resumed. Nothing waiting: nothing to pause. */
  pause(id: string, error: string): boolean {
    const o = this.get(id);
    if (!o.items.length) return false;
    this.put({ ...o, paused: true, paused_error: error, paused_at: Math.floor(this.now() / 1000) });
    return true;
  }

  resume(id: string): GwOutbox {
    const o = { ...this.get(id), paused: false, paused_error: null, paused_at: null };
    this.put(o);
    return o;
  }

  /** Empty and running: dropped from the store (like ZeroClaw's outboxBusy). Paused with no items left: unpaused. */
  private put(o: GwOutbox) {
    if (o.items.length) this.boxes[o.session_id] = o;
    else delete this.boxes[o.session_id];
    this.save();
  }
}
