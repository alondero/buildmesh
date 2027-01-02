# Circuits from Agent Nodes

Status: current

Use the Circuit button beside Build/Run in an Agent Node's title bar. It reads
**Review** beside the icon when the title bar is at least 500px wide
(`HEADER_TIER_BREAKPOINTS.reviewLabel`) and is icon-only below that. An outcome,
**Resume**, background windows and a warning badge on the same line each need
100px more, so beside an outcome the text shows from 600px. In a title
bar narrower than 380px it is **Start review or circuit** in the `⋮` menu. Choose
**Automated review loop** or a saved Circuit with a manual trigger on the same
Mesh. Saved Circuits keep their configured timing and actions; the review
preset waits for the source task to finish.

The review preset classifies the source's completion report, starts a separate
reviewer, returns findings to the original agent, waits for fixes, and reviews
again. Explicit reviewer approval ends the loop. The default limit is three
review rounds, configurable from one to ten. Reaching the limit ends the run
in a failed, recoverable checkpoint. An unclear reviewer verdict instead
parks the review step as Unverified, notifies once, and leaves the run active
for inspection and an operator verdict or recheck. Neither state claims
approval. When the source's completion cannot be
read or classified, a visible approval step lets the user confirm completion
before review begins.

The **Reviewer launch configuration** picker uses the shared Spawn Menu:
choose a harness directly or expand it to select a saved Launch Configuration.
Set **Maximum review rounds** before starting (three by default, one to ten).
**How the reviewer is launched** explains the defaults without expanding the
setup form. Saved manual Circuits use the configuration in their own graph.
The desktop dialog shows the agent name under its title and keeps the title
and actions visible while the form scrolls. Workflow and round count share a
row when there is room and stack in narrower windows.

