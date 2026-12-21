import { expect, test } from "bun:test";
import type { GatewayEvent } from "../../shared/protocol";
import type { Snapshot } from "./broker";
import { withIssue, type IssueDetail } from "../../shared/todos";
import { buildItems, type Item, type Tool } from "./items";

const snap = (p: Partial<Snapshot>): Snapshot => ({ id: "c", history: [], tools: [], turns: [], turn: [], historyError: null, model: null, ...p });
const sub = (event: GatewayEvent, parent_call_id = "toolu_1"): GatewayEvent => ({ type: "subagent_event", parent_call_id, event });
const tools = (items: Item[]) => items.flatMap((x) => (x.kind === "tools" ? x.tools : [])) as Tool[];

const running: GatewayEvent[] = [
  { type: "user", content: "go" },
  { type: "tool_call", id: "toolu_1", name: "spawn_subagent", args: { prompt: "look" } },
  sub({ type: "subagent_start", run_id: "r" }),
  sub({ type: "tool_call", id: "toolu_9", name: "shell", args: { command: "ls" } }),
  sub({ type: "tool_result", id: "toolu_9", name: "shell", output: "a\nb" }),
  sub({ type: "tool_call", id: "toolu_10", name: "file_read", args: { path: "x" } }),
];

test("running turn: steps nest under the spawn_subagent call, not as own tool calls", () => {
  const t = tools(buildItems(snap({ turn: running })));
  expect(t.map((x) => x.name)).toEqual(["spawn_subagent"]);
  expect(t[0]!.sub).toEqual({
    ended: false,
    steps: [
      { id: "toolu_9", name: "shell", args: { command: "ls" }, output: "a\nb" },
      { id: "toolu_10", name: "file_read", args: { path: "x" } },
    ],
  });
});

test("failed end carries the error; finished turn from the tool log shows the steps", () => {
  const events = [...running.slice(1), sub({ type: "subagent_end", success: false, error: "boom" }), { type: "tool_result", id: "toolu_1", name: "spawn_subagent", output: "failed" }];
  const items = buildItems(snap({ history: [{ role: "user", content: "go" }, { role: "assistant", content: "done" }] as Snapshot["history"], tools: [{ at: 1, events }] }));
  const t = tools(items)[0]!;
  expect(t.output).toBe("failed");
  expect(t.sub).toMatchObject({ ended: true, success: false, error: "boom" });
  expect(t.sub!.steps.length).toBe(2);
});

test("unknown parent and malformed frames are ignored", () => {
  const items = buildItems(snap({ turn: [...running.slice(0, 2), sub({ type: "tool_call", id: "z", name: "shell" }, "toolu_404"), { type: "subagent_event", parent_call_id: "toolu_1" }] }));
  expect(items.some((x) => x.kind === "meta")).toBe(false);
  expect(tools(items)[0]!.sub).toBeUndefined();
});

test("truncated marker", () => {
  const t = tools(buildItems(snap({ turn: [...running, sub({ type: "truncated", limit: 200 })] })))[0]!;
  expect(t.sub!.truncated).toBe(200);
});

test("send time: live user events carry the broker's time, stored messages the gateway's", () => {
  const live = buildItems(snap({ turn: [{ type: "user", content: "hi", time: "2026-11-24T18:06:24.000Z" }] }));
  expect(live[0]).toMatchObject({ kind: "user", sent: "2026-11-24T18:06:24.000Z" });
  const stored = buildItems(snap({ history: [{ role: "user", content: "hi", created_at: "2026-11-24T18:06:24.123456789Z" }] }));
  expect(stored[0]).toMatchObject({ kind: "user", sent: "2026-11-24T18:06:24.123456789Z" });
});

test("cron: ZeroClaw's appended run shows a badge, an old posted run still a cron card", () => {
  const items = buildItems(
    snap({
      history: [
        { role: "assistant", content: "pong", created_at: "t0", cron: { job: "j1", name: "ping", run: 7, status: "ok", at: "t0" } },
        { role: "user", content: "Summarise", created_at: "t1", cronJob: { job: "j2", name: "nightly" } },
        { role: "assistant", content: "done", created_at: "t2" },
      ],
    }),
  );
  expect(items[0]).toMatchObject({ kind: "cron", text: "pong", cron: { name: "ping" } });
  expect(items[1]).toMatchObject({ kind: "user", text: "Summarise", cronJob: { job: "j2", name: "nightly" } });
  expect(items[2]).toMatchObject({ kind: "agent", text: "done" });
});

test("turn_timeout error frame: real error with its budget", () => {
  const items = buildItems(snap({ turn: [{ type: "user", content: "go" }, { type: "error", code: "turn_timeout", budget_secs: 600 }] }));
  expect(items.at(-1)).toEqual({ kind: "meta", text: "error: turn_timeout: turn hit the 600 s wall clock", error: true });
});

test("streamed reply gets the done frame's time", () => {
  const s = { history: [], tools: [], turns: [], turn: [{ type: "chunk", content: "hey" }, { type: "done", time: "2026-12-05T23:00:00Z" }] } as unknown as Snapshot;
  expect(buildItems(s).at(-1)).toMatchObject({ kind: "agent", text: "hey", sent: "2026-12-05T23:00:00Z" });
});

