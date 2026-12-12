import { useEffect, useRef } from "react";
import type { ScrollAction } from "./scroll";

// One keymap for the whole app: the help overlay (Ctrl+/) lists it, so adding a shortcut = one entry + one handler.
// Browser tabs keep Ctrl+1-9 for themselves: run someclaw as an app window (Chromium --app, Omarchy web app) for those.
export type Action =
  | "open-n"
  | "issue-n"
  | "new"
  | "next"
  | "prev"
  | "archive"
  | "rename"
  | "abort"
  | "close"
  | "sidebar"
  | "focus"
  | "search"
  | "refresh-issues"
  | "help"
  | ScrollAction;

type Key = Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "key" | "code">;
type Binding = { action: Action; keys: string; label: string; match: (e: Key) => boolean };

const ctrl = (e: Key) => (e.ctrlKey || e.metaKey) && !e.altKey;
const alt = (e: Key) => e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
// Ctrl alone, not Meta: Ctrl+U/D are vim keys, Cmd+U/D stay with the browser/OS.
const ctrlOnly = (e: Key) => e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
const bare = (e: Key) => !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;

export const KEYMAP: Binding[] = [
  { action: "open-n", keys: "Ctrl+1…9", label: "Open conversation 1-9", match: (e) => ctrl(e) && !e.shiftKey && /^Digit[1-9]$/.test(e.code) },
  // e.code, not e.key: Shift+1 is "!" on US, "1"/"&" elsewhere; the physical key is the same everywhere.
  { action: "issue-n", keys: "Ctrl+Shift+1…9", label: "New conversation about sidebar issue 1-9 (Ctrl+Shift+1 in an issue's conversation: show that issue)", match: (e) => ctrl(e) && e.shiftKey && /^Digit[1-9]$/.test(e.code) },
  { action: "new", keys: "Ctrl+O", label: "New conversation", match: (e) => ctrl(e) && !e.shiftKey && e.code === "KeyO" },
  { action: "next", keys: "Ctrl+↓", label: "Next conversation", match: (e) => ctrl(e) && !e.shiftKey && e.key === "ArrowDown" },
  { action: "prev", keys: "Ctrl+↑", label: "Previous conversation", match: (e) => ctrl(e) && !e.shiftKey && e.key === "ArrowUp" },
  { action: "archive", keys: "Ctrl+Shift+E", label: "Archive / unarchive conversation", match: (e) => ctrl(e) && e.shiftKey && e.code === "KeyE" },
  { action: "rename", keys: "F2", label: "Rename conversation", match: (e) => bare(e) && e.key === "F2" },
  // Not Esc: too easy to hit by accident. Alt+S is Firefox's History menu accesskey; the handler always consumes it.
  { action: "abort", keys: "Alt+S", label: "Stop the running turn", match: (e) => alt(e) && e.code === "KeyS" },
  { action: "close", keys: "Esc", label: "Close shortcuts overlay / issue panel", match: (e) => bare(e) && e.key === "Escape" },
  { action: "sidebar", keys: "Ctrl+B", label: "Toggle sidebar", match: (e) => ctrl(e) && !e.shiftKey && e.code === "KeyB" },
  { action: "focus", keys: "Ctrl+L", label: "Focus message input", match: (e) => ctrl(e) && !e.shiftKey && e.code === "KeyL" },
  { action: "search", keys: "Ctrl+K", label: "Search conversations (titles + messages)", match: (e) => ctrl(e) && !e.shiftKey && e.code === "KeyK" },
  // Not Ctrl+R/Ctrl+Shift+R/F5: those reload the page. Alt+R is free in Chromium + Firefox (no menu accesskey R).
  { action: "refresh-issues", keys: "Alt+R", label: "Refresh sidebar issues", match: (e) => alt(e) && e.code === "KeyR" },
  // Ctrl+U is view-source, Ctrl+D bookmark: consumed while someclaw has a message list.
  { action: "scroll-half-up", keys: "Ctrl+U", label: "Scroll messages up half a page", match: (e) => ctrlOnly(e) && e.code === "KeyU" },
  { action: "scroll-half-down", keys: "Ctrl+D", label: "Scroll messages down half a page", match: (e) => ctrlOnly(e) && e.code === "KeyD" },
  { action: "scroll-page-up", keys: "PageUp", label: "Scroll messages up a page (not from search/rename fields)", match: (e) => bare(e) && e.key === "PageUp" },
  { action: "scroll-page-down", keys: "PageDown", label: "Scroll messages down a page (not from search/rename fields)", match: (e) => bare(e) && e.key === "PageDown" },
  { action: "help", keys: "Ctrl+/", label: "Shortcuts", match: (e) => ctrl(e) && e.key === "/" },
];

export const matchAction = (e: Key): Action | null => KEYMAP.find((x) => x.match(e))?.action ?? null;

/** Composer keys, handled in the composer itself; listed here for the help overlay. */
export const COMPOSER_KEYS = [
  { keys: "Enter", label: "Send (steers while rocky works; at a rate limit joins the queued message)" },
  { keys: "Ctrl+Enter", label: "While rocky works / at a rate limit: its own turn, after this turn / the reset" },
  { keys: "Shift+Enter", label: "New line" },
];

/** Handler returns false to let the browser have the key (e.g. Esc with nothing running). */
export function useShortcuts(handler: (action: Action, e: KeyboardEvent) => boolean | void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const action = matchAction(e);
      if (!action || ref.current(action, e) === false) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);
}
