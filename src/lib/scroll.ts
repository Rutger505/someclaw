import { useCallback, useRef, type RefObject } from "react";

// Keyboard scrolling of the message list (Ctrl+U/D half a view, PageUp/Down a view), also from inside the composer.
export type ScrollAction = "scroll-half-up" | "scroll-half-down" | "scroll-page-up" | "scroll-page-down";

/** Share of a view that stays visible after PageUp/PageDown, to keep your place. */
const PAGE_OVERLAP = 0.1;
/** A smooth scroll still counts as in progress this long after its key press. */
const SMOOTH_MS = 500;

/** Pixels to scroll for an action in a box `view` px tall; negative = up. */
export function scrollDelta(action: ScrollAction, view: number): number {
  const step = Math.round(action.startsWith("scroll-half") ? view / 2 : view * (1 - PAGE_OVERLAP));
  return action.endsWith("-up") ? -step : step;
}

/** New scrollTop, clamped to the box (`max` = scrollHeight - clientHeight). */
export const scrollTarget = (base: number, delta: number, max: number) => Math.min(Math.max(base + delta, 0), Math.max(max, 0));

/**
 * PageUp/PageDown belong to other form fields (search, rename, selects); the composer (the only contenteditable)
 * hands them to the message list. Ctrl+U/D scroll from anywhere.
 */
export function fieldKeepsPageKeys(el: Pick<Element, "tagName"> | null): boolean {
  return !!el && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

/**
 * Scroll function for a scroll box with stick-to-bottom logic. Scrolling up unsticks right away (otherwise a growing
 * message would yank it back down before the first 40 px pass); getting back to the bottom re-sticks through the box's
 * own onScroll check. Quick presses during a smooth scroll build on its target, held keys (repeat) jump instantly.
 */
export function useKeyScroll(box: RefObject<HTMLElement | null>, stick: RefObject<boolean>) {
  const pending = useRef<{ top: number; at: number } | null>(null);
  return useCallback((action: ScrollAction, repeat: boolean): boolean => {
    const el = box.current;
    if (!el) return false;
    const now = performance.now();
    const p = pending.current;
    const moving = p && now - p.at < SMOOTH_MS && Math.abs(el.scrollTop - p.top) > 1;
    const delta = scrollDelta(action, el.clientHeight);
    const top = scrollTarget(moving ? p.top : el.scrollTop, delta, el.scrollHeight - el.clientHeight);
    if (delta < 0) stick.current = false;
    pending.current = { top, at: now };
    console.debug(`scroll: ${action} to ${top}${moving ? " (from smooth target)" : ""}`);
    el.scrollTo({ top, behavior: repeat ? "auto" : "smooth" });
    return true;
  }, []);
}