test("user message with an <issue> block: item.issue set, text without the block", () => {
  const detail: IssueDetail = { repo: "Rutger505/someclaw", number: 7, title: 'Fix "x" & y', url: "https://github.com/Rutger505/someclaw/issues/7", state: "OPEN", labels: [], assignees: [], author: "Rutger505", createdAt: "2026-12-01T10:00:00Z", body: "Steps:\n1. open", comments: [] };
  const items = buildItems(snap({ history: [{ role: "user", content: withIssue(detail, "test"), created_at: "2026-12-11T21:00:00Z" }] }));
  const user = items.find((x) => x.kind === "user");
  expect(user?.kind === "user" && user.text).toBe("test");
  expect(user?.kind === "user" && user.issue).toMatchObject({ repo: detail.repo, number: 7, title: detail.title, url: detail.url });
  expect(user?.kind === "user" && user.issue?.context).toContain("Steps:\n1. open");
});

test("claude: Agent call nests its subagent steps + TodoWrite plan; queued user frame is a next-turn steer", () => {
  const items = buildItems(snap({
    turn: [
      { type: "user", content: "do it" },
      { type: "tool_call", id: "toolu_a", name: "Agent", args: { description: "Explore", prompt: "look" } },
      sub({ type: "tool_call", id: "toolu_t", name: "TodoWrite", args: { todos: [{ content: "Read", status: "in_progress", activeForm: "Reading" }] } }, "toolu_a"),
      sub({ type: "tool_call", id: "toolu_b", name: "Bash", args: { command: "ls" } }, "toolu_a"),
      sub({ type: "tool_result", id: "toolu_b", name: "Bash", output: "x" }, "toolu_a"),
      sub({ type: "subagent_end", success: true }, "toolu_a"),
      { type: "user", content: "later", steer: true, next_turn: true, uuid: "u1" },
    ],
  }));
  const agent = tools(items).find((t) => t.name === "Agent")!;
  expect(agent.sub?.steps.map((s) => s.name)).toEqual(["TodoWrite", "Bash"]);
  expect(agent.sub?.ended).toBe(true);
  expect((agent.sub?.steps[0]!.args as { todos: unknown[] }).todos).toHaveLength(1);
  const last = items.at(-1)!;
  expect(last).toMatchObject({ kind: "user", text: "later", steer: true, nextTurn: true });
});

test("claude: AskUserQuestion tool result closes its still-open questions", () => {
  const items = buildItems(snap({
    turn: [
      { type: "tool_call", id: "toolu_q", name: "AskUserQuestion", args: { questions: [{ question: "A?" }, { question: "B?" }] } },
      { type: "ask_user", request_id: "toolu_q#0", question: "A?", choices: ["x", "y"] },
      { type: "ask_user_answered", request_id: "toolu_q#0", answer: "x" },
      { type: "ask_user", request_id: "toolu_q#1", question: "B?", choices: [] },
      { type: "tool_result", id: "toolu_q", name: "AskUserQuestion", output: "The user did not answer" },
    ],
  }));
  const asks = items.filter((x) => x.kind === "ask");
  expect(asks).toHaveLength(2);
  expect(asks[0]).toMatchObject({ open: false, answer: "x" });
  expect(asks[1]).toMatchObject({ open: false, outcome: "The user did not answer" });
});

const call = (id: string): GatewayEvent => ({ type: "tool_call", id, name: "Bash", args: {} });
const result = (id: string): GatewayEvent => ({ type: "tool_result", id, name: "Bash", output: id });
const narrated: GatewayEvent[] = [{ type: "chunk", content: "Looking" }, call("a"), call("b"), result("a"), result("b"), { type: "chunk", content: "Now fixing" }, call("c"), result("c")];
const shape = (items: Item[]) => items.map((x) => (x.kind === "tools" ? x.tools.map((t) => `${t.id}=${t.output}`).join() : "text" in x ? x.text : x.kind));

test("text between tool calls stays and splits them into batches, live and from the tool log", () => {
  const live = buildItems(snap({ turn: [...narrated, { type: "chunk", content: "Done" }, { type: "done", full_response: "Done", time: "t" }] }));
  expect(shape(live)).toEqual(["Looking", "a=a,b=b", "Now fixing", "c=c", "Done"]);
  expect(live[0]).toMatchObject({ step: true });
  expect(live[0]).not.toHaveProperty("sent");
  expect(live.at(-1)).toMatchObject({ sent: "t" });
  const stored = buildItems(snap({ history: [{ role: "user", content: "go" }, { role: "assistant", content: "Done" }] as Snapshot["history"], tools: [{ at: 1, events: narrated }] }));
  expect(shape(stored)).toEqual(["go", "Looking", "a=a,b=b", "Now fixing", "c=c", "Done"]);
});

test("reply that never streamed still shows after narration", () => {
  expect(shape(buildItems(snap({ turn: [...narrated, { type: "done", full_response: "Done" }] }))).at(-1)).toBe("Done");
});

test("blank text doesn't split a batch, a late result finds its call in an earlier one", () => {
  expect(shape(buildItems(snap({ turn: [call("a"), { type: "chunk", content: "\n\n" }, call("b"), { type: "chunk", content: "Next" }, call("c"), result("a")] })))).toEqual(["a=a,b=undefined", "Next", "c=undefined"]);
});

test("optimistic user event renders as a pending bubble", () => {
  expect(buildItems(snap({ turn: [{ type: "user", content: "hi", pending: true }] }))).toMatchObject([{ kind: "user", text: "hi", pending: true }]);
});
