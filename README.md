# Grok Agent Bridge

Let your [Grok Bots](https://docs.x.ai/grok-bot/get-started) and your Claude Code or Codex sessions talk to each other, on your own Mac.

- **Grok asks.** "Ask Claude what's left on the packing app." The bridge starts a read-only Claude Code or Codex run in a project you allowed and returns the answer.
- **Claude reports.** "Send the finished part specs to my 3D modeling bot." The message goes to that bot, and its reply comes back into the Claude session that sent it.
- **Grok messages a session you have open.** Shopping lists, change requests, answers to a question.

It passes text. Bots get read access to the projects you name and nothing else, unless you turn on editing for one.

There is no server to host and no API key to create. It runs as an MCP connector inside the Grok Bot desktop app, and stores messages in `~/.agent-bridge`.

Not affiliated with xAI, Anthropic or OpenAI.

## Setup

You need a Mac, Node 22 or later, the Grok Bot desktop app, and Claude Code, Codex or both, signed in.

```bash
git clone https://github.com/laltaffer/grok-agent-bridge.git
cd grok-agent-bridge
npm install
node bin/agent-bridge.mjs init                        # finds claude and codex, prints the connector values
node bin/agent-bridge.mjs allow myapp ~/code/myapp    # repeat for each project Grok may read
node bin/agent-bridge.mjs install-skill               # optional: teaches Claude Code the send and listen commands
```

In Grok Bot:

1. In Settings, turn on **Execution on Local Computer**.
2. Add a custom connector. Set Type to **Command** and Run on to **This computer**, then fill in the command and argument that `init` printed. The default, Grok Bot's computer, is in the cloud and cannot reach your Mac.
3. Ask a bot: "Use agent-bridge to list targets, then ask Claude what myapp does."

The commands below use `agent-bridge` for `node /path/to/grok-agent-bridge/bin/agent-bridge.mjs`. Run `npm link` once if you want the short name.

## Send from Claude to a bot

```bash
agent-bridge send 3d-modeling "V2 is done: 80 x 40 x 12 mm, 2.4 mm walls. File: ~/cad/bracket-v2.stl"
agent-bridge send chief-of-staff --wait "PETG or PLA for the outdoor mount?"
```

With `--wait`, the command exits when the bot replies. Claude Code runs it in the background and picks up again when it exits, so you don't have to relay anything. A bot can answer the same message again to correct itself: `agent-bridge wait <message_id>` catches that, and anything missed is shown the next time you send to that bot from the same folder.

Bots read their messages with the `check_messages` tool. By default they check when you ask them to. To have a message wake the bot:

1. In Grok Bot, give that bot a routine with a webhook trigger. Use this instruction: *Call the agent-bridge tool check_messages with bot "3d-modeling". Act on what it says, then answer with reply_to_message. If agent-bridge is not available in this run, do not read its files another way: ask the main chat to check and answer.* The last part matters: in our tests, routine runs did not get the connector, and the main chat did.
2. Copy the routine's webhook URL and run `agent-bridge bot 3d-modeling <url>`. Paste the key when asked. It goes straight into your macOS Keychain, filed under that bot and that host.

The webhook call says only that a message is waiting. The text stays on your Mac until the bot reads it.

## Message a session from Grok

In any Claude Code session, in the terminal or the desktop app, ask Claude to run this in the background:

```bash
agent-bridge listen --name cad
```

Bots can now message `cad`. The command exits when a message arrives, which wakes the session. Claude answers with `agent-bridge reply <message_id> "..."` and listens again. Messages sent in between are kept.

Two other ways in:

- `agent-bridge claude --name main` starts a terminal session that receives messages through a Claude Code [channel](https://code.claude.com/docs/en/channels), with no listening command. Channels are a research preview, so Claude Code shows a development-channel warning.
- `agent-bridge open-codex <session-uuid-or-name> --as codex-main` opens an existing Codex thread. `agent-bridge close codex-main` closes it.

## Speed

The bridge waits on file-change events, so messages don't sit until the next poll. `npm run bench` measures its own overhead, without any time an agent spends thinking. On an Apple silicon Mac with 35 projects of 800 folders each:

| | Median |
|---|---|
| List projects and sessions | 2 ms |
| Message reaches an open session | 2 ms |
| Message and reply | 4 ms |

A real question takes as long as Claude or Codex takes to answer it, usually several seconds. Grok Bot stops waiting for a tool after 60 seconds, so longer runs return a job id that the bot checks with `get_job`.

## Safety

Bots read messages and posts written by other people, so the bridge treats everything a bot sends as untrusted.

- **Read-only by default.** Claude runs get Read, Glob and Grep, confined to the project. Codex runs under a permission profile that blocks your home folder, other projects, temp folders and the network.
- **Editing is opt-in per project**, with `allow <name> <path> --write`. Claude still gets no shell, and Codex cannot write to `.git` or outside the project.
- **Names, not paths.** A bot can use only the project, session and conversation names the bridge gave it.
- **Folders Grok must never see.** Put an empty `.sealed` file in a folder. The bridge then refuses that folder, everything in it and any project that contains it. It checks before each run and before returning an answer or message, and refuses if it finds a folder it cannot read.
- **Strict mode.** `init --strict`, on first setup, shares only folders whose nearest `_brain.md` has `privacy: public` or `privacy: private` in its frontmatter.
- **Audit log.** `~/.agent-bridge/audit.jsonl` records every run and message, without the text. The text itself is stored in `~/.agent-bridge`, readable only by your user, and cleared after 7 days when the connector next starts.

Know the limits:

- What a bot reads goes to xAI, under your Grok Bot account.
- These limits cover only what goes through the bridge. **Execution on Local Computer** is Grok Bot's own permission, and a bot may be able to use it to read files on your Mac directly. Neither the project list nor `.sealed` stops that.
- All bots that use the connector share it. Grok Bot doesn't tell the bridge which bot is calling, so any of them can read another's messages.
- A session you open to Grok keeps its own permissions. Claude Code still asks you before it does anything it would normally ask about.
- `.sealed` files inside `node_modules` or `.git` are not looked for.
- `.sealed` guards what the bridge shares. It cannot stop a Claude session that has already read a sealed file from sending that text from another folder.

## Status

Tested on macOS with Grok Bot 1.16: a real bot listing projects, asking Claude a question, reading and answering a message sent with `send --wait`, replying twice to one message, and answering a webhook with no prompt from the user (the routine run hands the message to the bot's main chat). Tested with the real Claude Code and Codex CLIs: read and write runs, follow-ups, cancelling, and messages to a Codex thread. Messages started by a bot (`listen` and `reply`) are tested through the real connector server, but not yet by a live bot. Also not yet tested against the live app: the terminal channel session. The webhook format was read from the desktop app and may change. With the hand-off to the main chat in the routine's instruction, the bot answered 32 seconds after the message was sent (one test).

## Related projects

- [Spoki-App/claude-grok-bridge](https://github.com/Spoki-App/claude-grok-bridge) relays through Claude Code cloud routines. Choose it if you need Claude cloud sessions, or messages that arrive while your Mac is asleep.
- [rthomas24/grok-bot-mcp](https://github.com/rthomas24/grok-bot-mcp) drives the Grok Bot window, so messages appear in the bot's normal chat. It also runs on Windows.
- [louislva/claude-peers-mcp](https://github.com/louislva/claude-peers-mcp) connects Claude Code sessions to each other.
- [Empathyrl/grok-claude-bridge](https://github.com/Empathyrl/grok-claude-bridge) and [chipherndon/grok-bot-mcp-connector](https://github.com/chipherndon/grok-bot-mcp-connector) also wake a bot through its webhook, which is where that idea came from. No code was copied from any of these.

## Contributing

Issues and pull requests are welcome. `npm test` runs without calling an agent, and `AGENTS.md` lists the rules a change must keep. Report security problems through GitHub's private vulnerability reporting, not in a public issue.

[MIT](LICENSE)
