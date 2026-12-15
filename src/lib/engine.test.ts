import { expect, test } from "bun:test";
import { engineLabel, engineState } from "./engine";

const empty = { history: [], turn: [] };

test("engineState: new conversation is editable, engine from the snapshot", () => {
  expect(engineState(null, { ...empty, engine: "claude" }, undefined)).toEqual({ engine: "claude", editable: true });
  expect(engineState(null, empty, undefined)).toEqual({ engine: "zeroclaw", editable: true });
});

test("engineState: fixed once it has messages, a running turn or queued items", () => {
  expect(engineState(null, { history: [{}], turn: [], engine: "claude" }, undefined)).toEqual({ engine: "claude", editable: false });
  expect(engineState(null, { history: [], turn: [{}] }, undefined).editable).toBe(false);
  expect(engineState(null, empty, { status: "running", scheduled: [], outbox: null }).editable).toBe(false);
  expect(engineState(null, empty, { status: "idle", scheduled: [], outbox: { items: [{ id: "a", text: "x", source: "web" }], held: null } }).editable).toBe(false);
});

test("engineState: no snapshot yet = conversation's engine, not editable; channels always zeroclaw", () => {
  expect(engineState(null, null, { engine: "claude", status: "idle", scheduled: [], outbox: null })).toEqual({ engine: "claude", editable: false });
  expect(engineState("whatsapp", { ...empty, engine: "claude" }, undefined)).toEqual({ engine: "zeroclaw", editable: false });
});

test("engineLabel", () => {
  expect(engineLabel("claude")).toBe("Claude Code");
  expect(engineLabel("zeroclaw")).toBe("ZeroClaw");
});
