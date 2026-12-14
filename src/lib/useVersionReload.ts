import { useEffect, useRef } from "react";
import { useServerVersion } from "./pushed";

/** Resolves once the new page and every bundle it references load, so a reload never lands in a restart gap. */
async function ready() {
  // A server deploy restarts someclaw right after the build that announced the new version: let that pass first.
  await new Promise((r) => setTimeout(r, 1000));
  for (;;) {
    try {
      const res = await fetch("/", { cache: "no-store" });
      if (res.ok) {
        const doc = new DOMParser().parseFromString(await res.text(), "text/html");
        const urls = [...doc.querySelectorAll<HTMLElement>("script[src], link[rel=stylesheet]")].map(
          (el) => el.getAttribute("src") ?? el.getAttribute("href")!,
        );
        const ok = await Promise.all(urls.map((u) => fetch(u).then((r) => r.ok, () => false)));
        if (ok.every(Boolean)) return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** The server sends its build version over /someclaw/ws (`hello` on every connect, `version` on every build; src/lib/
 * pushed.ts). The page's own is the one server.ts injected into index.html, else the first real one it got ("none" = no
 * dist/ yet: ignored); reload once it changed and `idle`. */
export function useVersionReload(idle: boolean) {
  const version = useServerVersion();
  // Version of the index.html this page came from (server.ts injects it); null on a page without it (dev, old cache).
  const loaded = useRef<string | null>(document.querySelector<HTMLMetaElement>('meta[name="someclaw-version"]')?.content || null);
  const pending = useRef(false);
  const reloading = useRef(false);
  const idleRef = useRef(idle);
  idleRef.current = idle;

  const reload = () => {
    if (reloading.current) return;
    reloading.current = true;
    console.info("version: new build, reloading once it's served");
    ready().then(() => (idleRef.current ? location.reload() : (reloading.current = false)));
  };

  useEffect(() => {
    if (!version || version === "none") return;
    loaded.current ??= version;
    if (version !== loaded.current && !pending.current) {
      console.info(`version: ${loaded.current} → ${version}${idleRef.current ? "" : ", reload waits until idle"}`);
      pending.current = true;
    }
    if (pending.current && idleRef.current) reload();
  }, [version]);

  useEffect(() => {
    if (idle && pending.current) reload();
  }, [idle]);
}
