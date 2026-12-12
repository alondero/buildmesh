---
name: freebuff-harness-capabilities
description: Capability contract, chat binding and transcript shape for the Freebuff CLI harness
metadata:
  type: reference
  harness: freebuff
  verified_cli_version: 0.2.38
---

# Freebuff harness: launch, chat binding and transcript

Audience: maintainers changing the Freebuff adapter or its transcript reader.
Status: current against Freebuff 0.2.38 (npm wrapper `freebuff` 0.0.162) on
native Windows, 2026-12-10. WSL, macOS and Linux follow the same file layout
by source but were not run.

Freebuff is an interactive terminal agent with almost no launch surface: one
resume flag, no model or effort flag, no prompt argument, no hooks and no
headless mode. Buildmesh still gives each node its own chat, model and effort,
a readable transcript and a completed-turn signal for Circuits, by preparing
files Freebuff reads at startup and reading the files it saves.

## Sources

- The installed binary. The npm package is a launcher that downloads the real
  program to `~/.config/manicode/freebuff.exe`; it is a Bun-compiled bundle
  whose JavaScript is readable. Statements marked *source* come from it.
- Live runs in a Windows pseudo-terminal against a private copy of the config
  directory (`FREEBUFF_CONFIG_DIR`). Statements marked *live* were observed.
- Buildmesh code: `src-tauri/src/agent/provider/adapters/freebuff.rs` and
  `src-tauri/src/services/transcript_reader/readers/freebuff.rs`.

## What the CLI accepts

| Surface | Finding | Evidence |
|---|---|---|
| Command line | `freebuff [--continue [conversation-id]] [--cwd dir] [--trust-agents]`, plus `login` and `doctor` | source |
| Prompt argument | A positional prompt is parsed and then discarded in Freebuff mode | source |
| Model and effort | No flag. Read once at startup from `settings.json` | source, live |
| Hooks | None. No lifecycle callback, notification command or plugin point | source |
| Headless mode | None. No print, JSON or one-shot mode | source |
| Model catalog | `/api/v1/freebuff/models` needs device-key-signed headers; Buildmesh fetches it signed for the model picker | source |

The consequences for Buildmesh:

- An initial prompt is typed into the terminal after the screen has drawn.
  The composer shows `Enter a coding task or / for commands` when idle. Boot
  took 12 to 20 seconds in the live runs.
- There is no background-inference recipe. Model discovery is Buildmesh-side:
  `services/freebuff_models.rs` performs the signed catalog fetch and feeds
  the launch model picker; the CLI itself still has no list command.
- Node status has no native signal. Only Circuits get a completed turn, from
  the saved chat (below).

## Model and effort

Covered in [providers](../development/providers.md): a node that asks for an
override gets a private config directory under the app-data root, seeded from
the user's `settings.json`, `credentials.json` and `device-key.json`, and the
child is pointed at it with `FREEBUFF_CONFIG_DIR`. The launcher keeps the
program itself in `~/.config/manicode` whatever that variable says.

Two settings fields carry the pick, and precedence depends on whether the
server catalog loads (source): `freebuffModelKey` holds an `m-…` catalog-row
key, `freebuffModel` a bundled legacy id. A picker pick in catalog mode
writes only the key (leaving any legacy id stale), and at startup a saved
valid key selects its row while a stale key selects the recommended row;
the legacy id is consulted only when no key is saved, matched to a row by
a hash of the id (`legacyDigests`). Buildmesh mirrors this: a saved
configuration model shaped like a catalog key seeds `freebuffModelKey`
(plus effort under `freebuffCatalogReasoningEfforts`); a vendor/model id
seeds `freebuffModel` and clears the key.

## Chat store

```text
<config>/projects/<basename of working directory>/chats/<chat id>/
  chat-messages.json   the conversation, rewritten whole
  run-state.json       the agent run state (1 to 3 MB)
  chat-meta.json, chat-title.txt
  log.jsonl            appended while the turn runs
```

`<config>` is `FREEBUFF_CONFIG_DIR`, else `$XDG_CONFIG_HOME/manicode`, else
`~/.config/manicode`. A chat Freebuff creates itself is named by its start
time, with `:` replaced by `-`. The project folder is the working directory's
last path component only, so two repositories with the same folder name share
one chat store.

