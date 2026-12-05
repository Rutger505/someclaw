# someclaw

Custom web UI for [ZeroClaw](https://github.com/zeroclaw-labs/zeroclaw), next to the official dashboard instead of replacing it. Always talks to agent `rocky`.

One chat pane, a sidebar with all of rocky's conversations (gateway sessions). Status icons (working, rate-limited/queued, failed, new reply), search (Ctrl+K), plan usage, steering, copy message, reset to here, archive, auto-titles, keyboard shortcuts (Ctrl+/ lists them).

- `server/broker.ts`: owns one gateway `/ws/chat` socket per active conversation, so turns and status survive tab switches, reloads and closed browsers. Browsers talk to it over `/someclaw/ws` (protocol in `shared/protocol.ts`): conversation list, snapshots (history + tool logs + running turn), live events.
  - List = `GET /api/sessions` for agent rocky (polled every 5 s while a browser is open) + `/api/sessions/running`. Empty sessions are hidden. Channel sessions (WhatsApp) are written into directly (zeroclaw-patches 0016, broker "channel conversations"): the socket opens the session key, a message goes into the channel's queue (`accepted` or a refusal code, shown as the composer error), steers a running channel turn, and the reply shows only here. That socket follows every turn of the session (WhatsApp ones too) and reopens with backoff; recent (7 days, max 3) and viewed channel threads keep it open while the broker runs (`shared/channel.ts`). No model choice or reset there. Old forks (`<continued-from>` block) still render. Steers into a running channel turn (WhatsApp or ours) show live from the turn's `steer`/`steer_queued` frames (zeroclaw-patches 0018, replayed in place on attach), one per `message_id` (ours is also shown at `accepted`, whichever comes first); queued ones stay shown as next turn until that channel turn starts and the history has them. Older gateways: only ours, at `accepted`. Channel session ids are fixed per contact; a changed `created_at` drops their archive/title/preview state.
  - A message sent while rocky works goes straight into the running turn (steer, the gateway folds it in). A turn that is just finishing gets a new turn instead. ZeroClaw delivers steers itself (zeroclaw-patches 0013), also into reattached turns and turns waiting to resume; one sent after the turn's last step comes back as `steer_queued` and ZeroClaw runs it as the next turn (on the socket that started the turn, else server-side): the broker never resends it, shows it as queued and follows that turn. Old `<unprocessed-steers>`/`<cut-off-turn>` blocks in history are hidden. Ctrl+Enter (or the queue button next to stop/steer) sends it after the running turn as its own turn instead (outbox): smaller context than a steer.
  - The composer is a plain-text contenteditable, not a textarea: Firefox for Android only offers keyboard image insertion (Gboard clipboard) to contenteditable fields; Gecko hands the image over as a paste event.
  - Usage + queue (`server/usage.ts`): Claude plan usage from the endpoint Claude Code's /usage reads (Claude Code's OAuth token, refreshed via `claude auth status`), polled every 5 min while a browser is open or messages wait, shown above the dashboard link. A rate-limited turn resumes at the reset from the gateway's 429 error frame (`reset_at`, zeroclaw-patches 0012), else the usage endpoint's full window, else after 5 min. While a window is at 100% (or the last 429's reset is ahead), messages aren't sent but queued (`state.resume[id].queued`) and sent at its reset (+1 min), one turn each (outbox, never joined); after a rate-limited turn's auto-resume they follow, one turn each. Edit takes one back into the composer, Now sends right away, cancel puts them all back. `SOMECLAW_USAGE_FILE`: usage JSON from a file (dev/e2e).
  - Search (`server/search.ts`): titles in the browser, messages straight from the session store (read-only, a few MB: LIKE prefilter + JS check per query, ~50 ms). Only user messages (hidden blocks stripped) and rocky's replies, no tool calls. A hit opens the conversation scrolled to that message.
  - Reset to here (`truncateSession` in `server/gateway.ts`): deletes every message after the clicked one, rocky's context included, via `POST /api/sessions/{id}/truncate` `{keep, expected_len}` (zeroclaw-patches 0011). The broker closes its gateway socket so the next turn seeds from the shortened transcript. Refused while a turn runs (409 `turn_running`) or when the stored history no longer matches what the browser showed (409 `history_changed`); errors shown with status + code.
  - Auto-titles (`server/title.ts`): after the first reply, one turn of agent `titler` (cheap, tool-less, defined in zeroclaw-config) in a throwaway session, then `PUT /api/sessions/{id}` with the name. Until then the sidebar shows the first message. Channel sessions: retitled from their latest messages once activity settles (2 min); a rename here or in the dashboard sticks.
  - Cron results: ZeroClaw appends each scheduled run to the conversation the job was made in (zeroclaw-patches 0015): user `[cron:<id> <name>] <prompt>` (shown with a cron badge) + output, then `session_appended` on that session's sockets: the broker refreshes the list and pushes the history (unarchives it). No socket open then: the 5 s list poll sees `message_count` change and pushes a snapshot. Older someclaw posted runs itself (`<cron-run>` blocks): still shown as cron cards.
  - Skills: ZeroClaw pins `read_skill` results + repo AGENTS.md in the history itself (zeroclaw-patches 0010). Older someclaw put `<loaded-skill>` blocks before user messages; those still render hidden with a "sent along" tag.
  - Subagent steps (`shared/subagent.ts`, zeroclaw-patches 0006 `subagent_event` frames): kept with the turn's steps (live turn, attach replay, tool log), so reloads, reattaches and finished turns show them nested under their `spawn_subagent` call. Max 200 calls per subagent, outputs clipped to 10k chars; unknown `parent_call_id` dropped. Turns before this have none.
  - Own state (archive, seen, previews, tool logs: gateway history has no tool calls) as JSON in `~/.local/state/someclaw` (`SOMECLAW_STATE_DIR`). Also keeps the last valid browser token, so turns finish with no browser open.
  - Attachments (`server/uploads.ts`, `shared/attachments.ts`): paperclip, paste or drop. `POST /someclaw/upload` (pairing token, max 100 MB; Bun default body limit 128 MB) saves to `~/.zeroclaw/agents/rocky/workspace/uploads/<date>/` (`SOMECLAW_UPLOAD_DIR`; untracked, outside the config repo whitelist). `/ws/chat` takes text only, so the message carries ZeroClaw's channel media markers: `[IMAGE:<path>]` (vision) or `[Document: <name>] <path>` per line before the text. The UI renders leading markers as chips.
  - Handoffs (`POST /someclaw/send`, pairing token, `{to: id | null, text}` → `{id, action}`): for dev-env `bin/someclaw-thread send` (Claude Code hands work to rocky). Same path as the composer's queue: idle starts a turn, running goes to the outbox; channel sessions the same (written into), `null` starts one. Text in a `<handoff from host>` block: "from Claude Code @ host" chip, rocky's AGENTS.md says how to treat it.
  - Issues (`server/todos.ts`, sidebar section below the conversations and Archived): open GitHub issues of Rutger505 + Rutger505-Org via `gh search issues` (service user's gh auth, max 300, PRs excluded), grouped per repo, newest activity first; first 9 numbered #1-#9 = Ctrl+Shift+1-9. `GET /someclaw/todos` (pairing token), cached in memory 60 s, `?refresh=1` (header icon) skips it; gh failures come back as 502/504 with gh's stderr. Not through the broker: a plain fetch, registered with `away.ts`, IndexedDB copy shown first. Picking one opens the new-conversation slot with a GitHub-like issue view in the message area (`src/components/Issue.tsx`: state, timeline of body + comments in the assistant's Markdown, labels/assignees column on wide screens); `GET /someclaw/todos/issue?repo=&number=` (`gh issue view`, not cached server-side) prefetches it; the IndexedDB copy (`issue:<repo>#<n>`, last 50 kept) shows first with a small "refreshing", a failed refresh keeps it next to the error. The first message carries it as `<issue repo="o/n" number="12" title="…">\n<issueContext markdown>\n</issue>\n\n<typed>` after the attachment markers (`withIssue`/`parseIssueMessage` in `shared/todos.ts`); user bubbles, previews, titles and search strip the block, the bubble shows a `repo#n title` chip that expands the view (same cache + refresh, the sent markdown on failure without a cached copy). Not loaded = no send; the cached copy only once its refresh failed.
  - Drafts (`src/lib/drafts.ts`): composer text + uploaded attachments per conversation live on the server (`state.drafts`), so phone and PC share them; localStorage copy for reloads/outages. Last write wins: a local edit stays dirty until the broker acks it and is pushed again on reconnect; other browsers' drafts don't overwrite a dirty one.
  - New conversation = the URL without `#id` (bookmark / PWA start opens it, never a random chat). Its id is `state.fresh`, the same on every device (shared draft); the first send/queue/schedule moves the sender to `#id` and every browser to a new slot (`fresh` message).
  - PWA: `public/` (manifest, icons) is copied into `dist/` and linked by `build.ts` (Bun's HTML bundler would try to bundle those `<link>`s); served no-cache. No service worker (not needed to install).
- `src/`: React + TypeScript + Tailwind (theme = the ZeroClaw dashboard palette, `src/styles.css`). Pairs via `POST /api/pair`. Keymap in `src/lib/shortcuts.ts`.
- `build.ts`: bundles `src/index.html` with `Bun.build` + `bun-plugin-tailwind` into `dist/` (swapped in atomically). `--watch` for dev.
- `server.ts`: Bun server: serves `dist/`, runs the broker, proxies `/api/*` + `/health` to the gateway (pairing; the gateway has no CORS). `PORT` (default 42618), `ZEROCLAW_GATEWAY` (default `http://127.0.0.1:42617`).

## Develop

```bash
bun install
bun run dev    # build --watch + server on :42699 (SOMECLAW_STATE_DIR=/tmp/... keeps test state out of the live one)
bun run check  # tsc
bun test       # unit tests (*.test.ts)
```

## Install

Lives on the ZeroClaw VM in `~/.local/share/someclaw`, like dev-env. homelab-infrastructure's role `zeroclaw` clones it, runs `install.sh`, opens the port for the reverse proxy and routes https://rocky.homelab.rutgerpronk.com to it (old someclaw.homelab.rutgerpronk.com redirects). By hand:

```bash
git clone git@github.com:Rutger505/someclaw.git ~/.local/share/someclaw
~/.local/share/someclaw/install.sh
```

`install.sh` links `systemd/*` into `~/.config/systemd/user` and enables:

- `someclaw.service`: `bun server.ts`. Logs: `journalctl --user -u someclaw`.
- `someclaw-update.service`: `bin/someclaw-update` pushes local commits, fast-forwards to `origin/main`, reruns `install.sh` (`bun install`, build, units) and restarts `someclaw.service` only if server code (`server.ts`, `server/`, `shared/`) or a unit changed. Refuses a dirty tree or a diverged branch (`journalctl --user -u someclaw-update`).
- `someclaw-update.timer`: runs it every minute (no-op without changes).

## Deploy

`bin/deploy` from the dev clone: pushes main, runs `someclaw-update.service` right away, checks the live checkout and the service. The server watches `dist/` and pushes the hash of `dist/index.html` over SSE (`/someclaw/events`, also sent on connect, so a restart is caught on reconnect); open pages reload when no turn is running and the input is empty.

Restarts mid-turn: the broker keeps only each running turn's prompt + send time (`state.inflight`; the gateway stores the message at turn end). A someclaw restart doesn't stop the turn (the gateway finishes a /ws/chat turn without its socket); a ZeroClaw restart kills it and ZeroClaw resumes it itself (zeroclaw-patches 0013: max 2 resumes, newest step < 15 min; calls in flight not re-run). Either way the broker polls `/api/sessions/running` and sends `attach` (zeroclaw-patches 0004): the gateway replays the turn's frames and streams the rest; `attached` with `pending` = waiting to resume, `resumed`/`attempt` = resumed (the killed run's steps stay, its unfinished calls shown as interrupted; `RESUME_FAILED` ends it). Not running: the reply from history, else "turn lost". Attached turns take steers, answers and stop like any; without a socket (recovering) steers go via `POST /api/sessions/{id}/steer`. Older gateway without attach: waits for the turn to end.

## Use

Open the URL, enter a pairing code (`zeroclaw gateway get-paircode --new`). Its own origin, so it pairs separately from the official dashboard.

No shell at hand: "Ask rocky to approve this browser" shows a 6-digit request code; tell rocky (WhatsApp) `approve pairing <code>`, it runs `bin/pair approve <code>` on the VM (`bin/pair` lists, `bin/pair deny <code>`). Only then does the server mint a pairing code (`get-paircode --new`) and hand it to that browser (it polls with a secret request id), which pairs as usual: the pairing code never goes through chat. Admin endpoints (`/someclaw/pair/admin/*`) are loopback-only (no `X-Forwarded-For`, so not via Caddy); max 5 pending requests, 10 min each, in memory (`server/pairing.ts`).

## Shortcuts

Ctrl+1-9 open conversation 1-9 (sidebar order: newest created first, stable), Ctrl+O new, Ctrl+↑/↓ previous/next, Ctrl+Shift+E archive, F2 rename, Alt+S stop (Esc no longer stops), Ctrl+B sidebar, Ctrl+L focus input, Ctrl+/ help. In the input: Enter send (steers while rocky works), Ctrl+Enter after the running turn. The sidebar shows each number before the title. Browser tabs keep Ctrl+1-9: use an app window (Chromium `--app`, Omarchy web app).

## Not done

- Approvals. The "ZeroClaw dashboard" link opens the official dashboard for everything else.
- Tool calls of turns that ran outside someclaw (or before it kept tool logs) aren't shown: gateway history has none.
