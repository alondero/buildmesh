# 45. Companion CLI tool boundary

Status: accepted

The [Companion PRD](../specs/prd-companion-ai.md) needs harness-backed
inference while Buildmesh owns fleet tool authorization. Companion uses the
same background inference capability and launch resolver as node naming.
The adapter owns the headless recipe, prompt transport, authentication
environment, native tool policy and final-answer decoding. Host-native
configurations qualify when their adapter supplies that capability; provider
routes qualify when it also declares routing support. Extra CLI arguments and
foreign runtimes are rejected by the shared resolver.

Amended 2026-10-22: the initial implementation restricted inference to a
verified Claude subscription and appended Claude-only isolation flags. That
restriction is replaced by the shared adapter contract. Companion makes no
separate subscription probe and preserves the selected route's credentials.
This shares naming's adapter tool policies; it does not add an independent
sandbox around the CLI. Provider defaults owns the inference selection, while
General retains the per-task spawn limit.

The alternative of granting an unrestricted agent the coordinator HTTP token
would let it bypass task-specific spawn caps and confirmation gates. Companion
instead dispatches a closed tool enum over existing coordinator/spawn services;
model output cannot approve its own destructive actions. A task owns one spawn
budget across all calls and one revision-bound, single-use confirmation.

Amended 2026-12-15: a task refuses a later spawn call for a prompt or issue it
already requested, once that request's issue titles resolved. Each turn's
prompt is fitted to the adapter's declared input limit: oversized tool results
are shortened, the oldest results are replaced first, and the newest result is
shortened further only when nothing older remains. Assistant tool calls stay
listed. A task whose fixed text alone exceeds the limit fails with a
context-limit error.

Amended 2026-12-18 (issue #3213): Companion gained tools that file and
comment on GitHub issues, message several nodes through the handover path,
and queue a Circuit Run. Confirmation now covers every tool that changes
something, including spawning and messaging, which earlier ran without it.
Each call is planned first, with validation and reads only, into either a
read or an action carrying its draft; an action reaches its effect through
one function that publishes the draft, waits for the user's decision and
records the outcome. That function is the only place that can build the
approval value the effect code requires, and it refuses the action when the
draft cannot be stored where the user will see it. The planner and the reader match every tool without a
catch-all arm, so a new tool has to be classified before the crate compiles.
In a Mesh's chat the draft and its outcome are one stored room message, so
the record of what Companion did survives a restart while the task itself
does not. A declined action, a failed one and a successful one return
different results to the model, and the room brief tells it to report only
what a result confirms. `get_room_report` computes pull request, question
and Circuit Run counts from the room's stored messages with the same rules
as the chat recap; one fixture is asserted by both implementations.

Amended 2026-12-22: when the adapter declares a conversation recipe (Claude
Code), a task keeps one CLI process for all its steps. The first message holds
the full prompt and each later message holds only the new tool result, so the
provider's prompt cache and the model's own reasoning carry over. Before this,
each step started a process and sent the whole history as one content block,
which the cache could not match. The process still has no tools, runs in the
task's temporary directory and ends with the task. If it exits or reports an
error, the task resends the full prompt to a one-shot launch and stays on that
path. The retry cannot repeat a fleet action, because Buildmesh runs a tool only
after it has accepted an answer. It is not free of side effects: it is a second
billed call, and Claude Code runs the user's own hooks, such as
`UserPromptSubmit` and `Stop`, again unless the `isolated-background`
experiment is on. A cancelled or timed-out turn is not retried. The
conversation contract covers Claude Code only: `companion/dialogue.rs` reads and
writes its stream-json events directly, so a second harness needs a protocol
field on `ConversationRecipe` first. When the conversation would exceed the input
limit, a new process starts from the trimmed history. Harnesses without the
recipe keep the one-shot path. Measurements are in
[token efficiency](../development/token-efficiency.md).

Amended 2026-12-27: a shortened result is no longer lost. The runner keeps an
oversized result whole for the length of its task and shows the first part with
a result number and `next_offset`; `read_result` returns the rest. A fleet list
keeps every node and shortens only the longest last messages, from the middle,
because the question a node asks is usually its last line. A Mesh's chat context
uses its full 32,000 bytes, newest message first, instead of cutting every
message to 400 characters. A reply the runner cannot read goes back to the model
with the reason, up to three times in a row, instead of ending the task. One
reply can hold up to eight lookups, which run together; an action is refused
there and still runs alone behind its confirmation. The step limit is 40, and
the last three tool results carry `steps_left`.

Omnibar and Relay tasks now receive the last six exchanges and, from the
Omnibar, the Mesh and node on screen. They are held in memory and are never
given to a task in a Mesh's chat, which has its own record. New reads cover
whole issue and pull request threads, a node's changes, overlapping work,
machine load and usage limits; `coordinator/reads.rs` holds the ones the MCP
endpoint shares. New actions change an issue's state or labels, control a
Circuit Run and start a review. Merging or pushing a pull request, and approving
a Circuit step that waits for a person, stay out: they are the user's own
decisions about what enters the repository.

The Rust task outlives its Omnibar sheet. Cancellation kills the inference
process tree, rejects a pending confirmation, and stops subsequent actions.
An already-started provisioning operation settles and reports its result before
the task ends; cancellation does not roll back completed worktrees. Event
snapshots carry task generation and revision so delayed responses cannot replace
newer frontend state. Task history is in-memory and does not survive app exit.

Reviewer reconfiguration changes frozen launch snapshots transactionally and
advances Circuit history to fence stale worker decisions. A reviewer whose step
already exists is rejected: its process or a queued spawn effect may already
own that launch. Replacing an active reviewer requires a fresh review rather
than changing only its advertised provider.

Tests cover spawn-budget accumulation, task ownership, confirmation identity,
snapshot ordering, and rollback of reviewer batches. Live CLI and desktop
acceptance remain separate from these unit checks. See the
[user workflow](../user-guide.md#coordinate-agents-with-companion) for setup,
supported configurations, and recovery.
