import { expect, test } from "bun:test";
import { parseConfigStatus, parseModelConfig } from "./config";

test("parseConfigStatus: queued records deduped, other outcomes dropped, drift with secret flag", () => {
  const status = {
    pending_reload: true,
    application: {
      records: [
        { path: ["agents", "rocky", "model_provider"], outcome: "queued_for_reload" },
        { path: ["agents", "rocky", "model_provider"], outcome: "queued_for_reload" },
        { path: ["gateway", "port"], outcome: "applied" },
      ],
    },
  };
  const drift = { drifted: [{ path: "channels.whatsapp", secret: true }, { path: "cron.x" }] };
  expect(parseConfigStatus(status, drift)).toEqual({
    pendingReload: true,
    pending: ["agents.rocky.model_provider"],
    drifted: [{ path: "channels.whatsapp", secret: true }, { path: "cron.x", secret: false }],
  });
});

test("parseConfigStatus: pending_reload without records (older gateways) keeps the flag; nothing pending drops stale records", () => {
  expect(parseConfigStatus({ pending_reload: true }, { drifted: [] })).toEqual({ pendingReload: true, pending: [], drifted: [] });
  const stale = { pending_reload: false, application: { records: [{ path: ["a"], outcome: "queued_for_reload" }] } };
  expect(parseConfigStatus(stale, {})).toEqual({ pendingReload: false, pending: [], drifted: [] });
  expect(parseConfigStatus(null, null)).toEqual({ pendingReload: false, pending: [], drifted: [] });
});

test("parseModelConfig: profiles sorted by family/model/alias, ttls, default ref", () => {
  const list = {
    entries: [
      { path: "providers.models.openai.fast", value: "gpt-5-mini" },
      { path: "providers.models.anthropic.opus", value: "claude-opus" },
      { path: "providers.models.anthropic.opus.cache_ttl", value: "1h" },
      { path: "providers.models.anthropic.haiku", value: "claude-haiku" },
      { path: "providers.models.anthropic.haiku.model", value: "claude-haiku" },
      { path: "providers.models.anthropic.opus.model", value: "claude-opus" },
      { path: "providers.models.anthropic.opus.api_key", value: "***" },
    ],
  };
  const r = parseModelConfig(list, { value: "anthropic.opus" });
  expect(r.options.map((o) => o.ref)).toEqual(["anthropic.haiku", "anthropic.opus"]);
  expect(r.options[1]).toEqual({ ref: "anthropic.opus", family: "anthropic", alias: "opus", model: "claude-opus" });
  expect(r.ttls).toEqual({ "anthropic.opus": "1h" });
  expect(r.defaultRef).toBe("anthropic.opus");
});

test("parseModelConfig: empty or unset default is null, junk input gives no options", () => {
  expect(parseModelConfig({ entries: [] }, { value: "" }).defaultRef).toBeNull();
  expect(parseModelConfig(undefined, { value: null })).toEqual({ options: [], defaultRef: null, ttls: {} });
});
