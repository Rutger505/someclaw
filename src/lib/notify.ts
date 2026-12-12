// Signals for rocky's open ask_user questions (Conversation.question, tracked by the broker for every thread): tab title
// + favicon marker, and browser notifications (opt-in from the sidebar bell, permission asked on that click only).
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Conversation } from "../../shared/protocol";

export type NotifyPref = "on" | "off" | "denied" | "unsupported";

const PREF_KEY = "someclaw.notify";
const NOTIFIED_KEY = "someclaw.notified";
const NOTIFIED_KEPT = 50;
const FAVICON = "/rocky-favicon.png";

const supported = () => typeof Notification !== "undefined";
function readPref(): NotifyPref {
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  return Notification.permission === "granted" && localStorage.getItem(PREF_KEY) === "1" ? "on" : "off";
}

const listeners = new Set<() => void>();
let pref = readPref();
const changed = () => {
  pref = readPref();
  for (const l of listeners) l();
};
window.addEventListener("storage", (e: StorageEvent) => e.key === PREF_KEY && changed()); // toggled in another tab

/** Notification preference + toggle; turning on asks for permission (must run from a user gesture). */
export function useNotifyPref(): [NotifyPref, () => Promise<void>] {
  const p = useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => pref,
  );
  const toggle = async () => {
    if (!supported()) return;
    if (readPref() === "on") {
      localStorage.setItem(PREF_KEY, "0");
      console.info("question notifications off");
      return changed();
    }
    const perm = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    if (perm === "granted") {
      localStorage.setItem(PREF_KEY, "1");
      console.info("question notifications on");
    } else console.warn(`question notifications: permission ${perm}`);
    changed();
  };
  return [p, toggle];
}

function loadNotified(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(NOTIFIED_KEY) ?? "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** Favicon with a dot in the corner (accent color), as a data URL; null when it can't be drawn. */
async function markedFavicon(): Promise<string | null> {
  const img = new Image();
  img.src = FAVICON;
  await img.decode();
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const g = canvas.getContext("2d");
  const color = getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim();
  if (!g || !color) return null;
  g.drawImage(img, 0, 0, size, size);
  g.fillStyle = color;
  g.beginPath();
  g.arc(size - 14, 14, 13, 0, 2 * Math.PI);
  g.fill();
  return canvas.toDataURL("image/png");
}

let marked: Promise<string | null> | null = null;
let wantMarked = false;
function setFavicon(on: boolean) {
  wantMarked = on;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  if (!on) return void (link.href = FAVICON);
  (marked ??= markedFavicon().catch((e) => (console.warn("favicon marker:", e instanceof Error ? e.message : e), null))).then((url) => {
    if (url && wantMarked) link.href = url; // still waiting by the time it's drawn
  });
}

/** Tab title/favicon marker and notifications for open questions across all conversations. */
export function useQuestionAlerts(list: Conversation[] | null, openId: string, title: string, onOpen: (id: string) => void) {
  const waiting = (list ?? []).filter((c) => c.status === "running" && c.question);
  const key = waiting.map((c) => c.question!.request_id).join(",");

  useEffect(() => {
    document.title = waiting.length ? `(${waiting.length}?) ${title}` : title;
    setFavicon(waiting.length > 0);
  }, [key, title]);

  const shown = useRef(new Map<string, Notification>());
  const open = useRef(onOpen);
  open.current = onOpen;
  const p = useNotifyPref()[0];
  useEffect(() => {
    if (!list) return;
    const ids = new Set(waiting.map((c) => c.question!.request_id));
    // answered / timed out / turn ended: its notification goes too
    for (const [id, n] of shown.current) if (!ids.has(id)) (n.close(), shown.current.delete(id));
    if (p !== "on") return;
    const notified = loadNotified();
    const fresh = waiting.filter((c) => !notified.includes(c.question!.request_id));
    if (!fresh.length) return;
    const looking = document.visibilityState === "visible" && document.hasFocus();
    for (const c of fresh) {
      const q = c.question!;
      notified.push(q.request_id);
      if (looking && c.id === openId) {
        console.debug(`question ${q.request_id} in the open thread, tab focused: no notification`);
        continue;
      }
      try {
        // tag: other tabs showing the same question replace it instead of stacking
        const n = new Notification(`rocky asks${c.name ? ` · ${c.name}` : ""}`, { body: q.question, tag: `ask-${q.request_id}`, icon: "/rocky-192.png" });
        n.onclick = () => {
          console.debug(`question notification clicked: opening ${c.id}`);
          window.focus();
          open.current(c.id);
          n.close();
        };
        shown.current.set(q.request_id, n);
        console.info(`question notification shown for ${c.id} (${q.request_id})`);
      } catch (e) {
        // Chrome on Android only allows ServiceWorkerRegistration.showNotification (no service worker here)
        console.warn(`question notification for ${c.id} failed:`, e instanceof Error ? e.message : e);
      }
    }
    localStorage.setItem(NOTIFIED_KEY, JSON.stringify(notified.slice(-NOTIFIED_KEPT)));
  }, [key, p, list === null]);
}
