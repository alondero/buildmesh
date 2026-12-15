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
