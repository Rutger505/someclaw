import { expect, test } from "bun:test";
import { BACKGROUND_MAX_MS, IDLE_MS, idleDelay, liveBackground, resumePrompt } from "./claudebackground";

test("liveBackground: replace-set of non-ambient tasks, null for other messages", () => {
  const m = { type: "system", subtype: "background_tasks_changed", tasks: [{ description: "cargo test" }, { description: "watcher", ambient: true }, {}] };
  expect(liveBackground(m)).toEqual(["cargo test", "unnamed task"]);
  expect(liveBackground({ type: "system", subtype: "background_tasks_changed", tasks: [] })).toEqual([]);
  expect(liveBackground({ type: "system", subtype: "task_started" })).toBeNull();
  expect(liveBackground({ type: "assistant" })).toBeNull();
});

test("idleDelay: background tasks keep the query up to the cap", () => {
  expect(idleDelay(0)).toBe(IDLE_MS);
  expect(idleDelay(2)).toBe(BACKGROUND_MAX_MS);
});

test("resumePrompt: plain mid-turn, mid-turn with killed tasks, idle with killed tasks", () => {
  expect(resumePrompt()).toBe("[someclaw restarted mid-turn and killed your process; continue where you left off. Tool calls in progress may or may not have completed: check their effect]");
  expect(resumePrompt(["build"])).toContain('Background tasks were killed too and will not notify you: "build"');
  expect(resumePrompt(["build", "tests"], false)).toStartWith('[someclaw restarted and killed your process while background tasks were running: "build", "tests".');
});
