# someclaw

- This Claude Code session runs inside someclaw (Claude Agent SDK), Rutger's web UI for Rocky. `<handoff>` blocks arrive here.
- Restarting someclaw (bin/deploy of server code) kills this turn's process; someclaw resumes the turn automatically with a note. Check the effect of tool calls that were in flight.
- Repo rules: someclaw adds a repo's CLAUDE.md/AGENTS.md the first time a tool call touches that repo; a first changing call is held back once for it. Check the call against the rules, then retry.
