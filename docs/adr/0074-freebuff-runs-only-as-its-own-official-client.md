# ADR 0074: Freebuff runs only as its own official client, with a person typing every prompt

Status: accepted. Partially supersedes [ADR 0048](0048-result-file-turn-completion.md)
and [ADR 0024](0024-assign-session-ids-not-capture-and-reuse-worktrees-on-resume.md)
for Freebuff only; see [Superseded mandates](#superseded-mandates).

## Context

Freebuff is a free, ad-supported coding agent. Its free tier is available only
through its official clients (the CLI, the desktop and mobile apps, and
freebuff.com). Its [terms of service](https://freebuff.com/terms-of-service)
forbid calling its servers through "scripts, custom clients, wrappers,
integrations, or third-party software", and forbid using bots, scripts or
autonomous agents to operate the product or submit requests: "A human must
initiate each session and remain actively present while it runs." Its
[privacy policy](https://freebuff.com/privacy-policy) says the CLI sends
installation and machine identifiers, and that Freebuff compares them across
accounts to find duplicate, shared and automated accounts.

On 13 December 2026 Freebuff suspended an account that used it through
Buildmesh. Its support reply named custom tools that call Freebuff's endpoints, such as a usage meter
or a model inspector, as not allowed. Buildmesh then did all of the following:

- read the daily allowance from `freebuff.com/api/web/freebuff-session` with
  the CLI's login (released since v1.3.0);
- listed models from `/api/v1/freebuff/models`, reusing the CLI's login and
  device key, reproducing the CLI's request signing and registering a device
  key that identified itself as the CLI (unreleased);
- copied `credentials.json` and `device-key.json` into a private config folder
  per node, so each node started on its own model; in the three copies
  inspected, the CLI had created a new installation identifier (unreleased);
- typed initial prompts, handovers and Circuit prompts into the Freebuff
  terminal, and let Circuits wait on its saved turns;
- seeded and copied chats inside Freebuff's chat store to bind a node to a chat.

## Decision

A harness descriptor can declare `person_submits_prompts`. Freebuff declares it,
and Buildmesh treats Freebuff as the official CLI running in a terminal the
person is using:

1. **No requests to Freebuff's servers.** Freebuff has no usage meter and no
   model catalog fetcher. The Providers page shows Freebuff's usage as not
   tracked; the person reads it on freebuff.com.
2. **The CLI's own configuration.** Buildmesh never sets `FREEBUFF_CONFIG_DIR`,
   copies credentials or device keys, or writes `settings.json`. Freebuff offers
   no model or effort override; the person picks a model with `/model`.
3. **No prompt from Buildmesh.** A harness with `person_submits_prompts` does not
   accept an initial prompt and has no Circuit result-file handoff. Every
   automated input path refuses it: `prompt_delivery::deliver` (startup
   prompts, handovers, Mesh Chat messages, interruption recovery),
   `PreparedPrompt::prepare` (Circuit prompts) and the Coordinator's
   `PtyDriver::send_prompt` (agents and scripts driving a node; HTTP 409
   `person_submits_prompts`). The refusal tells the person to type the prompt.
   Keystrokes the person types in the node's terminal, on the desktop or the
   phone, are unaffected.
4. **A person starts every session.** The Coordinator's `/nodes/create` route
   and the MCP `spawn_node` tool, which agents call, refuse a
   `person_submits_prompts` harness with HTTP 403 `person_starts_session`.
   Buildmesh does not resume Freebuff by itself when it restarts
   (`auto_resume_on_startup` is false), and when the person exits Freebuff or
   Buildmesh stops its process the node is marked suspended rather than idle, because an idle node is started
   again automatically by its terminal. Either way the node waits for the
   person to resume it. The phone's create route and the desktop launch menus are
   used by a person and still start Freebuff.
5. **No Circuits.** Freebuff declares no turn signal, so the Circuit and
   reviewer gates refuse it, and a Circuit step spawn refuses it before
   anything is staged, authored Circuits included.
6. **Read-only chat binding.** A fresh launch passes no chat id. Freebuff
   creates its chat folder when the CLI starts and names it after that moment;
   the person's first message is saved later. The node's chat is therefore the
   only chat folder for the project that started between two seconds before the
   launch (clock skew) and thirty seconds after it (the CLI's start-up time).
   Buildmesh binds it once it holds saved state, checking every ten seconds
   while the process runs, and resumes it with `--continue <id>`. Two folders in that window mean two launches in the same
   project started together, so neither is bound rather than risk swapping
   chats. A chat saved after the last check (at exit) is recorded by startup
   recovery the next time Buildmesh starts; it only reads the store, and the
   node still waits for the person to resume it. A Resume clicked before then
   starts a fresh Freebuff chat. A node without a recorded launch time is never bound.
   The node transcript is read from the same store.

## Alternatives and consequences

- **Ask Freebuff for permission first, keep the meter until then.** Rejected:
  support named the meter as a cause of the suspension, and it ran for
  Buildmesh users signed in to the Freebuff CLI.
- **Keep typed prompts for a person who is watching.** Rejected: the
  Coordinator lets one agent send a prompt to another, and a Mesh Chat message
  or a handover is submitted by Buildmesh rather than typed into Freebuff. The
  terms require both: a person starts each session and submits each request.
- Freebuff loses per-node model and effort, Circuits, reviews and launch
  prompts. A launch that carries a prompt (a Probe issue or pull request, the
  omnibar, a handover to a new node) is refused before a node is created, with
  the same message a plain terminal gets.
- A node created before this change whose chat lives in the person's own
  chat store still resumes it. A node that had a model override kept its chat
  in a private config copy under `<app data>/freebuff-settings`, which is no
  longer read, so its resume opens Freebuff's most recent chat for the project.
  Buildmesh does not move those chats back, because that would write into
  Freebuff's chat store. The folder holds copies of the CLI's login and device
  key. The user guide and the release notes tell the person it is safe to
  delete.
- If Freebuff publishes a supported local signal (for example a usage command
  or a documented chat format), a new ADR can adopt it.

## Superseded mandates

- [ADR 0048](0048-result-file-turn-completion.md) made the per-step result file
  a turn signal for harnesses without one, Freebuff among them. Freebuff no
  longer takes part: a Circuit result file needs a prompt that Buildmesh types.
  The result file still stands for Perch and DeepSeek Harness.
- [ADR 0024](0024-assign-session-ids-not-capture-and-reuse-worktrees-on-resume.md)
  assigns a session id wherever Buildmesh controls it. Buildmesh could control
  Freebuff's chat id only by writing a chat folder into Freebuff's store, so
  Freebuff now names its own chat and Buildmesh reads it back (decision 6).
  Assignment still stands for every other harness that accepts an id, and
  ADR 0024's worktree reuse on resume is unchanged.
