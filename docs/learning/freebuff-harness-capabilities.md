---
name: freebuff-harness-capabilities
description: Terms-bound contract, chat capture and transcript shape for the Freebuff CLI harness
metadata:
  type: reference
  harness: freebuff
  verified_cli_version: 0.2.38
---

# Freebuff harness: launch, chat capture and transcript

Audience: maintainers changing the Freebuff adapter or its transcript reader.
Status: the contract follows
[ADR 0074](../adr/0074-freebuff-runs-only-as-its-own-official-client.md)
(2026-12-15). The chat store and transcript shape were observed with Freebuff
0.2.38 (npm wrapper `freebuff` 0.0.162) on native Windows, 2026-12-10. WSL,
macOS and Linux follow the same file layout but were not run.

Freebuff is a free, ad-supported terminal agent. Its terms allow the free tier
only through its official clients and require a person to submit every
request. Buildmesh therefore starts the official CLI in a terminal, leaves its
configuration and chats alone, never types into it, and only reads the chat
files the CLI saves for itself.

## Rules for working on this adapter

These follow from Freebuff's
[terms of service](https://freebuff.com/terms-of-service) and
[privacy policy](https://freebuff.com/privacy-policy), and from the account
suspension that led to ADR 0074:

- Make no request to a Freebuff server, including its web usage page's API
  and its model catalog.
- Do not copy, rewrite or point the CLI away from its own config directory.
  Each copy of the config makes the CLI create a new installation identifier,
  and Freebuff compares those identifiers across accounts.
- Do not type, paste or submit anything into a Freebuff terminal on the
  person's behalf.
- Do not decompile or read the installed binary. Learn behaviour from the
  public repository, from Freebuff's documentation, and from files the CLI
  saves during ordinary use.
- Write nothing into the chat store.

## What the CLI accepts

| Surface | Finding |
|---|---|
| Command line | `freebuff [--continue [conversation-id]] [--cwd dir] [--trust-agents]`, plus `login` and `doctor` |
| Prompt argument | Discarded in Freebuff mode |
| Model and effort | No flag. The person picks with `/model` inside Freebuff |
| Hooks | None |
| Headless mode | None |

What Buildmesh does with that:

- A Freebuff node starts with no prompt. A launch that carries one (a Probe
  issue or pull request, the omnibar, a handover to a new node) is refused
  before a node is created, as for a plain terminal, and every automated
  prompt path into a running node refuses it with a message asking the person
  to type the prompt.
- Freebuff offers no model or effort override, no model discovery and no
  usage meter.
- Node status has no native signal, and Circuits and reviews refuse Freebuff.

## Chat store

```text
<config>/projects/<basename of working directory>/chats/<chat id>/
  chat-messages.json   the conversation, rewritten whole
  run-state.json       the agent run state (1 to 3 MB)
  chat-meta.json, chat-title.txt
  log.jsonl            appended while the turn runs
```

`<config>` is `FREEBUFF_CONFIG_DIR` when the person has set it, else
`$XDG_CONFIG_HOME/manicode`, else `~/.config/manicode`. A chat Freebuff
creates is named by its start time in UTC, with `:` replaced by `-`
(`2026-11-28T14-57-23.796Z`). The project folder is the working directory's
last path component only, so two repositories with the same folder name share
one chat store.

Freebuff creates the chat folder and its `log.jsonl` when the CLI starts. In
one store of 129 chats, every folder name matched the first `log.jsonl` line to
within 20 ms, while the first prompt came between 28 seconds and 33 minutes
later. `chat-messages.json` and `run-state.json` are written when a turn ends
and at exit, not while the turn runs. Until the first turn ends, a new chat
folder holds only `log.jsonl`.

## Recording which chat a node uses

A fresh launch passes no chat id, so Freebuff creates its own time-named chat.
The launch's chat is the only chat folder for the project that started between
two seconds before the launch (clock skew) and thirty seconds after it (CLI
start-up). Two folders in that window mean two launches in one project started
together, and neither is recorded rather than risk swapping chats; a Freebuff
node launched more than thirty seconds later starts its folder outside this
node's window. The adapter checks every 10 seconds while the process runs and
records the id once that folder holds saved state, however long the person
waits before the first prompt. If the chat is first saved after the last check
(at exit), the node is suspended without an id and startup recovery records it
the next time Buildmesh starts, without resuming the node; a Resume clicked
before then starts a fresh chat. When the person exits Freebuff the node is
suspended, not idle, so its terminal does not start Freebuff again. A person who runs `/new` before the first turn leaves the launch
folder without saved state, so nothing is recorded. A node without a recorded
launch time records nothing. A resume passes
`--continue <id>` with the recorded id. Buildmesh does not resume Freebuff by
itself after a restart; the person resumes the node.

`--continue <id>` opens `chats/<id>` only when that folder holds saved state.
Otherwise Freebuff falls back to the most recently saved chat in the project.

Earlier versions of Buildmesh seeded an empty chat folder with a
Buildmesh-made id, and gave a node with a model override a private copy of
the config under `<app data>/freebuff-settings`. A node from that time whose
chat lives in the person's own store still resumes it. A node whose chat lives
in the private copy resumes Freebuff's most recent chat for that project,
because Buildmesh no longer reads the copy.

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
out `suggest_followups`, which is interface chrome. An empty array is a quiet
chat, not an error; a file that is not an array is malformed.

The transcript is read from the person's own chat store only, by the recorded
chat id. Because the file is saved when a turn ends, the Node Glance and the
Node Digest show the previous turn until the running one finishes.

## Not offered, and why

| Wanted | Why not |
|---|---|
| Typed or command-line prompts, handovers, Mesh Chat delivery | The terms require a person to submit every request |
| Circuits and reviews | They need Buildmesh to submit prompts |
| Model and effort override, model list | Needs a copied config or a request to Freebuff's servers |
| Usage meter | Needs a request to Freebuff's servers; read usage on freebuff.com |
| Node status while a turn runs | No hook. `log.jsonl` is appended live, so a read-only watcher over it is possible; not built |
| Background inference | No headless mode |

## Related

- [ADR 0074: Freebuff runs only as its own official client](../adr/0074-freebuff-runs-only-as-its-own-official-client.md)
- [Harness capabilities matrix](harness-capabilities-matrix.md)
- [Providers: Freebuff](../development/providers.md)
- [Harness attention reliability](harness-attention-reliability.md)
