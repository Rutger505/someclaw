# someclaw

Custom ZeroClaw web UI, always agent `rocky`. Architecture, install, deploy internals: README.md.

## Rules
- **Two engines per conversation** (`state.engines`, fixed after the first message): ZeroClaw via the gateway, or Claude Code via the Claude Agent SDK in the broker (`server/claude*.ts`: one native `claude` child per active thread, history in `<state>/claude/<id>.json`, transcript `~/.claude/projects/-home-zeroclaw-Source/<id>.jsonl`). Claude output is translated into ZeroClaw-shaped frames (`server/claudeframes.ts`) so the UI has one format. Channels are always ZeroClaw. The gateway stays required (auth, titles, channels).
- **Merge to main**: no PRs, never commit on `main` itself: branch in a worktree `../someclaw-<name>`, commit there, then in the main checkout `git pull --ff-only && git merge --no-ff <branch> && git push`.
- **Never edit the live checkout** (`~/.local/share/someclaw`): a dirty tree there stops updates. Work in a separate clone (`~/Source/someclaw`).
- **Stack**: React + TypeScript + Tailwind in `src/`, bundled by Bun (`build.ts`, no Vite) into `dist/`. `server.ts` serves `dist/`, relays only `POST /api/pair` (+ CLI-only read routes `GET /someclaw/sessions…`, `server/cli.ts`) and runs the broker (`server/`), which owns all gateway traffic; `/someclaw/ws` is the browser's only persistent connection, everything the server pushes goes over it (protocol in `shared/protocol.ts`). No browser calls to the gateway API, no extra SSE/polling.
- **Styling**: Tailwind classes only; `src/styles.css` holds just the `@theme` tokens (ZeroClaw palette, Inter/JetBrains Mono, radius scale) + base. Icons: lucide-react. Messages and composer share one column width. No hand-written CSS, no ad-hoc hex values.
- **Errors**: show real errors in the UI (status, message), no polished copy.
- **Not a full replacement**: anything unbuilt links to the official dashboard.
- **Composer** is a contenteditable (`src/components/Editor.tsx`), never back to a textarea: Firefox Android only gives keyboard/Gboard image paste to contenteditable.
- **Back must stay instant**: any new WebSocket/EventSource/long request registers with `src/lib/away.ts` (closes on leave, reopens on back; Firefox keeps pages with open or still-closing connections out of the back/forward cache). Page loads show the IndexedDB cache (`src/lib/cache.ts`) until the broker's fresh data arrives.
- **Outbox = ZeroClaw's** (claude threads: no outbox/holds/schedule; Ctrl+Enter = SDK `priority:'later'`, queued messages join one next turn) (zeroclaw-patches 0024, `server/outbox.ts`): queued, held at a full window, scheduled, handoffs while busy all go there; one turn per message, never joined (a turn's tool context grows, tokens matter). someclaw never sends them itself. Only join: Enter at a rate-limit hold appends to the last outbox item (`PATCH`); Ctrl+Enter (`enqueue`) and handoffs stay separate. Web items always carry `agent` + the conversation's `model_provider` (ZeroClaw doesn't remember it); channel items never.
- **Gateway API** changes between ZeroClaw releases: check `/api/openapi.json` of the running gateway (`curl -s 127.0.0.1:42617/api/openapi.json`), not memory.

## Develop
- `SOMECLAW_STATE_DIR=/tmp/sc-state bun run dev`: build --watch + server on 42699, real gateway, own state; open pages reload themselves. Stop it by PID, never `pkill -f` (matches your own shell).
- `bun run check` and `bun test` must pass before committing.
- **e2e** (headless Chromium + puppeteer-core): token from a test pairing, set localStorage `zeroclaw_token` + an e2e session id, never a real session. Delete e2e sessions after (`DELETE /api/sessions/<id>`). Test pairings leave a paired device behind.
- Firefox drops files from synthetic ClipboardEvents: e2e paste there via `navigator.clipboard.write` + Ctrl+V.
- Rate limit without a real limit: `SOMECLAW_USAGE_FILE=<fake usage json>` on the dev server; the poll caches, restart dev after editing it. "Now" on a timed outbox item at a full window only shows with extra usage available. Holds are per provider (`shared/limits.ts`): Anthropic windows only for `anthropic.*`. ZeroClaw parks + resumes 429 turns itself (zeroclaw-patches 0020, `rate_limit_wait`); someclaw never resends them.

## Deploy
- Merge into main (main checkout), then `bin/deploy` (~3 s): pushes main, runs `someclaw-update.service` now, checks live checkout + service. The 1-min timer only catches pushes made elsewhere.
- **UI-only** (`src/`, deps): no restart; open pages get the new version over `/someclaw/ws` (`hello`/`version`) and reload when idle.
- **Server code** (`server.ts`, `server/`, `shared/`) or unit changes restart the service. Safe mid-turn, deploy right away (also from inside a turn): the gateway keeps running the turn and the broker reattaches (`attach`, zeroclaw-patches 0004; steering + answers work attached). ZeroClaw restarts: ZeroClaw resumes the turn itself (zeroclaw-patches 0013), the broker reattaches; never resend or forward steers from someclaw. Claude threads: the restart kills the turn; `recoverInflight` resumes the SDK session with a continue prompt (max 2, <15 min).
- Logs: `journalctl --user -u someclaw`, `journalctl --user -u someclaw-update`. Revert = `git revert` + push.
