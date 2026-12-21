---
name: review
description: Independently review a Buildmesh branch or working change against its spec and engineering contract; follow up on batched review repairs before final approval.
---

# Review a Buildmesh change

Read the [engineering contract](../../../docs/agents/engineering.md) and
[review and repair policy](../../../docs/agents/development-harness.md#review-and-repair).
The implementer requests an independent reviewer; the implementer cannot
approve their own work. A review request authorizes inspection and focused
read-only checks. Publish review comments only when the user authorizes them.

## Establish the change

Use the task's immutable base or the supplied comparison ref. Record the
current HEAD and working-tree state. Inspect the complete change since that
base. Before inspection, run `npm run harness -- review --show` and retain its
`currentContentTree` hash; return that exact hash with your verdict. If code
changes during inspection, inspect the new change before capturing a new hash.
Include staged, unstaged, deleted and untracked files; an isolated
repair diff is insufficient for the initial review. Read the originating spec,
observable acceptance criteria and available verification evidence. State
missing evidence and mock/runtime limits explicitly.

## Initial pass

Review the whole change against both the spec and documented standards.
Read the relevant [design and evidence standards](../../../docs/agents/engineering-reference.md#design-for-evidence)
for the changed boundaries. Use [isolated review checks](../../../docs/agents/development-harness.md#isolated-review-checks)
when builds or tests would write into the reviewed checkout or shared caches;
record the helper's pinned revision and account for uncommitted changes separately.
For a change that adds anything visible at rest, check its stated attention
tier and placement-test answers against
[What the interface is for](../../../DESIGN.md#what-the-interface-is-for); a
missing tier, or an addition past a surface's at-rest budget, is a required
correction.
Report all substantiated findings in one batch, with file/location, severity,
the violated requirement or invariant, and a concrete failure scenario or
missing evidence. Separate required corrections from optional suggestions.
Complete the pass before reporting; a single finding is not a stopping point.
Exhaustiveness is best effort, since subsequent repairs may introduce defects.

## Follow-up pass

Load the previous round with `npm run harness -- review --show`. It returns the
last verdict, the findings still outstanding, and the paths whose content
changed since the last round reviewed, so the round starts from the recorded
state instead of re-reading the whole change. It reads the ledger and records
no round: it refuses a verdict in the same command, and it reports a snapshot
of the tree rather than a consistent view of it.

Check the resolution of each required finding
through code and evidence, then inspect the repairs for new defects and
interactions with the rest of the change. Identify whether a new finding was
introduced by the repair or missed in the earlier pass. Expand to a complete
review when history is unavailable or scope changes. Report all remaining
findings together.

Run the scoped check for the change under review
(`npm run harness -- check --base <base>`); it selects the checks the changed
paths actually reach. Require broader checks during repair when the affected
boundary warrants them; full verification is required for final handoff.
Keep unresolved failures and evidence gaps visible until they are resolved.

## Verdict and handoff

Return APPROVE, REQUEST_CHANGES or BLOCKED, the reviewed revision and any
working-tree changes, findings, and a summary of evidence and its limits.
REQUEST_CHANGES lists required corrections; optional suggestions are separate.
BLOCKED names the missing prerequisite. APPROVE explicitly endorses the
complete current change and has no unresolved required findings.

Record the verdict with `npm run harness -- review --verdict <verdict>
--reviewer <name> --summary <text> [--finding <text>]...`. Add the
reviewer's captured hash with `--reviewed-tree <hash>` for APPROVE; use the
hash from the review, rather than recapturing it while recording a verdict.
A mismatched or missing approval hash is refused. The name and hash are a
reviewer attestation; the CLI does not authenticate reviewer identity.
It stores the reviewer, verdict, findings and the reviewed code in the task
and appends the round to the review ledger. An approval carrying findings is
refused. The binding is the code, not the machine: a
reviewer working in another environment still covers the tree it reviewed, and
`npm run harness -- status` names the differing environment fields.

Semantic approval can precede final verification, but completion requires a
PASS from scope-complete `npm run verify`, acceptance evidence and independent
APPROVE recorded for that same final tree. Preserve those completion guards.
Any later source edit requires refreshed evidence and approval; approval of an
older diff does not cover later unreviewed edits. `npm run harness -- finish`
stays with the implementer; reviewers do not finish the author's task.
