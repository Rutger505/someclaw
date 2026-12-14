// Transient errors (a failed request or action) clear themselves after ERROR_TTL_MS. Errors that are conversation
// history or reflect a still-current condition (disconnected, failed upload still attached, poll failing) don't use this.
import { useCallback, useEffect, useRef, useState } from "react";

/** How long a transient error stays visible. */
export const ERROR_TTL_MS = 10_000;

export type Clock = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
const realClock: Clock = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

/** Keyed one-shot timers: start(key) (re)starts key's countdown, cancel(key) stops it, clear() stops all (unmount). */
export class Expiry<K> {
  private timers = new Map<K, unknown>();
  constructor(
    private ms: number,
    private onExpire: (key: K) => void,
    private clock: Clock = realClock,
  ) {}

  start(key: K) {
    this.cancel(key);
    this.timers.set(
      key,
      this.clock.set(() => {
        this.timers.delete(key);
        this.onExpire(key);
      }, this.ms),
    );
  }

  cancel(key: K) {
    if (!this.timers.has(key)) return;
    this.clock.clear(this.timers.get(key));
    this.timers.delete(key);
  }

  clear() {
    for (const h of this.timers.values()) this.clock.clear(h);
    this.timers.clear();
  }

  get size() {
    return this.timers.size;
  }
}

/** Expiry bound to a component: stable across renders, all timers stopped on unmount. label: log prefix. */
export function useExpiry<K>(label: string, onExpire: (key: K) => void, ms = ERROR_TTL_MS): Expiry<K> {
  const cb = useRef(onExpire);
  cb.current = onExpire;
  const ref = useRef<Expiry<K> | null>(null);
  ref.current ??= new Expiry<K>(ms, (key) => {
    console.debug(`${label}: error auto-dismissed after ${ms / 1000} s`);
    cb.current(key);
  });
  useEffect(() => () => ref.current?.clear(), []);
  return ref.current;
}

/** useState for one transient error: every non-null set shows it and (re)starts the countdown, null clears it now. */
export function useTransient<T>(label: string, ms = ERROR_TTL_MS): [T | null, (value: T | null) => void] {
  const [value, setValue] = useState<T | null>(null);
  const expiry = useExpiry<0>(label, () => setValue(null), ms);
  const set = useCallback(
    (v: T | null) => {
      setValue(v);
      if (v == null) expiry.cancel(0);
      else expiry.start(0);
    },
    [expiry],
  );
  return [value, set];
}
