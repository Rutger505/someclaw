import { expect, test } from "bun:test";
import { reloadBanner } from "./reloadstatus";

const none = { pendingReload: false, pending: [], drifted: [] };

test("nothing pending or drifted: no banner", () => {
  expect(reloadBanner(null)).toBeNull();
  expect(reloadBanner(none)).toBeNull();
  // paths without the flag don't count
  expect(reloadBanner({ ...none, pending: ["a.b"] })).toBeNull();
});

test("pending without paths: unknown paths", () => {
  const b = reloadBanner({ ...none, pendingReload: true });
  expect(b?.shown).toEqual(["(unknown paths)"]);
  expect(b?.text).toBe("Config changed: reload the gateway to apply");
});

test("drifted labels mark secrets and on disk", () => {
  const b = reloadBanner({ pendingReload: true, pending: ["agents.rocky.model"], drifted: [{ path: "providers.x.key", secret: true }, { path: "a", secret: false }] });
  expect(b?.shown).toEqual(["agents.rocky.model", "providers.x.key (secret) (on disk)", "a (on disk)"]);
  expect(b?.sig).toBe("agents.rocky.model|providers.x.key (secret),a");
  expect(b?.text).toContain("differs from the running daemon");
});

test("drift only", () => {
  expect(reloadBanner({ ...none, drifted: [{ path: "a", secret: false }] })?.text).toBe("config.toml differs from what the daemon loaded: reload the gateway to apply");
});
