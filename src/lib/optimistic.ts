// Optimistic overlay: patches for actions the broker hasn't reflected yet, layered over the list + snapshot it pushed.
import type { ClientMsg, Conversation, Engine, GatewayEvent } from "../../shared/protocol";
import type { Snapshot } from "./broker";

export type Patch =
  | { kind: "archive"; id: string; archived: boolean }
  | { kind: "rename"; id: string; name: string }
  | { kind: "model"; id: string; ref: string | null }
  | { kind: "engine"; id: string; engine: Engine }
  | { kind: "unqueue"; id: string; item: string }
  /** seen: matching user messages/outbox items already there, so a reflected one counts as one more. */
  | { kind: "send"; id: string; text: string; time: string; seen: number };

/** Patch for a client message (null: nothing to show early). */
export function patchFor(m: ClientMsg, list: Conversation[] | null, snap: Snapshot | null, now = new Date()): Patch | null {
  switch (m.type) {
    case "archive":
      return { kind: "archive", id: m.id, archived: m.archived };
    case "rename":
      return { kind: "rename", id: m.id, name: m.name.trim() };
    case "model":
      return { kind: "model", id: m.id, ref: m.ref };
    case "engine":
      return { kind: "engine", id: m.id, engine: m.engine };
    case "unqueue":
      return { kind: "unqueue", id: m.id, item: m.item };
    case "send":
    case "enqueue": {
      const text = m.text.trim();
      if (!text) return null;
      return { kind: "send", id: m.id, text, time: now.toISOString(), seen: sentCount(text, m.id, list, snap) };
    }
    default:
      return null;
  }
}

const field = (p: Patch) => (p.kind === "unqueue" || p.kind === "send" ? null : `${p.kind}:${p.id}`);

/** Adds `p`; an earlier patch of the same field (archive then unarchive) is superseded. */
export function addPatch(patches: ReadonlyMap<string, Patch>, nonce: string, p: Patch): Map<string, Patch> {
  const f = field(p);
  const next = new Map([...patches].filter(([, q]) => !f || field(q) !== f));
  next.set(nonce, p);
  return next;
}

const conv = (list: Conversation[] | null, id: string) => list?.find((c) => c.id === id);

function sentCount(text: string, id: string, list: Conversation[] | null, snap: Snapshot | null) {
  const has = (s: unknown) => typeof s === "string" && s.includes(text);
  const c = conv(list, id);
  const queued = [...(c?.outbox?.items ?? []), ...(c?.scheduled ?? [])].filter((q) => has(q.text)).length;
  if (snap?.id !== id) return queued;
  return queued + snap.history.filter((m) => m.role === "user" && has(m.content)).length + snap.turn.filter((e) => e.type === "user" && has(e.content)).length;
}

/** Whether the pushed state already shows `p` (then it's dropped). */
export function reflected(p: Patch, list: Conversation[] | null, snap: Snapshot | null): boolean {
  const c = conv(list, p.id);
  switch (p.kind) {
    case "archive":
      return !!c && c.archived === p.archived;
    case "rename":
      return !!c && c.name === p.name;
    case "model":
      return snap?.id === p.id && snap.model === p.ref;
    case "engine":
      return snap?.id === p.id && (snap.engine ?? "zeroclaw") === p.engine;
    case "unqueue":
      return !!c && !c.outbox?.items.some((q) => q.id === p.item) && !c.scheduled.some((q) => q.id === p.item);
    case "send":
      return sentCount(p.text, p.id, list, snap) > p.seen;
  }
}

/** The patches still to show, oldest first. */
export const unreflected = (patches: ReadonlyMap<string, Patch>, list: Conversation[] | null, snap: Snapshot | null) =>
  [...patches.values()].filter((p) => !reflected(p, list, snap));

function patchConv(c: Conversation, p: Patch): Conversation {
  switch (p.kind) {
    case "archive":
      return { ...c, archived: p.archived };
    case "rename":
      return { ...c, name: p.name };
    case "engine":
      return { ...c, engine: p.engine };
    case "unqueue": {
      const items = c.outbox?.items.filter((q) => q.id !== p.item) ?? [];
      const outbox = c.outbox && (items.length || c.outbox.held) ? { ...c.outbox, items } : null;
      return { ...c, outbox, scheduled: c.scheduled.filter((q) => q.id !== p.item) };
    }
    default:
      return c;
  }
}

export function applyList(list: Conversation[] | null, patches: Patch[]): Conversation[] | null {
  if (!list || !patches.length) return list;
  return list.map((c) => patches.reduce((x, p) => (p.id === c.id ? patchConv(x, p) : x), c));
}

export function applySnap(snap: Snapshot | null, patches: Patch[]): Snapshot | null {
  if (!snap) return snap;
  const mine = patches.filter((p) => p.id === snap.id);
  if (!mine.length) return snap;
  let s = snap;
  for (const p of mine) {
    if (p.kind === "model") s = { ...s, model: p.ref };
    else if (p.kind === "engine") s = { ...s, engine: p.engine };
    else if (p.kind === "send") s = { ...s, turn: [...s.turn, { type: "user", content: p.text, time: p.time, pending: true } satisfies GatewayEvent] };
  }
  return s;
}

/** Toast text for a failed action. */
export const failure = (type: ClientMsg["type"], why: string) =>
  type === "send" || type === "enqueue" || type === "schedule" ? `${type} not sent (${why}): put back in the composer` : `${type} failed: ${why}`;
