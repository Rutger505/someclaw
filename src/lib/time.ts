/** Short local time: "17:00" today, "Sat 17:00" within a week, else "14 Nov 17:00". */
export function when(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const days = (d.getTime() - now.getTime()) / 86_400_000;
  if (days > -6 && days < 6) return d.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** "in 2h 5m" / "in 3d 4h" until iso; "now" once passed. */
export function until(iso: string) {
  const ms = Date.parse(iso) - Date.now();
  if (!(ms > 0)) return "now";
  const m = Math.round(ms / 60_000);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `in ${h}h ${m % 60}m`;
  return `in ${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Past message time: "17:00" today, "Yesterday 17:00", "Sat 17:00" within a week, else "14 Nov 17:00" (+ year when not this year). */
export function stamp(d: Date, now = new Date()) {
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86_400_000);
  if (days === 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  if (days > 1 && days < 7) return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  const year = d.getFullYear() === now.getFullYear() ? undefined : "numeric";
  return `${d.toLocaleDateString(undefined, { day: "numeric", month: "short", year })} ${time}`;
}

/** Relative past time: "just now", "5m ago", "3h ago", "4d ago", "3w ago", else "14 Nov" (+ year when not this year). */
export function ago(iso: string, now = new Date()) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const m = Math.floor((now.getTime() - d.getTime()) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const days = Math.floor(h / 24);
  if (days < 7) return `${days}d ago`;
  if (days < 35) return `${Math.floor(days / 7)}w ago`;
  const year = d.getFullYear() === now.getFullYear() ? undefined : "numeric";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year });
}

/** Remaining time as "4:05" (m:ss) or "1:02:03"; "0:00" once passed. */
export function countdown(iso: string, now = Date.now()) {
  const s = Math.max(0, Math.ceil((Date.parse(iso) - now) / 1000));
  const ss = String(s % 60).padStart(2, "0");
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}:${ss}` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${ss}`;
}
