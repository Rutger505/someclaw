import { Check, ChevronDown, SquareTerminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Engine } from "../../shared/protocol";
import { ENGINES, engineLabel } from "../lib/engine";

const HINT: Record<Engine, string> = {
  zeroclaw: "rocky on the ZeroClaw gateway",
  claude: "Claude Code (Agent SDK) in someclaw",
};
const SHORT: Record<Engine, string> = { zeroclaw: "gateway", claude: "Agent SDK" };

/** Read-only engine of a conversation that has messages. ZeroClaw: only on wide screens (the model picker sits next to it). */
export function EngineBadge({ engine }: { engine: Engine }) {
  return (
    <span
      title={`Runs on ${engineLabel(engine)}: ${HINT[engine]}. Fixed once the conversation has messages.`}
      className={`h-6 shrink-0 items-center gap-1 rounded-md bg-elevated px-1.5 text-xs text-fg-2 ${engine === "claude" ? "flex" : "hidden sm:flex"}`}
    >
      {engine === "claude" && <SquareTerminal size={12} className="text-accent-light" />}
      {engineLabel(engine)}
    </span>
  );
}

/** Engine picker of a conversation without messages (the new-conversation slot); the pick is also the default for new ones. */
export function EngineSelector({ value, onChange }: { value: Engine; onChange: (e: Engine) => void }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setActive(Math.max(0, ENGINES.indexOf(value)));
    const close = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  const pick = (e: Engine) => {
    setOpen(false);
    if (e !== value) onChange(e);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) (e.preventDefault(), setOpen(true));
      return;
    }
    const k = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (k) {
      e.preventDefault();
      setActive((a) => (a + k + ENGINES.length) % ENGINES.length);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      pick(ENGINES[active] ?? value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === "Tab") setOpen(false);
  };

  return (
    <div ref={root} className="relative" onKeyDown={onKey}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={`Engine for this conversation (fixed after the first message, also the default for new ones): ${engineLabel(value)}`}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-8 items-center gap-1.5 rounded-md px-2 text-xs transition-colors hover:bg-elevated hover:text-fg ${open ? "bg-elevated text-fg" : "text-fg-2"}`}
      >
        {value === "claude" && <SquareTerminal size={13} className="shrink-0 text-accent-light" />}
        <span className="truncate">{engineLabel(value)}</span>
        <ChevronDown size={14} className={`shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div role="listbox" className="absolute top-full right-0 z-40 mt-1.5 w-72 rounded-xl border border-line-strong bg-surface p-1 shadow-xl shadow-black/40">
          <p className="px-2 pt-1.5 pb-1 text-[11px] font-medium tracking-wide text-muted uppercase">Engine</p>
          {ENGINES.map((e, i) => (
            <div
              key={e}
              role="option"
              aria-selected={e === value}
              onPointerEnter={() => setActive(i)}
              onClick={() => pick(e)}
              className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 ${i === active ? "bg-elevated text-fg" : "text-fg-2"}`}
            >
              <span className="grid size-3.5 shrink-0 place-items-center">{e === value && <Check size={14} className="text-accent" />}</span>
              <span className="min-w-0 flex-1 truncate text-sm">{engineLabel(e)}</span>
              <span className="shrink-0 truncate font-mono text-[11px] text-faint" title={HINT[e]}>{SHORT[e]}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