`chat-messages.json` and `run-state.json` are written when a turn ends and at
exit, not while the turn runs (live). `log.jsonl` is appended during the turn:
`[send-message] Sending message with sdk run config` at the start and
`Main prompt finished` at the end.

## Binding a chat to a node

`--continue <id>` opens `chats/<id>` only when that folder already holds
readable state. Otherwise Freebuff logs `Requested chatId directory not found,
falling back to most recent chat directory` and opens the chat whose
`run-state.json` or `chat-messages.json` was saved last (source, live).

Buildmesh mints the session id, so before this was understood a new node passed
an id Freebuff had never seen and silently continued someone else's most
recent chat in that folder. The verified behaviour that fixes it:

| Prepared folder | Result | Evidence |
|---|---|---|
| `chats/<id>/` empty | Ignored: `No readable state files in chat directory`, a new time-named chat is created | live |
| `chats/<id>/chat-messages.json` containing `[]` | Adopted: `Loaded chat state from chat directory`, boots as a new chat, and the turn is saved into `chats/<id>/` | live |

The adapter does this at launch (`bind_chat`); a failure is logged and the
launch continues unbound:

- A chat that already has state is left alone.
- A fresh node gets the `[]` seed. The seed's modified time is set to an old
  date so an unused seed does not outrank a real chat in Freebuff's
  most-recent fallback when the user runs `freebuff --continue` themselves.
- A resume whose chat is missing adopts a copy: the node's own chat from the
  user's store when the node has just moved to a private config directory,
  else the most recently saved chat. This keeps the history of nodes created
  before the binding existed.
- A session id that is not a plain folder name is not bound, and a binding
  failure is logged without blocking the launch.

## Transcript

`chat-messages.json` is one JSON array. Each message has `id`, `variant`,
`content`, `blocks`, `timestamp` (`HH:MM` only), and for an answer `isComplete`,
`completionTime` and `credits`.

| Field | Shape seen in 0.2.38 |
|---|---|
| `variant` | `user`, `ai`, `agent`, `error`; a mode divider is a message whose only block is `mode-divider` |
| `id` | Embeds the creation time in milliseconds: `user-<ms>`, `ai-<ms>-<hex>`, `error-<ms>` |
| Text block | `{ "type": "text", "content", "textType": "text" \| "reasoning" }` |
| Tool block | `{ "type": "tool", "toolName", "input", "output", "toolCallId" }` |
| Agent block | `{ "type": "agent", "agentType", "agentName", "initialPrompt", "blocks" }` |

The reader maps `user` messages to user turns and `ai` and `agent` messages to
assistant turns, joins the non-reasoning text blocks, lists tool blocks as tool
calls (a subagent block becomes a call named by its agent type), and leaves
out `suggest_followups`, which is interface chrome. A seeded `[]` is a quiet
chat, not an error; a file that is not an array is malformed.

Because the file is saved when a turn ends, the Node Glance and the Node
Digest show the previous turn until the running one finishes.

The transcript is found by session id across the user's store and every
per-node private store, taking the copy saved last, so a node that switched
stores is still read correctly.

## Circuit observation

A completed turn is the last message when it is an `ai` message with
`isComplete: true`, visible text and a dated id. The completion time is the
file's save time, never earlier than the time in that message's id; the id is
the turn id. An `error` entry, an unanswered prompt, an unfinished answer or a
seeded chat is not a completion. The file names no child or background work,
so ownership is declared uncovered, as for Perch.

## Not possible, and what would change that

| Wanted | Blocker | A path that was verified to exist |
|---|---|---|
| Prompt on the command line | The CLI discards it | None. Typed delivery stays |
| Node status while a turn runs | No hook, and the chat is saved only at the end | `log.jsonl` is appended live with the start and end lines above. A passive watcher over it, like Meta Muse's, would give work-resumed and turn-completed. Not built |
| Questions and permission prompts | Nothing is written when one opens | None found |
| Background inference | No headless mode | None |
| Model discovery (Buildmesh picker) | Signed catalog fetch (`services/freebuff_models.rs`) maps each row's key to its display name; saving a pick stores the key as the configuration model | Done for the picker; the CLI itself still offers no list command |

## Related

- [Harness capabilities matrix](harness-capabilities-matrix.md)
- [Providers: Freebuff allowance, overrides and chat binding](../development/providers.md)
- [Circuit session observation](../development/circuit-session-observation.md)
- [Harness attention reliability](harness-attention-reliability.md)