The reviewer uses the provider picked in the Start Review dialog when one is
chosen, otherwise the configured Reviewer provider, otherwise the source
agent's provider. Model and effort come from a picked Launch Configuration
when one is chosen, otherwise the selected reviewer's harness-specific Mesh
overrides, then application defaults. Legacy source snapshots and shared
preset graphs do not override that configuration.
It receives its working directory, Mesh base ref, name, and latest completion report. It is instructed
to review committed changes from the merge-base and uncommitted/untracked
changes, without editing files or posting to GitHub. It has its own worktree;
the built-in preset's publication and merge steps are described in
[Review presentation contract](#review-presentation-contract).

From a paired phone's browser or Android client, the node card and node screen show the run, its
review round and the latest verdict, and a run that needs a person can be approved,
rechecked, recovered or cancelled there. **Start review…** starts the built-in
review or a saved manual Review Circuit from the same Mesh. See
[Circuit Runs on the phone](mobile.md#circuit-runs-on-the-phone).

## Overview tab

A desktop node card whose agents belong to a Circuit Run shows an **Overview**
tab first in its activity tab strip, for live and finished runs alike. The tab
is the card's only circuit status surface; the card adds no status row above
the terminal ([DESIGN.md principle 6](../../DESIGN.md#principles)). Its label
is the run state or review verdict, plus the review round when the run has one
(for example `Running · 2/5`, or `2/∞` for unlimited rounds). Its tooltip and
accessible name add the Circuit name, the full round, the current steps, and
the loading or refresh-failure state. `overviewTabStatus` derives all of this
from the card's shared run snapshot, so the known ownership state shows while
details load. The tab never selects itself: the card keeps showing the
terminal until the user picks it, and a warning badge on the tab marks a run
that needs a person (an approval, an Unverified checkpoint, or an
unacknowledged failure that can be recovered). A step that is merely waiting
does not raise the badge. A failed read or refresh shows in the Overview with
**Retry**.

While a run is active, the title-bar Circuit button shows that run and offers
Cancel instead of a competing launch. A finished run keeps its Overview tab,
and the button starts a new review; use the Overview's recovery controls to
continue a failed run.

The tab reads one backend snapshot (`circuit_run_overview`): the run, its steps,
the graph pinned for that run, and the same attention data the Probe uses. It
refreshes on `circuit-run-updated` for that run. It reads top to bottom in the
order a person asks, with progressive disclosure for the rest:

1. **What is happening.** The run state, one sentence naming who is doing what
   (`Code reviewer is reviewing round 2`, `Waiting for your approval`, `Review
   approved`), elapsed time and the pull request, with Pause, Resume and Cancel
   while the run is live. `runProgressModel.runHeadline` writes the sentence.
2. **What needs a person.** Approvals (with the blocked step's own message),
   Unverified checkpoints and failed-run recovery, then any step that can be
   moved on by hand (`MoveOnCard`). Each step gets one card: an Unverified step
   that can be moved on carries **Check again** there instead of also showing its
   checkpoint. A held step says why in plain words (`held_by`) and what happens
   next; when the answer belongs in the agent's terminal, opening it leads. A step
   nothing is holding shows the same button as a quiet row. Actions take one
   click, and only a review verdict asks for a note, because that note is
   delivered to the implementation agent.
3. **Where the run is.** A stage tracker: a review circuit reads Prepare,
   Review and Finish (the Review stage is the reviewer plus the loop through the
   review gate), any other circuit its visible steps. For a review, one mark
   per allowed round with its result, the round-limit control, and the latest
   verdict with the opening lines of its report and the full report on request.
   The latest verdict stays in view while the next round runs, labelled with
   the round it belongs to. Earlier rounds read as changes requested because
   the gate only runs again after asking for changes.
4. **Who is involved.** The agents the run has used, implementation agent
   first, each with its role, a working-now marker and Open.
5. **Details, collapsed.** **All steps** opens the step rail: the graph's
   visible circuit nodes in flow order (triggers, joins and retry counters are
   wiring and stay hidden), each marked done, current, failed, remaining or
   skipped, with the pass number for steps a loop has repeated. A branch the run
   did not take reads as skipped only once nothing left in the run can come back
   round to the step that chose it. Rows expand to the step's times, verdict,
   review report, agent link and error; the current step starts expanded. Run
   History and the run id follow.

The Probe's opened run card leads with the same stage tracker and rounds
summary (`RunProgressSummary`), reading the run's own overview only while the
card is open. Approvals, Unverified checkpoints, failed-run recovery and the
full Run History reuse the Probe's components and backend eligibility. A push,
checkpoint or recovery decision is sent against the run revision it was offered
at, so a run that has moved on since refuses it rather than acting on stale
state. `tests/integration/ui-shot-circuit-overview.steps.mjs` checks the layout
in four review states at 260px and the Probe card at 240px.


## Completion and recovery

Circuits can progress from a finished, readable agent report even when the harness
cannot prove a complete inventory of background work. The report must belong to
the current session and input, and remain unchanged through the decision commit.
Known unfinished work, actual permission requests, and actual questions still block
progress. A status-only waiting-for-input signal does not create an indefinite
human request. Report-based progress is recorded separately from verified native
lifecycle evidence; it is not proof that an unobservable background task ended.

Unverified agent steps continue checking for fresh evidence without spawning again
or resending prompts. Removing an agent, or a confirmed agent error, terminates the
waiting run so queued runs can use its capacity. Ambiguous GitHub actions and prompt
deliveries retain their existing manual reconciliation controls.

Closing an Agent Node from desktop or mobile cancels every live Circuit Run
that borrows it as a source or references it in its step ledger, including a run
waiting for confirmation. Cancellation releases the run's capacity before the
node is deleted and retires its other helpers; a borrowed source stays open
unless it is the node being closed. The selected worktree removal option applies
to the node being closed. Circuit-driven automatic closes use the retirement
path directly so a successful wrap-up does not cancel its own run.

Issue-driven review runs request an explicit final result from the implementation,
wrap-up and feedback phases: `BUILDMESH_HANDOFF_V1: READY` or `BLOCKED`. A valid
result advances its matching report gate without calling the Circuit classifier,
after the same session, input, freshness and known-work checks. READY means the
assigned phase is ready for its next gate; independent review still decides
approval. BLOCKED is not a progress status: it means there is no mergeable or
reviewable change, missing permission or access stops all progress, or a person
must make a non-obvious product or scope decision. Unfinished implementation,
fixes, verification or background work should produce no result line; the missing
result reminder continues that work. Older reports without a result use the
configured classifier, and an exhausted classifier budget still requires an
explicit evidence recheck.

A person can move a stuck agent step on by hand from the Overview tab. This is
for a step Autopilot is still waiting on when the person knows better: the
harness still reports background work that has in fact ended, a permission or
question wait that was already answered, the agent finished but its report never
arrived, or a classifier that could not decide. The backend offers the push
(`push_circuit_step`) only for a running or Unverified step that waits on an
agent: a spawn step with its agent, an agent-turn wait, or a completion
classifier. It offers the outcomes the graph routes onward, plus "finished" on
a step with no way onward. Review verdicts are not pushed: they keep their
explicit Review passed and Request changes decisions. An evidence conflict that
may belong to another session (an identity conflict, a conflict with no recorded
cause, or unreadable evidence) on any of that agent's steps still blocks the
push. Foreground and owned-work conflicts are the same session's reports
disagreeing over time, so the push can override them. The card names what is
holding the step, and one click sends the push. `runMoveOn.moveOnPlan` shows one primary
action; it adds another routed outcome only when that leads to a different step, and
leaves out a blocked outcome that leads only to an approval gate. The push checks the run revision. History that only repeats an observation
already recorded does not count as a change; a new observation or any other
history row does. It settles that agent's stale background-work, input-wait and
overridden conflict evidence across the run and clears a stale lifecycle report that is blocking it,
then records the outcome as an operator override in Run History. When the
completed outcome re-enters a bounded review and a round remains, the push is labelled **Start the
next review**. On the last allowed round it is labelled **End the review**;
it stops the review. When recovery can continue the graph, Review again
adds one more round after the run stops. A custom loop tells the person to open
the implementation agent and inspect the failed step. It is an Operator-recorded
Outcome, not verified evidence, and it grants no review approval.

When an agent disappears, its cancellation explanation retains the preceding
checkpoint. Siblings stopped by a failed run identify that failure as their cause.
See the [agent loss audit](../archive/2026-10/circuit-agent-loss-2026-10-02.md) for the historical
classifier and identity failures hidden by the old closure message.

## Review presentation contract

The title-bar review preset and the issue-driven Autopilot review blueprint
use the same activity presentation and review criteria.
The source is the **Implementation** activity and each owned reviewer is a
**Review** activity in the source's node card, selected through the shared
activity tabs. Selecting a review activity retargets the header actions,
terminal, input, and changes to that reviewer; the source task title remains
stable. The All sessions menu remains available when the card is narrow.

Both flows review a published pull request. The title-bar preset first asks the
source to commit, push and open a pull request (`publish`), and waits for that
turn's `BUILDMESH_HANDOFF_V1` result. Publication is blocked only when there is
nothing publishable, access or permission prevents publication, or a person must
make a non-obvious product decision; unfinished source work is continued instead.
A valid blocked publication waits for a person to approve continuing. The
issue-driven blueprint already requires the implementer's pull request before
its reviewer is spawned.

Review findings are returned through the circuit run's existing feedback step
to the source agent, which commits and pushes its fixes. The source's terminal
remains the place where that agent receives the requested fixes, while the
reviewer report remains available in the run history and on the reviewer
activity. The reviewer is spawned once per run: the round limit's loop
re-enters at `re_review`, which prompts the same open reviewer to re-check its
earlier findings, and a `review_round` join feeds either turn to the verdict
gate. Both flows use explicit approval, changes-requested, and blocked verdicts.
Only changes-requested reports start a fix round. An unclear verdict parks the
step as Unverified and notifies once, leaving the reviewer available for
inspection. An exhausted review fails recoverably and preserves the reviewer
checkpoint, including its association, worktree and report; cleanup stops its
live process without deleting the evidence.

Approval closes the reviewer, then `merge` asks the source to squash-merge the
pull request: it marks a draft ready, rebases its branch onto the base branch
the pull request targets, resolves the merge conflicts that rebase produces in
favour of the approved work, pushes the rebased branch, waits for the pushed
commit's own workflow run, and only then squash-merges. The hand-off
authorises the rebase and the conflict resolution explicitly, because an agent
told only to *report* a conflict reads that as unauthorised and stops. The
boundary is explicit too: a conflict that cannot be resolved without changing
what the reviewer approved is reported instead of merged. A failing required
check is repair work within the approved scope before it can be a stop reason;
the agent must diagnose and correct mechanical or behavior-preserving failures
without weakening the check. The rebase rewrites the approved commits, so a
branch protection rule that dismisses a stale approval can still prevent the
merge, and the agent reports it. The run completes once that prompt is
delivered: it does not wait for the merge. If delivery is unverified, the
worker asks GitHub once a minute about the newest pull request on the source
worktree's branch and completes the run when it was merged after the run
started and its head is the source worktree's current commit. Issue-driven runs
are not settled this way: they verify the merge in their own step.

The issue-driven blueprint then verifies the merge instead of trusting the
report: `merge_wait` classifies the implementer's turn and `merge_verify`
(`GithubAction::ConfirmPrMerged`) reads the pull request from GitHub. Only a PR
GitHub reports as merged reaches `close_implementer`, the one place the
implementation agent is closed, and even then a worktree with uncommitted changes
keeps it open with a warning. A blocked report, an unmerged or closed PR, or an
unreadable PR ends the run with a notification, records why in
`merge.unconfirmed_reason` and leaves the agent open. Blueprints saved before this
are upgraded at startup only when they still have the exact stock topology and
prompts. The title-bar review preset keeps the merge hand-off without
verification, because its source agent is the user's own node and is never
closed by the circuit.

A completed run retires only the agents its graph closed, so the implementation
agent stays open otherwise, and the circuit stops observing every agent it
referenced.
A failed or cancelled run retires only its helper agents (the reviewer, which
was launched for another agent). The implementation agent is never retired by
the circuit: it stays open so its work, terminal and worktree are not lost. The
helper/implementation line is the step's recorded parent: an agent with a
parent was launched to assist another and is Autopilot's to retire; one with no
parent is the implementation agent. Circuit deletion follows the same rule.

By default, reviewers inherit the reviewed agent's harness. The app-wide
**Reviewer provider** setting in Settings can override that fallback for
adversarial review; it is snapshotted into each run, so changing Settings does
not alter a queued review. The Start Review dialog's **Reviewer provider**
picker overrides the app-wide setting for that one run only; it renders the
same harness-grouped Spawn Menu as every other spawn surface, minus Terminal,
with each harness's Launch Configurations in its disclosure. The built-in
review preset is shared per Mesh, so
it never stores a provider-specific default from the first agent that used it.
Explicit reviewer settings in an authored Circuit take precedence; configure
those in the reviewer `SpawnAgentNode` inspector's Provider field. Model and
effort use the existing Mesh/harness cascade. PR reviews inspect the published PR and post
their findings there as well as returning the terminal report. Local reviews
include uncommitted work and do not publish comments.

Automated first-turn prompt delivery has one shared policy in the agent launch
module. It uses a harness startup prefill only when the adapter says that the
prompt is safe for the command line; otherwise it starts the process cleanly
and pastes the prompt through the PTY. Codex uses the latter for multiline
review/diff text, avoiding CLI argument parsing of diff lines such as `+ ...`.
For a multiline Codex prompt, including one using a proxied Codex provider,
Buildmesh waits until Codex renders the pasted content in its input box and the
redraw settles before sending Enter. The wait captures an output position before
the PTY write and accepts Codex's normalized line-ending count. A long prompt
can be confirmed by a whole-prompt marker, its visible ending when drawn in
full, or a sequence of inline segments and markers whose individual burst
counts account for the expected prompt. Native Codex 0.160.1 on Windows
rendered an inline prefix followed by a collapsed suffix; source and
regressions also cover several bursts, including duplicate-size marker
ordinals. See [Codex paste confirmation](../learning/codex-paste-confirmation.md)
for the captured frames, count convention and evidence limits. Which confirmation a
harness uses is declared by its adapter (`paste_gate_policy`), not by name
checks in delivery. A startup
redraw alone cannot acknowledge the
paste; if Codex never renders it, the node is marked for attention instead of
leaving an apparently submitted review idle. A dead process ends the wait early.
Output that arrives immediately after Enter can acknowledge that keystroke.
Ordinary interactive spawn intents retain their user-facing startup-prefill
behavior because they have different submit/readiness semantics, but both
paths share prompt construction and harness argument preparation.

On startup, inactive stock review graphs are upgraded to this contract while
preserving spawn settings and round limits. Customized issue-review prompts
or topology are left intact. Active runs retain their saved graph; their
upgrade is reconsidered on a later startup after they finish.

The publication flow (publish, one reviewer, merge hand-off) reaches stored
graphs through a one-time startup upgrade of the built-in preset and of
issue-review circuits whose topology is exactly the previous stock shape.
Edited prompts and reviewer settings are kept; stock feedback, approval, and
merge texts
move to their new wording. Every merge hand-off shipped before the rebase one
is upgraded, including the text that updated an out-of-date branch with
`gh pr update-branch`, so an existing install stops refusing to resolve the
conflicts that branch cannot merge through. Each existing run is pinned to the
graph it started with first, so active runs and failed-run recovery are
unaffected. Review-derived copies are user-owned and keep their shape; the
previous shape still satisfies the local review contract for continuation.

Runs use the existing Circuits queue, capacity limits, run history, pause,
approval, and cancellation controls. A repeated start while the source already
has a pending/active node-started run returns that run. An agent actively owned
by another Circuit or legacy Autopilot must finish that automation first, so
two controllers cannot send it competing instructions. Suspended agents must
be resumed before starting a workflow.

## When a review can start

A review or authored Circuit must pass two source checks: the IPC command
requires a live process, and the ledger mint path requires status
`Running | AwaitingInput | Completed | Ready` — resume a suspended agent first.
There is no separate "the source has been observed" precondition: a source
whose worker has not yet captured a session identity or a readable report
still starts.

The run's first step waits for the source to yield a turn, so a source that has
not finished its first turn is fine — the review simply waits for it. That wait
is bounded: if the source never becomes observable, the [#1791
watchdog](../releases/v1.4.0.md#circuit-watchdog-fails-fast-on-never-observed-agents-1791)
ends it after 15 minutes with "agent produced no session identity or report
within 15 minutes — inspect the agent terminal" instead of holding the run for
the full active-wait budget, as in the [Muse Index review](../archive/2026-09/circuit-run-183-muse-index.md).

The title-bar control is stricter than the backend on one axis: when the
*source* harness cannot yield a turn (a plain Terminal, or a harness with no
attention hook, no passive turn watcher and no result-file handoff), the control
stays focusable but is marked unavailable, because `await_source` and `verdict`
would otherwise park forever waiting for a status the harness never reports.
Activating it opens the reason instead of starting a run; when the node can still
be inspected, the dialog offers **Open Agent Changes** as the manual next step.
The same unavailable affordance carries the backend's resume-required explanation
when no live source process exists. The reviewer must likewise be an eligible
harness. A harness whose only signal is its
[result file](circuit-session-observation.md#result-file-turn-completion)
(DeepSeek Harness) is eligible on both sides: every prompt the
review sends it owes a result file. Its current turn at `await_source` was not
prompted by the review, so that step reports `TurnCompletionUnobservable` at
once and the person moves it on from the Overview tab when the agent is done. The first-writer-wins dedupe (issue #1660) still hands back the
original run id on a retry.

## Unverified checkpoints and evidence history

An **Unverified Checkpoint** holds the current attempt when its evidence window
expires or an external action may have been sent without a recorded result.
Open **Circuit Run History** in the expanded run to inspect recorded transitions,
observations, action intent, possible dispatch, and operator decisions.

For an uncertain GitHub action, inspect GitHub before recording **completed** or
**not performed**, and supply a reason and supporting evidence. These records
are operator attestations. They do not grant tool permission or review approval.
Recording **not performed** leaves the checkpoint unresolved and offers a
separate **Retry as new attempt** action. A stale action requires refreshing the
history. Unknown GitHub effects are never automatically replayed.

The complete action-by-action journal, provider contract, cancellation, and
restart inventory is in the [Circuit effect recovery contract](circuit-effect-recovery.md).

A run that needs a person says so on its card, outside the history. The card
names the run after its implementation agent (falling back to the issue or PR
title once that node is closed), shows when Autopilot started, finished and how
long it ran (queue time excluded, wall-clock times), and a **What to do next** box
explains what happened in plain words with the raw error behind a disclosure. Its
data comes from the lightweight `circuit_run_attention` command, which carries the
unverified steps with their allowed actions and, for a failed run, the recovery
options below.

A failed run can be reopened at its failed step with `recover_failed_circuit_run`:
**Retry this step** runs it again as a new attempt, and **I've done this —
continue** records an operator attestation and moves on. One
eligibility decision (`db::circuit::step_recovery::build_recovery`) feeds both the
buttons and the command, so a button is shown only when the command accepts it. A
review verdict, a pull-request lookup, a merge check or a spawn can never be
attested; a closed agent blocks retry until it is resumed from Archive. The run
re-enters the admission queue (flagged `operator.recovered`, so a disabled circuit
does not park it), steps cancelled by the failure sweep are recreated, and earlier
history is kept. A review that simply did not approve keeps its own **Review
again**.

Circuit Run History opens on the key events only (run state, steps that failed or
need a person, operator actions, waits); observations, wait windows and effect
bookkeeping are behind **Show technical detail (N more)**.

Agent checkpoints offer **Recheck evidence** for the same attempt. This restarts
the observation window without sending the original prompt or requesting an
automatic continuation. Eligible agent handoffs also offer **Record completed**:
inspect the work and attest that this step can advance. The standalone
history form also accepts a reason. When
that completion re-enters a bounded review and a round remains, the run card, the history action and
the phone all say **Start the next review** instead. On the last allowed round
they say **End the review**. Recording it stops the review. When recovery
can continue the graph, Review again adds one more round after the run stops. A
custom loop tells the person to open the implementation agent and inspect the
failed step. The next worker tick asks
the reviewer to look again only while a round remains. This is an operator decision, not verified lifecycle
evidence, and it does not approve the review. Missing agent attachments,
known unfinished child work, conflicting evidence, and unresolved human requests
cannot be completed this way; review-verdict and approval gates remain separate.
Recovery controls appear before the retained history entries.

If a feedback prompt is staged in a terminal, submit it there and confirm that
the harness accepted it before recording the prompt-delivery step as completed.
Do not mark it not performed and retry while the staged text remains: that can
duplicate the prompt. A changes-requested review can authorize feedback recovery;
it does not need an approved verdict first.

Uncertain OpenPr actions with a saved repository and branch get up to five
automatic read-only lookups, a minute apart, on the same attempt. A matching PR
restores its identity and advances the run without creating another PR. The
allowance survives restart; after it is exhausted, **Recheck evidence** remains
available for a deliberate lookup.

Observed human-input waits and explicit approval gates
are excluded from the evidence deadline; native wait coverage across harnesses
is still being integrated.
A yielded foreground turn alone cannot complete a spawn that was assigned work.
Native child/background observation is still being integrated; the current
status projection has reduced confidence and cannot prove complete ownership.
See the [acceptance record](../archive/2026-09/circuit-reliability-acceptance.md) for the remaining
implementation and live-verification gaps.

Review Runs pin their graph, reviewer launch configuration and behavior revision
when created. Later model, effort, argument, runtime or provider-route edits
apply to future runs. Continue carries the retained configuration into its
successor. A copied review remains continuable while its borrowed source,
reviewer, explicit verdict, feedback, approval and bounded-loop structure remain
verifiable; changing that structure requires manual recovery.

## Blueprint authors

On prompt injection and classifier steps, select **Triggering agent** to target
the source (`target_node_id: "$source"`). It is a borrowed reference in the run
context, not an owned spawn step. Close/status actions cannot target it; normal
cancellation and reviewer cleanup preserve the original Agent Node and worktree.

Node-started runs supply `source.agent_id`, `source.name`, `source.path` (the
canonical spawn path), and `source.base_ref` (the Mesh's review baseline).
`source.output` becomes available after a source completion classifier runs.
These variables appear in the editor's template reference. Ordinary Trigger
Now has no source context and rejects graphs requiring a source binding.

`AwaitAgentTurn` classifies completion using a readable transcript even when
the source finished before the run started. `ReviewVerdict` completes with
`completed` for explicit approval and `working` for findings requiring changes.
An unclear or incomplete review classified as `blocked` parks the step as
Unverified and notifies once instead of following a routing edge. These are
circuit outcomes, not agent lifecycle statuses. Circuit reviewer prompts now
ask for a
final `BUILDMESH_REVIEW_V1: APPROVE`, `REQUEST_CHANGES`, or `BLOCKED` line
(the prefix is required for each value). Fix feedback in the node-review preset
asks for `BUILDMESH_HANDOFF_V1: READY` or `BLOCKED`, with the same narrow
BLOCKED meaning as the issue-driven phases. Valid result lines route
without another model call; malformed or conflicting result lines cannot approve.
The full report still carries findings and verification. Legacy free-form reports
reuse the configured Autopilot classifier and existing verdict fallback.

A fresh explicit result can establish report readiness despite a stale Running
status. Session, input, report-revision, known child-work and human-request checks
still apply. This is report-based handoff, not verified lifecycle completion.
Dispatch appends the contract to saved/custom prompts without changing their
review scope. Existing historical reports are not rewritten or auto-approved.

Reviewer dispatches, first round and re-review, also ask, when the repository
provides the [development harness](../agents/development-harness.md#start-and-resume),
for the `currentContentTree` from `npm run harness -- review --show`, captured
before inspection and reported as `Reviewed content tree: <hash>` after any
required first line such as `Reviewed commit:`. When an agent reviewer
approved, the merge hand-off (`resolve_review_prompt` in the stepper) takes the
last such hash from that approving report and, ahead of the merge steps, asks
the implementer to record the approval and finish its harness task, because a
rebase changes the reviewed code. A human approval, or an approving report
without a hash, asks the implementer to leave the task open instead.

The implementation lives in `circuit/node_review.rs`, the pure
stepper, and the existing Circuit worker. The built-in review graph is a
per-Mesh preset row (`is_preset = 1`) reused by every invocation and excluded
from user-authored blueprint lists; old duplicate preset rows are collapsed by
the schema migration. Each run stores its borrowed source in the indexed
`source_agent_node_id` foreign key (with the context copy retained for
templates), while only reviewers occupy owned `agent_node_id` step
associations. The reviewer footprint reserves one additional automated-agent
slot. The Circuits Probe offers **Inspect Review Blueprint**. The inspector is
read-only and offers **Copy to editable Circuit**, which creates an independent,
disabled manual Circuit on the same Mesh. Copying transfers no runs or history.
The preset retains its reports and has no trigger, enable, or delete controls.
Worker source-health checks, ownership, and cleanup use the relational source
binding; graph template expansion and target resolution retain the context
copy.


## Legacy automation retirement

Startup cancels active legacy Autopilot runs before automatic session recovery,
disables legacy scheduling, and durably queues owned processes to stop. A stop
that is interrupted is retried without dispatching more work. Agent Nodes,
worktrees, PR identities and legacy history are retained. Cancelled legacy work
is excluded from automatic resume. Legacy enable commands reject activation.

The Autopilot Probe destination now exposes retained settings read-only and a
link to Circuits. Configure Circuits manually: no legacy settings or runs are
converted. Circuit run capacity remains independently editable and does not
inherit the old legacy concurrency value.


### Human request evidence

Circuit history distinguishes input, permission, ordinary questions and review
approval. Identified Claude/Codex callbacks retain their request ID and originating
session/turn; only a matching response resolves that request. A tool result may
resolve its matching tool question and permission, but supplies no completion
proof. Generic Working, Stop and prompt-submission signals do not answer requests.
Missing request correlation remains visible with reduced confidence and no automatic
timeout. Status projections retain their lifecycle-transition time so a delayed
snapshot cannot recreate a request already answered by newer native evidence.
Paused and terminal runs show retained waits as history, without active-wait actions.

Codex permission callbacks that omit a request ID retain an uncorrelated permission
wait. An unrelated tool result cannot resolve that wait. Inspect the harness's
permission state and the recorded evidence; generic activity is not approval.


### Evidence reconciliation history

The built-in Review Blueprint is available for inspection and copying before the
first review run. Its graph, settings and history cannot be deleted or edited as
an individual Circuit; deleting its entire Mesh remains a separate operation.

Run History records pinned behavior/graph identity and effective reviewer selection,
model and effort, evidence-window changes, run and step capacity waits, added
review rounds, and continuation prompt intent, possible dispatch and outcome.
Unchanged polling results do not add repeated entries. Arguments, endpoints and
prompts are excluded from the configuration history summary. Historic linked
review runs retain their lineage entry after consolidation under the original
Circuit. A retention sweep removes a run together with its history. Every entry
additionally names its source (who/what
produced the event) and disposition (what Buildmesh did with it) beside its
identity and time, so waits, capacity waits, configuration pins and recovery are
diagnosable uniformly; a cleared wait records `resolved` and keeps the attempt it
was parked on.

Conflicts retain their cause and triggering evidence identity. A validated Codex
foreground pull may resolve only the matching foreground conflict, and its file
fingerprint is checked again before persistence. Ownership, identity and legacy
conflicts remain unresolved. Foreground reconciliation cannot supply missing
child/background coverage, answer a human request, or approve a review.
