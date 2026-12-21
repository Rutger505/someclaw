# someclaw: agent notes

Custom ZeroClaw web UI (Bun + React 19 + TS + Tailwind v4), always agent `rocky`, next to the official dashboard. README = every feature in depth (gateway endpoints/frames, timings, which zeroclaw-patches number): read the matching bullet before changing a feature. This file = where and how to change things.

## Commands

```bash
bun install
bun run check                    # tsc --noEmit (no linter/formatter), must pass
bun test --only-failures         # all *.test.ts, must pass
bun test server/outbox.test.ts   # one file
bun test -t "cron run"           # names matching
bun run build                    # one-off build into dist/
SOMECLAW_STATE_DIR=/tmp/sc-state bun run dev   # Develop
```

## Map

- `server.ts`: `Bun.serve` on `PORT` (42618). Routes: `/someclaw/ws` (upgrade → `broker.websocket`, token via `authorize`), `POST /api/pair` relay (gateway has no CORS), every other `/api/*` + `/health` → 404 on purpose, `/someclaw/{reload,send,archive,version,upload,todos,todos/issue,pair/request,pair/admin}`, `/someclaw/sessions…` (`server/cli.ts`), static `dist/` (bundles immutable; `index.html` + `public/` no-cache, `index.html` gets a `someclaw-version` meta). Watches the repo dir for build.ts's `dist` rename → hash of `dist/index.html` → `setVersion`. SIGTERM: `flush()` state + `closeAll`.
- `server/broker.ts` (~2650 lines, all gateway traffic; sections by `// ----------` headers):
  - top: `Conv` per conversation (`conv(id)`), `clients`, `send(ws, ServerMsg)`; conversation list: `toConversation` (gateway session or claude meta → `Conversation`), `conversations`, `broadcastList`, `refresh` (polls `/api/sessions` + running, adopts turns, backfills previews/issues/titles), `markSeen`, `forgetIfRecreated`.
  - history: `history`, `snapshot`, `pushSnapshot`, `appended` (`session_appended`: cron runs).
  - turns: `emit` (event → viewing browsers), `record` (keeps it in `c.turn`), `upstream` (opens `/ws/chat` via `chatSocket`, model fixed per socket), `onEvent` → `onFrame` (frame switch: steps into `c.tools`, `done`/`aborted`/`error` → `finish`), `shellRan` (gh writes → issues), `steerQueued`, `answer`, `finish` (tool log + turn model to state, inflight dropped, snapshot pushed, title), `begin`, `startTurn`.
  - claude engine: `engineOf`/`setEngine`, `claudeConv`, `startClaude`, `claudeSend`, `foldIn`, `onClaude` (SDK msg → `Translator` → `onFrame`), `claudeResult`, `claudeEnded`, `claudeAbort`, `claudeAsk`/`claudeAnswer`, `armClaudeRateLimitResume`, `claudeRecover`.
  - channels (WhatsApp, 0016): `watchChannels`, `onChannelEvent`, `onChannelAttached`, `channelSend`, `channelSteer`, `channelClosed`.
  - restarts mid-turn: `recover`, `attach`/`onAttached`/`attachFailed`, `replied`, `lost`, `recoverInflight`, `adoptRunning`.
  - rate limits (0020): `refreshLimits`, `providerOf`, `parkedFrame`, `onParked`, `unparked`, `armParkCheck`, `broadcastUsage`.
  - outbox (0024 + someclaw's for claude threads): `OutboxStore` `gwStore`/`localStore`/`storeFor`, `setOutbox`/`syncOutbox`/`refreshOutboxes`, `migrate` + `legacyItems`/`dropLegacy`, `onOutbox`, `onOutboxSent`/`startOutboxTurn`, `outboxAdd`, `retargetOutbox`, `holdMessage`, `schedule`, `claudeDispatch`/`claudeAfterTurn`.
  - titles: `backfillTitles`, `channelNeedsTitle`, `autoTitle`.
  - browser messages: `sendText` (routing: claude → `claudeSend`; channel command; idle → hold / `channelSend` / `startTurn`; running → `steerRest` while recovering, open question → `answer`, else steer on the socket), `enqueue`, `steerRest`, `rotateFresh`, exported `post`/`archive`/`claudeCli`/`archivedThreads` (script routes), `handle(ws, ClientMsg)` (one `case` per client message).
  - glue: `authorize`, `setVersion`, `onTodos`/`onConfig`/`onModels` broadcasts, `watchersChanged`, `websocket` (`open` sends hello/drafts/usage/config/models/todos; `message` = ack/done/rejected by nonce, replays deduped via `Nonces`).
- `server/gateway.ts`: `GATEWAY`, `AGENT`, `api()`, `chatSocket`, `checkToken`/`tokenValid`, `truncateSession` (reset to here), `GatewaySession`.
- `server/state.ts`: `state` (`State`: archived, seen, titled, previews, issues, models, engines, drafts, inflight, fresh, token, claude, claudeOutbox, legacy resume/outbox/scheduled), `save()` (200 ms debounce), `flush()`, per-conversation files `tools/` (`readTools`/`appendTools`/`truncateTools`) + `turns/` (`readTurns`/`appendTurn`), `Inflight`.
- `server/outbox.ts`: ZeroClaw outbox REST client `outboxClient`, `enqueueBody`, `toUi`, `retargetItems`, `migrateLegacy`, `OutboxError`.
- Claude engine: `server/claude.ts` (`ClaudeSession` = one SDK query/`claude` child, `buildOptions`, `systemAppend` + `claude-prompt.md`, `userContent`, `repoRulesHooks`, `CLAUDE_MODEL`/`CLAUDE_CWD`, `closeAll`), `reporules.ts` (`RepoRules`: repo CLAUDE.md/AGENTS.md once per context, `toolPaths`/`bashPaths`, trusted owners), `claudeframes.ts` (`Translator`: SDK msgs → gateway-shaped frames), `claudequeue.ts` (`Pending`: steers not taken in yet), `localoutbox.ts` (`LocalOutbox`, `due`: someclaw's outbox for claude threads, `state.claudeOutbox`), `claudeask.ts` (AskUserQuestion → `ask_user` frames), `claudestore.ts` (`ClaudeStore`: history `<state>/claude/<id>.json`, search), `clauderatelimit.ts`, `claudebackground.ts` (background tasks: idle delay, restart resume prompt).
- Other server modules: `nonces.ts` (`Nonces`: recent nonce → outcome, replays answered not rerun), `questions.ts` (`Questions`, ask_user deadlines), `config.ts` (gateway reload-status/drift poll, model profiles, `reload`), `usage.ts` (plan usage poll, `SOMECLAW_USAGE_FILE`), `search.ts`, `title.ts` (`generateTitle`, titler agent), `todos.ts` (sidebar issues via `gh`, issue routes) + `ghwrites.ts` (gh issue writes in shell commands), `uploads.ts`, `pairing.ts` (approval pairing for `bin/pair`), `cli.ts` (`gatewayPath` allowlist, `relay`).
- `shared/` (server + UI; a change restarts the service): `protocol.ts` (`ClientMsg`, `ServerMsg`, `Conversation`, `HistoryMessage`, `GatewayEvent`, `Engine`, parsers `parseCron`/`parseSkills`/`parseHandoff`/`parseResume`/`stripCutOff`/`stripSteers`/`assistantParts`/`plainText`), `frames.ts` (`errorText`, `rateLimited`, `doneUsage`), `limits.ts` (`holdFor`, `engineHold`, `parseParked`), `channel.ts`, `commands.ts` (`channelCommand`, `webCommand`), `config.ts`, `resume.ts` (`attachKind`), `steps.ts`, `subagent.ts` (`keepSubagentEvent`), `todos.ts` (issue types, `<issue>` block), `attachments.ts`.
- `src/`: `index.html`, `main.tsx`, `styles.css` (`@theme` tokens only), `App.tsx` (`App` pairing gate, `Shell` layout + `useShortcuts` handler, `Help` overlay, `Pair`, `ApprovalPair`, `DASHBOARD_URL`).
- `src/components/`: `Chat.tsx` (`Chat`: message list + composer, `RowBody` per `Item` kind, `Ask`, `TurnInfo`, `ParkedCard`, `OutboxList`, `ScheduledList`, `useCacheWarning`), `Sidebar.tsx` (`Sidebar`, `Row`, `StatusIcon`, `UsagePanel`, `Issues`, search `Results`, `convTitle`), `Tools.tsx` (`ToolGroup`, `Ticker`, `ToolLine`, `SubagentSteps`, `Plan`), `Editor.tsx` (composer), `Attachments.tsx`, `Issue.tsx`, `Markdown.tsx`, `ModelSelector.tsx`, `EngineSelector.tsx`, `ReloadBanner.tsx`.
- `src/lib/`: `broker.ts` (`useBroker`: the one socket, `receive` switch on `ServerMsg`, IndexedDB cache of the base state, `deliver` with nonce + resend after reconnect, returns list/snap with the optimistic overlay), `actions.ts` (`onLost`/`expired`/`resendMsg`: unanswered actions across socket losses, `GIVE_UP_MS`), `optimistic.ts` (`patchFor`, `addPatch`, `reflected`, `applyList`/`applySnap`, `failure`), `items.ts` (`buildItems`: snapshot → `Item[]`), `toolbrief.ts` (`brief`: tool row summary), `shortcuts.ts` (`KEYMAP`, `Action`, `COMPOSER_KEYS`), `groups.ts` (sidebar sections/order, `needsAttention`), `nav.ts` (route reducer), `pushed.ts` (version/config/models stores), `todos.ts` (`useTodos`, `useIssue`), `drafts.ts`, `cache.ts`, `away.ts`, `reconnect.ts`, `outbox.ts`, `promptcache.ts`, `notify.ts`, `scroll.ts`, `time.ts`, `engine.ts`, `gateway.ts` (pair/upload HTTP), `autodismiss.ts`, `reloadstatus.ts`, `useVersionReload.ts`.
- `build.ts` (Bun.build + tailwind into `dist.tmp/`, copies `public/` = PWA manifest + icons, one rename to `dist/`; `--watch` on src/shared/public), `install.sh` (deps, build, links `systemd/*` units), `bin/deploy`, `bin/someclaw-update` (live-checkout updater), `bin/pair`, `systemd/` (`someclaw.service`, `someclaw-update.{service,timer}`).

## Data flow

- Send: Editor → `Chat` → `deliver({type:"send"|"enqueue"|"answer"…, nonce})` over `/someclaw/ws` → `handle` → `sendText`/`enqueue`/`answer` → gateway `/ws/chat` `message` (new turn or steer), REST steer/outbox, or `ClaudeSession.push`. Browser gets `ack`, then `done`/`rejected` (text back into the composer).
- Frames: gateway socket → `onEvent` → `onFrame` → `record` → `emit` (`event` to viewers) → `useBroker` appends to `snap.turn` → `buildItems` → `Chat`. `done` → `finish` → state files + `pushSnapshot` + `broadcastList`.
- Claude: `ClaudeSession` handlers → `onClaude` → `Translator.translate` → same `onFrame` path; `claudeResult`/`claudeEnded` end the turn; history in `ClaudeStore`.
- Outbox: `outboxAdd`/`holdMessage`/`schedule` → ZeroClaw REST; `outbox` frames + list poll → `setOutbox` → `Conversation.outbox`/`scheduled`; `outbox_sent` → `startOutboxTurn` (followed via attach).
- Page load: IndexedDB (`list2`, `snap:<id>`) shown stale → socket `hello` (version), `drafts`, `conversations`, `usage`, config/models/todos → `subscribe` → `snapshot`.
- Deploy: build swaps `dist/` → server re-hashes → `version` push → `useVersionReload` reloads when idle.

## Recipes

- **Server → browser push data**: type in `ServerMsg` (protocol.ts) → broker `send`/broadcast (on connect in `websocket.open` if it has a cached value) → `receive` case in `src/lib/broker.ts` → store (`pushed.ts` style) or state → component. Never an HTTP route/SSE for the browser. Test: pure parse/decision fn in `shared/` + `*.test.ts`.
- **Browser → server action**: `ClientMsg` variant `& Delivered` → `handle` case (use `fail` for refusals so the nonce gets `rejected`; must be safe to answer from `Nonces` on a resend) → `deliver` call in the UI (never a raw socket send). Instant UI: `Patch` kind in `src/lib/optimistic.ts` (`patchFor`, `reflected`, apply). Same test rule: `optimistic.test.ts`.
- **Frame kind / message rendering**: broker `onFrame` (keep? `STEP_TYPES` for the tool log) → `items.ts` `addEvent`/`Item` kind → `Chat.tsx` `RowBody`. Claude parity: emit it from `Translator`. Test: `src/lib/items.test.ts`, `server/claudeframes.test.ts`.
- **Tool row summary**: `brief()` case in `src/lib/toolbrief.ts` (Claude Code tool names, generic fields for ZeroClaw's). Test: `toolbrief.test.ts`.
- **Keyboard shortcut**: `Action` + `KEYMAP` row in `src/lib/shortcuts.ts` (help overlay follows) → `useShortcuts` case in `App.tsx` `Shell` (composer keys: `Editor`/`Chat`, list in `COMPOSER_KEYS`) → README "Shortcuts". Test: `shortcuts.test.ts` (`matchAction`).
- **Sidebar / conversation list**: data on `Conversation` (protocol.ts) filled in `toConversation`; sections/order in `src/lib/groups.ts`; look in `Sidebar.tsx` `Row`/`StatusIcon`. Test: `groups.test.ts`.
- **Script route** (`/someclaw/*` for `bin/` or dev-env `someclaw-thread`): branch in `server.ts` `fetch` with `authorize(bearer(req))` → logic exported from broker (like `post`/`archive`) or own module; read-only gateway GETs: allowlist in `cli.ts` `gatewayPath`. Test: `server/cli.test.ts`.
- **Persisted state**: field in `State` + default in the `state` initializer (old files lack it) → mutate + `save()`; big per-conversation data in its own dir like `tools/`; removed keys into the drop list there. Legacy keys stay readable.
- **Claude-engine parity**: broker claude section (`claudeSend`, `onClaude`, `claudeResult`, `claudeAbort`, …) + `Translator`/`ClaudeSession`/`ClaudeStore`; zeroclaw-only features (reset, model picker) are refused server-side and hidden in `Chat.tsx` behind `claude` (from `engineState`, `src/lib/engine.ts`). Test: matching `server/claude*.test.ts`, `engine.test.ts`.
- **Feature needing a zeroclaw-patches change**: patch first (zeroclaw-patches skill) → broker/gateway call, check `/api/openapi.json` → README bullet naming the patch number.
- **Gateway config / models**: poll + parse in `server/config.ts` + `shared/config.ts` → `onConfig`/`onModels` broadcast → `pushed.ts` → `ReloadBanner`/`ModelSelector`. Test: `shared/config.test.ts`, `reloadstatus.test.ts`.

## Rules

- **Merge to main**: no PRs, never commit on `main` itself: branch in a worktree `../someclaw-<name>`, commit there, then in the main checkout `git pull --ff-only && git merge --no-ff <branch> && git push`.
- **Never edit the live checkout** (`~/.local/share/someclaw`): a dirty tree there stops updates. Work in a separate clone (`~/Source/someclaw`).
- **Broker owns all gateway traffic**; `/someclaw/ws` is the browser's only persistent connection, everything pushed goes over it. No browser calls to the gateway API (only the `POST /api/pair` relay), no proxied routes, no extra SSE/polling. The gateway stays required (auth, titles, channels).
- **Two engines per conversation** (`state.engines`, fixed after the first message): ZeroClaw via the gateway, or Claude Code via the Claude Agent SDK in the broker (one native `claude` child per active thread, history `<state>/claude/<id>.json`, transcript `~/.claude/projects/-home-zeroclaw-Source/<id>.jsonl`). Claude output → ZeroClaw-shaped frames (`claudeframes.ts`): the UI has one format. Channels are always ZeroClaw.
- **Outbox = ZeroClaw's** (zeroclaw-patches 0024, `server/outbox.ts`): queued, held at a full window, scheduled, handoffs while busy all go there; one turn per message, never joined (a turn's tool context grows, tokens matter). someclaw never sends them itself. Only join: Enter at a rate-limit hold appends to the last outbox item (`PATCH`); Ctrl+Enter (`enqueue`) and handoffs stay separate. Web items always carry `agent` + the conversation's `model_provider` (ZeroClaw doesn't remember it); channel items never. Claude threads: someclaw's own outbox (`server/localoutbox.ts`, same item shape + rules, same UI), sent by the broker (`claudeDispatch`, after a turn / at `send_at` / at startup), paused after a failed/stopped turn; broker code goes through `storeFor(id)` (`OutboxStore`: ZeroClaw REST or local), not `gwOutbox` directly.
- **Legacy formats stay parsed**: `<cut-off-turn>`, `<unprocessed-steers>`, `<cron-run>`, `<loaded-skill>`, resume text, legacy `state.outbox`/`scheduled`/`resume` (migrated by `migrateLegacy`). Old conversations still contain them: keep that code in refactors.
- **Styling**: Tailwind classes only; `src/styles.css` holds just the `@theme` tokens (ZeroClaw palette, Inter/JetBrains Mono, radius scale) + base. Icons: lucide-react. Messages and composer share one column width (`COLUMN`). No hand-written CSS, no ad-hoc hex values.
- **Errors**: show real errors in the UI (status, message), no polished copy.
- **Not a full replacement**: anything unbuilt links to the official dashboard (`DASHBOARD_URL`).
- **Composer** is a contenteditable (`Editor.tsx`), never back to a textarea: Firefox Android only gives keyboard/Gboard image paste to contenteditable.
- **Back must stay instant**: any new WebSocket/EventSource/long request registers with `src/lib/away.ts` `onAway` (closes on leave, reopens on back; Firefox keeps pages with open or still-closing connections out of the back/forward cache). Page loads show the IndexedDB cache (`src/lib/cache.ts`) until the broker's fresh data arrives.
- **Gateway API** changes between ZeroClaw releases: check `/api/openapi.json` of the running gateway (`curl -s 127.0.0.1:42617/api/openapi.json`), not memory.
- **Tests cover pure functions only** (`bun:test`, next to the code in `server/`, `shared/`, `src/lib/`); broker + components have none. New logic: pull it out into a pure fn there and test that.
- **Docs**: user-visible feature → README bullet (patch number if any). Moving/renaming a file or key function → update Map/Recipes here in the same change. README holds the depth; don't duplicate it here.

## Develop

- `SOMECLAW_STATE_DIR=/tmp/sc-state bun run dev`: build --watch + server on 42699, real gateway, own state (the default dir is the live one); open pages reload themselves. Stop it by PID, never `pkill -f` (matches your own shell).
- Env: `PORT`, `ZEROCLAW_GATEWAY` (`http://127.0.0.1:42617`), `SOMECLAW_STATE_DIR`, `SOMECLAW_UPLOAD_DIR`, `SOMECLAW_CLAUDE_MODEL`/`_CWD`, `SOMECLAW_TRUSTED_OWNERS`, `SOMECLAW_TITLE_AGENT`, `SOMECLAW_USAGE_FILE`, `CLAUDE_CREDENTIALS`, `CLAUDE_BIN`. Rocky's workspace (reaches Claude threads via `~/.claude/CLAUDE.md`, zeroclaw-config `agent-instructions/`) and the titler agent live in `~/Source/zeroclaw-config`.
- `bun run check` and `bun test` must pass before committing.
- **e2e** (headless Chromium + puppeteer-core): token from a test pairing, set localStorage `zeroclaw_token` + an e2e session id, never a real session. Delete e2e sessions after (`DELETE /api/sessions/<id>`). Test pairings leave a paired device behind.
- Rate limit without a real limit: `SOMECLAW_USAGE_FILE=<fake usage json>` on the dev server; the poll caches, restart dev after editing it. "Now" on a timed outbox item at a full window only shows with extra usage available. Holds are per provider (`shared/limits.ts`): Anthropic windows only for `anthropic.*`. ZeroClaw parks + resumes 429 turns itself (zeroclaw-patches 0020, `rate_limit_wait`); someclaw never resends them.

## Deploy

- Merge into main (main checkout), then `bin/deploy` (~3 s): pushes main, runs `someclaw-update.service` now, checks live checkout + service. The 1-min timer only catches pushes made elsewhere.
- **UI-only** (`src/`, deps): rebuilt, no restart; open pages get the new version over `/someclaw/ws` (`hello`/`version`) and reload when idle.
- **Server code** (`server.ts`, `server/`, `shared/`) or `systemd/` changes restart the service. Safe mid-turn, deploy right away (also from inside a turn): the gateway keeps running the turn and the broker reattaches (`attach`, zeroclaw-patches 0004; steering + answers work attached). ZeroClaw restarts: ZeroClaw resumes the turn itself (zeroclaw-patches 0013), the broker reattaches; never resend or forward steers from someclaw. Claude threads: the restart kills the turn; `claudeRecover` (via `recoverInflight`) resumes the SDK session with a continue prompt (max 2, <15 min).
- Logs: `journalctl --user -u someclaw`, `journalctl --user -u someclaw-update`. Revert = `git revert` + push.

## Pitfalls

- Importing `server/state.ts` creates dirs in `SOMECLAW_STATE_DIR`, default `~/.local/state/someclaw` = the live server's state: always set it for dev runs and scripts.
- Any `shared/` change is a server change (restart on deploy), even if only the UI imports it.
- Firefox drops files from synthetic ClipboardEvents: e2e paste there via `navigator.clipboard.write` + Ctrl+V.
