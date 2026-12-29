# Agent Bridge: project context

## Layout
- `bin/grok-server.mjs`: MCP server Grok Bot launches (stdio, desktop connector).
- `bin/run-job.mjs`: detached runner for one headless run.
- `bin/claude-channel.mjs`: channel server inside a live Claude Code session.
- `bin/agent-bridge.mjs`: the user's CLI. `send`, `wait`, `listen` and `reply` are also run by Claude sessions.
- `src/`: config and privacy gate, jobs, live sessions, messages to bots (`bots.mjs`), Claude and Codex argv builders.
- `skill/SKILL.md`: template that `install-skill` writes into `~/.claude/skills/grok-bots/`.
- State lives in `~/.agent-bridge/` (override with `AGENT_BRIDGE_HOME`): config, jobs, mail, `audit.jsonl` (metadata only).

## Build / Run / Test
- `npm install`, then `npm test` (unit tests, no agent calls). `npm run bench` times the bridge's own overhead.
- `node scripts/smoke.mjs <tool> '<json>' ...` drives grok-server like Grok does and calls real agents. Use `AGENT_BRIDGE_HOME=<scratch dir>` to keep test state out of `~/.agent-bridge`.

## Invariants
- Never spawn through a shell; argv arrays only.
- No mode may add Bash for Claude or `danger-full-access` for Codex.
- Sealed or tierless projects never pass `resolveProject`.
- Nothing reaches a bot from a sealed folder: check on send and again on read.
- The webhook nudge never contains message text, and its key is read only from the Keychain.
- Waiting code watches a bell file (`state.mjs`), with a slow fallback poll. No tight polling loops.
- Every Grok-facing tool returns in under 30 s (Grok's host limit is 60 s).
