# Development harness

Current contributor and agent workflow. The repository harness records a task,
selects checks, and refuses a successful `finish` without current check,
acceptance, and review evidence. It complements Buildmesh's product Circuits;
it does not change their state machine or automatically publish anything.

## Start and resume

Run from the intended worktree with Git, Node/npm, Bun, and installed dependencies.
Rust checks also require Cargo and the Tauri platform dependencies. Browser
smoke requires `npx playwright install chromium`. Windows worktree setup is
documented in [Worktree setup](#worktree-setup).

Create an ignored `.tmp/task.json`, for example:

```json
{
  "goal": "Preserve terminal state while switching meshes",
  "criteria": ["Switch away and back; the same terminal retains its buffer"],
  "plannedEdits": ["src/components/Terminal/TerminalRegistry.ts"],
  "nextAction": "Inspect terminal ownership and the existing retention test",
  "agent": "codex",
  "model": "record the actual model when known"
}
```

```powershell
npm run harness -- start --spec .tmp/task.json
npm run harness -- status
```

Flags do the same without a file. Repeat `--criterion`, `--planned-edit`,
`--evidence`, `--decision` and `--blocker` for each entry; each replaces the
whole list, as the file does:

```powershell
npm run harness -- start --goal "Preserve terminal state" --criterion "Switch away and back; the buffer remains"
npm run harness -- update --phase review --evidence "terminal-container-reuse passed"
```

Start resolves HEAD as the immutable comparison base. Supply `base` in the spec
when resuming work that already contains commits. Unfinished tasks cannot be
overwritten. State lives in ignored `.harness/active-task.json` in this worktree,
so separate worktrees cannot share a task or receipt. `status` is the resumption
entrypoint after compaction or restart; it includes goal, criteria, plan, phase,
decisions, blockers, next action and check status. Do not load the entire
architecture primer: follow the relevant section to its owning module.

Use `update --spec .tmp/progress.json` for phase, next action, decisions,
blockers and acceptance evidence. Goal, identity and base stay
fixed. Phases are understand, plan, implement, verify, review and blocked;
`finish` alone sets complete. Each criterion needs one evidence string, in
criterion order, describing the command/artifact and observed outcome. The
review result is recorded with `npm run harness -- review` (below), which
carries the reviewer, summary and an explicit
APPROVE/REQUEST_CHANGES/BLOCKED verdict, plus findings when there are any.
An `update --spec` review field takes the same shape, and the same rule
refuses a malformed one before anything is written. Completion requires
APPROVE with no unresolved findings and the reviewer's explicit `reviewedTree`.
Acceptance evidence is bound to the environment-bound fingerprint when it is
recorded; the approval is bound to the code it was recorded for. Editing code
requires recording both again.

```json
{
  "phase": "review",
  "nextAction": "Finish after independent review",
  "evidence": ["terminal-container-reuse regression passed; real PTY check recorded separately"],
  "blockers": []
}
```

Record the reviewer's verdict with `npm run harness -- review --verdict <verdict>
--reviewer <name> --summary <text> [--finding <text>]...`. That command is the
only writer of a verdict: it appends the round to the review ledger and records
the reviewer, verdict and findings in the task. A verdict in an `update --spec`
file is recorded through the same path, so the ledger and the task record the
same round.

Before inspecting the change, the reviewer captures `currentContentTree` from
`npm run harness -- review --show` and returns that hash with the verdict.
An APPROVE requires `--reviewed-tree <hash>` on the review command, or
`review.reviewedTree` in an update spec. Both writers reject a missing or
stale approval hash before recording progress. The recorder uses the hash the
reviewer supplied; recapturing it after an edit does not establish review.
Legacy approvals without an explicit hash require a fresh review. Keep earlier
reports as historical artifacts rather than backfilling approvals for current
code. The name and hash are attestations; the CLI does not authenticate who
performed the inspection. Independent inspection remains a workflow requirement.

A Buildmesh review Circuit asks its reviewer for this hash as a
`Reviewed content tree: <hash>` line and passes it to the implementer with the
merge hand-off. The implementer records the approval and runs `finish` before
rebasing for the merge; see
[Agent Node Circuits](../development/agent-node-circuits.md).

The approval is bound to the **code** the reviewer read, not to the environment
the reviewer ran in. The reviewer and the implementer are separate processes and
are not required to share a target directory, so an approval recorded elsewhere
still covers the verified tree; `npm run harness -- status` names the differing
environment fields under `review.environment` when it does. A later edit is a
different code tree and needs a new approval.

`npm run harness -- review --show` reads the ledger and records no round. It
takes no lock, so it can run while a verify holds one, and it reports a
snapshot of the tree rather than a consistent view of it. It refuses to be
combined with `--verdict`, `--reviewer`, `--summary`, `--reviewed-tree`, `--finding` or
`--findings-file`, because a read that silently discards the write it was
given loses the round without an error.

## Review and repair

This workflow adopts batched findings (option B) and fast repair checks
(option D) from #2122. During an independent review's repair loop, use fast checks
plus focused behavioral regressions; run scope-complete verification when the
candidate is stable and before successful handoff. Final completion continues
to require current verification, acceptance evidence and independent APPROVE
for the same tree.

`npm run verify` refuses a repair-loop run while the task is in `implement`
or its last recorded review is `REQUEST_CHANGES`. It names the fast alternative,
`npm run harness -- check --base <base>`, before starting any gates or counting
an attempt. When scope-complete verification is deliberate, use
`npm run verify -- --repair`. The receipt and verification event record the
opt-in, starting phase and last verdict. Each repair-loop invocation needs its
own opt-in; moving to `verify` does not clear a `REQUEST_CHANGES` verdict.
When the candidate is stable, move out of `implement` and record independent
approval, or use `--repair` for the final verification before renewed review.

Use the [review skill](../../.claude/skills/review/SKILL.md) with the task's
immutable base, complete change, acceptance criteria, existing findings and
available evidence. The first pass checks the whole change against the spec
and engineering contract, reporting all substantiated findings together and
separating required corrections from optional suggestions. Exhaustive means
a complete best-effort pass; repairs can still introduce new defects.

After REQUEST_CHANGES:

1. Record the verdict and findings with `npm run harness -- review --verdict
   <verdict> --reviewer <name> --summary <text> [--finding <text>]...`
   (adding `--reviewed-tree <hash>` for APPROVE), and
   keep the task active while repairing the batch. The command writes the
   reviewer, verdict, findings and the reviewed code into the task and appends
   the round to `.harness/reviews.jsonl`. An approval that still carries
   findings is refused, and the approval covers the code it was recorded for.
   Review updates do not require a fresh full verification receipt.
2. Run fast checks and the regression tests that exercise each affected
   production boundary. Claude's advisory `.harness/fast.json` covers agent
   rules, changed-file lint and TypeScript checking; it runs no behavioral or
   Rust tests. Every other harness — Codex included — runs
   `npm run harness -- check`, which maps the diff onto that same fast set plus
   `vitest run --changed <base>` and `cargo test --lib <module>::` for the
   changed files. It is advisory and writes no receipt: a scoped check that
   passes (or that executes zero tests) is not completion evidence, and
   `npm run verify` still decides completion.
3. Broaden checks during repair when changes affect shared contracts,
   migrations, security, lifecycle ownership, dependencies or platform/build
   behavior. A failed full check remains unresolved until the failing check
   and affected checks pass; a passing subset supplies diagnostic evidence.
4. Before pushing the repair, run `npm run self-review -- --base <base>`. A
   repair that adds explanation or tests adds claims the next round audits, so
   delete or soften a disputed claim rather than defending it at length.
5. Give the reviewer the repair diff, previous findings and executed checks.
   `npm run harness -- review --show` carries the first two: it reports the
   last verdict, the findings still outstanding and the paths whose content
   changed since the last round reviewed. Follow-up review checks the
   resolution of each finding, new defects and the repair's interactions with the
   whole change. A reviewer without that history, or a change that expands
   scope, needs a complete pass.

Once the reviewer has no outstanding corrections, run `npm run verify` for
all applicable gates, reusing PASS results only while their declared inputs
match. Record acceptance evidence and independent approval of the complete
final revision. A follow-up approval may reuse earlier inspection, but it
must explicitly cover the current whole change. Source edits during or after
this final verification require refreshed verification, acceptance and review
evidence before completion. Fast results never replace the final receipt.

Continue the repair loop within the active task; use progress updates for
intermediate status. `finish` and the Stop hook still reject incomplete or
stale evidence. CI and release checks remain independent safeguards; mock
browser checks do not replace required real-runtime acceptance evidence.

## Worktree setup

Use `npm ci` in a fresh checkout. Fetch the release tags too: run
`git fetch --tags` (add `--unshallow` in a shallow clone). The app-version
test resolves the latest published release with `git describe`, so a clone
with no tag reachable from HEAD cannot run that comparison. It reports
that as a skip naming this remedy rather than a failure — a skip with a
printed reason, visible in the test output — and the comparison runs again
once the tags are present. CI checks out full history (`fetch-depth: 0`),
so the comparison runs there regardless.

In a secondary worktree, link the main
checkout's installed packages instead:

```powershell
npm run harness -- link-deps                  # packages from the main checkout
npm run harness -- link-deps --cargo-deps     # also seed a private src-tauri/target (below)
npm run harness -- link-deps --cargo-target   # or share one src-tauri/target (below)
npm run harness -- link-deps --from <path>    # another checkout instead of the main one
npm run harness -- unlink-deps                # remove the links link-deps made
```

`link-deps` finds the main checkout from `git worktree list` and refuses, with
a message to run `npm ci`, when `package.json` dependency fields or
`package-lock.json` differ, when installed source package versions disagree with
the lock or a required package is missing, when the source has no `node_modules`, or when the
worktree already has a real install. Each package is linked individually under a
private `node_modules` root; `.bin` shims are copied and bundler caches
(`.vite`, `.vite-temp`) stay local. Running it again refreshes its own links.
Do not run `npm install` or `npm ci` over linked packages: they write through
the links into the main checkout. Run `unlink-deps` first.

`unlink-deps` removes links with non-recursive unlinks, so it does not prompt
and leaves the main checkout's files in place. It also removes a manual whole-directory
`node_modules` junction and a linked `src-tauri/target`, and leaves a real install
alone. In a `node_modules` that `link-deps` created, it removes the links found on
disk (any symlink or junction there, including ones left by an interrupted
`link-deps`), so rerunning `unlink-deps` or `link-deps` recovers from an interrupted run.
Do not remove a junction with `Remove-Item`: PowerShell prompts, which hangs a
headless runner indefinitely, and `-Recurse` can delete the junction's target.
Reviews that must leave the dependency checkout's caches alone use
[isolated review checks](#isolated-review-checks), which share the same linking code.

Run Vitest with `NODE_ENV=test`; a production React runtime makes render tests
fail with `React.act is not a function`. The harness sets the environment for
its test and build gates. Build `dist/mobile/` with `npm run build:mobile` before
Cargo tests, and rebuild it after mobile source changes.

On Windows, run Rust checks through `scripts/rust-test-shards.mjs` or
`scripts\check.ps1`. A new worktree has three ways to get a Cargo target, and
the choice decides most of what a Rust gate costs. Measured on a 4-core Linux
host (test profile, then Clippy):

| Target | First build in the worktree | Later builds |
|---|---|---|
| Empty private target | 233 s + 135 s: every dependency compiles twice before a line of this repository does | incremental (about 35 s per gate after a one-function edit) |
| Seeded private target (`link-deps --cargo-deps`) | 4 s copy, then 121 s + 92 s for this repository's local packages | incremental, and other worktrees compile at the same time |
| Shared target (`link-deps --cargo-target`) | 120 s + 89 s | the same 120 s + 89 s again after every other worktree's build |

- **`link-deps --cargo-deps` is the setup for agents that work at the same
  time.** It copies the main checkout's compiled registry dependencies
  (`debug/deps`, `debug/build`, `debug/.fingerprint`, with modification times
  kept and copy-on-write where the filesystem supports it) into a private
  `src-tauri/target`, leaving out the fingerprints and libraries of this
  repository's own packages. Cargo accepts
  the copied dependencies as fresh, so only this repository's local packages
  (the root crate and its path dependencies) compile, and they keep their own incremental cache from then on. It copies
  nothing into a target that already has `debug/deps`, and it discards the copy
  when the source target changed while it was being read. A copy in progress
  is marked by `.buildmesh-seeding` in the target, so a copy that was killed
  is removed and started again by the next run instead of being trusted. The cost is disk:
  about 2 GB per worktree after the copy, more as it builds. `verify` and
  `check` print this command when a worktree with Rust work has no target and
  the main checkout has one.
- **`link-deps --cargo-target` shares one directory** through a junction to
  the main checkout's absolute target (ADR 0044). It costs no disk, but rustc's
  incremental cache is bound to the absolute source path, so each switch
  between worktrees recompiles the crate in full, and Cargo's lock makes the
  worktrees wait on each other. Use it for worktrees that take turns.

Every Cargo command run inside `src-tauri/` carries the worktree's own path in
`BUILDMESH_TEST_ARTIFACT_OWNER`: `src-tauri/.cargo/config.toml` sets it for a
command typed in a shell, and `artifactOwnerToken` in
`scripts/rust-artifact-owner.mjs` computes the same value for the harness. These
properties follow:

- **A shared target rebuilds for the worktree that compiles.** Cargo
  fingerprints a path package by modification time and leaves its directory
  out, so another worktree's build can look fresh (issue #2339). `build.rs`
  declares the variable as a rerun trigger and the proc-macro crate reads it
  with `option_env!`, so Cargo sees a different value and rebuilds both
  packages. The two sources spell the value differently (a path, and a hash
  of it); inside `src-tauri/` the configuration wins because of `force = true`,
  so both kinds of run compile with the path. The stamp in the binary is
  computed from the manifest directory, not from this value. The runner still checks the stamp in the copied library binary
  and, when it is missing, deletes the local packages and compiles again.
- **A release build ignores the value.** `build.rs` and the proc-macro crate
  read it only outside the release profile, so release artifacts stay reusable
  across worktrees that share a target.
- **The harness and a hand-run `cargo` share one build.** Neither sets
  `RUSTFLAGS`: Cargo keeps a separate copy of every dependency per flag value.
  `build.rs` passes the linker flag that suppresses PDB files instead.
- **A commit does not recompile the crate.** `build.rs` embeds the commit and
  the build time only in an app build (a release profile, or a Tauri CLI build),
  so a test build has no reason to change when `HEAD` moves. A Cargo invocation
  over unchanged sources is a no-op (0.4 s).

## Isolated review checks

Run checks against a pinned committed revision without writing build output or
cache files into the reviewed checkout:

```powershell
node scripts/review-checkout.mjs --ref <reviewed-sha> -- npm run build
node scripts/review-checkout.mjs --ref <reviewed-sha> -- node --test tests/agent-infra/check-agent-diff.test.mjs
```

The helper creates a detached Git worktree under this checkout's ignored
`.tmp/review-checkouts/`, prints the resolved revision and path, runs the command
there, and removes its checkout on normal success or failure. Source edits and
untracked files are not included; review those separately in the original diff.
For several commands in one checkout, run a task-local Node script as the command.
A killed helper may leave its printed checkout behind; inspect that path and use
`git worktree remove --force <printed-path>` to remove only that checkout.

Installed packages are linked individually, with a private `node_modules` root
and copied bin shims. Vite's `.vite` and `.vite-temp` caches stay in the review
checkout. Cargo output, npm cache and temporary files also use private paths.
Package directories themselves are shared: use this mode for build and test
commands that do not modify installed packages. Dependency inputs must match
the source checkout. Use `--no-deps` to avoid sharing packages and run a
script that installs dependencies before checking a different dependency revision.

Git metadata no longer matters for CSS: `src/App.css` imports Tailwind with
`source(none)` and lists the HTML shell and the frontend sources as the whole
input (issue #2471), so a source extraction and a real checkout emit the same
utilities. A new directory that carries classes must be added to that list, and
`tests/agent-infra/tailwind-source-boundary.test.mjs` fails until it is. Use the
helper or a real detached worktree for the other reasons — shared packages and
private build caches — not to supply Git metadata.

## Detached dev processes

Use a background server for repeated browser checks:

```powershell
npm run dev:bg -- --port 3999 --timeout-seconds 60
node scripts/ui-shot.mjs --mock --mock-url http://127.0.0.1:3999 --out .tmp/ui-after.png --steps .tmp/steps.mjs
npm run dev:stop
```

Start binds loopback with a strict port, waits for HTTP readiness, and returns
the PID, URL and `.harness/logs/dev-server.log` path. Ownership lives in
`.harness/dev-server.json`, including the PID and a private control token.
Repeated starts reuse this worktree's server; a different requested port
requires stopping it first. Occupied ports fail rather than adopting another
server. Stop confirms ownership through the private loopback endpoint and
closes only that Vite instance. Stale dead-PID records are removed; a live PID
whose ownership cannot be confirmed is left alone with a diagnostic. Stop
retains that record on failure; a new start discards the unconfirmed record
and tries a fresh strict-port launch without stopping the old PID. An occupied
port still fails. CLI operations serialize with `.harness/dev-server.lock`
and reclaim dead owners.
Startup failure or timeout ends the newly launched child. Its handles are
redirected, so the invoking shell can exit while the ready server keeps running.

Native app launchers support `scripts\run-dev.ps1 -Detach -CdpPort 9223`
and `scripts/run-dev.sh --detach`. They still build synchronously, then wait up
to 30 seconds for a new `started|ready` log entry while the launched PID is
alive. Configure that readiness budget with `-ReadinessTimeoutSeconds <n>` or
`--readiness-timeout-seconds <n>` (1–300 seconds). A panic, early exit or timeout
fails the launch and cleans up its PID. Success prints the PID and app log path
and leaves the app running. Windows uses an independent ShellExecute launch
with normal GUI visibility; macOS/Linux redirect console output to
`.harness/logs/dev-app.*.log` with nohup.
Stop the printed dev PID when finished. A dev instance belongs to the worktree
that launched it: the launcher records it in `.tmp/dev-instance.json` and stops
only that PID, plus any `buildmesh-dev` running *this* worktree's executable.
A linked worktree also gets its own app-data profile and port range, so two
worktrees can each hold a dev instance without touching each other's ports or
agents; the stable hub is unaffected either way. See
[startup-and-profiles](../development/startup-and-profiles.md) for the identity
rules and the `BUILDMESH_PROFILE_DIR` / `BUILDMESH_PORT_OFFSET` overrides. Each
launch prints its `Dev ports:` and `Dev profile:` lines, so a check can name the
ports it expects. Without detach, the existing launch check retains its
process-alive fallback.

UI-only checks use `ui-shot --mock` first on every host, with functional
assertions, inspected screenshots and elapsed time recorded in the PR. This
needs Vite and Chromium but no native build. Use the native dev profile when
the backend is part of the change or required acceptance needs real runtime
evidence; see the [UI verification skill](../../.claude/skills/verify-ui/SKILL.md).

## Scoped check

`npm run harness -- check [--base <commit>]` is the fast check every harness can
run, so a session without Claude's PostToolUse hook still gets real coverage from
the diff instead of running focused commands by hand. It maps the changed paths to
the agent rules, changed-file ESLint and `tsc` gates the hook already runs, adds
`vitest run --changed <base>` when a frontend file changed, adds
`cargo test --lib <module>::` for each changed Rust module, and re-runs the
`#[path]` module-table guard when a Rust source file changed. The mapping is
table-driven in `scripts/harness-check.mjs` and tested per category.

It is deliberately weaker than `verify`, which stays the completion gate:

- It writes no receipt, takes no `.harness/lock`, and cannot finish a task, so it
  can run beside a verify. Its Vitest and Cargo runs do queue for the
  machine-wide heavy-gate slots and print `QUEUED <gate>: ...` while they wait.
- A check that executes zero tests is not behavioural evidence. Report the
  executed count; `npm run verify` supplies the required coverage.
- A change with no module filter — the crate root, a manifest, the build script,
  an integration test — runs the whole `cargo test --lib` suite, and a path under
  `src-tauri/tests/` is not covered by `--lib` at all, so it needs `verify`.
- A frontend selection is narrower than `planGates`, and deliberately so. The plan
  treats an unknown path as both product layers, and `categorisePath` calls every
  `tests/` path 'frontend'; this check selects Vitest only for the trees Vitest
  actually runs over — `src/`, `mobile/`, `public/`, `tests/unit/`,
  `tests/integration/`, `tests/setup/`, `docs/brand/` and the vite/vitest configs.
  An edit to `tests/agent-infra/**`, `tests/e2e/**` or `tests/lint-fixtures/**`
  does not start Vitest, because those tests are not in the Vitest run and
  `vitest --changed` would select nothing.
- It derives the scope for a Rust `#[path]` module from the declaration. The
  `rust-paths` gate checks that the included source and its route resolve
  before Cargo starts. Explicit routes still cover shared suites, non-Rust
  inputs and platform-gated suites that need a runnable parent.
- Edits to the shared PR-feed fixture builder, its TypeScript project or
  generated wire types run `npm run check:wire-fixtures`.

## Verify and finish

Run `npm run verify` in the foreground when it fits. The frontend and Rust
gates run as two concurrent lanes (see below), so an idle machine finishes a
Rust and frontend run in roughly the time of the longer lane, inside a single
ten-minute tool call. Each product gate runs the work the diff can affect; see
[What a product gate runs](#what-a-product-gate-runs). Documentation- and harness-only changes take seconds.
When the run may not fit (a busy machine, or a harness that caps calls lower),
start it in the background and block on it with `harness wait` rather than
polling with sleeps:

```powershell
npm run verify                       # foreground; or start it in the background
npm run harness -- wait --max-seconds 540
npm run harness -- update --spec .tmp/progress.json
npm run harness -- finish
```

The Claude `Bash|PowerShell` PreToolUse
[waiting guard](../../.claude/hooks/guard-waiting.mjs) refuses `Start-Sleep` /
`sleep` paired with common process/job probes, harness status checks, or reads
of `.harness` artifacts and `.log` / `.out` files. This includes a single
sleep followed by a check, as well as loops. For other background work, block
until the task completes and read its output once (the task tool's blocking
completion option, shell `wait`, or PowerShell `Wait-Process` / `Wait-Job`).
Bounded delays without these polls remain allowed. A loop run with
`run_in_background: true`, or as a Monitor, is allowed too: Claude Code wakes
the agent when it exits, so it spends no turns. The guard is a heuristic: it
reads a script quoted after `bash -c`, but computed commands are outside its
scope. The same blocking
workflow applies to agents whose tool hooks do not run this guard.

`wait` blocks until no harness operation holds `.harness/lock` (a verify holds it
for its whole run), then prints the receipt summary: the outcome line, then each
nonpassing gate with its reason and log path, in at most about 20 lines. It exits
0 on PASS, 1 on FAIL, 2 on BLOCKED and 124 on TIMEOUT. If the limit passes while
the run is still going it prints the gates finished so far, exits 124, and can be
called again; the run itself is not stopped. It also reports BLOCKED, never a
stale PASS, when no verify is running and the last receipt is unfinished or
predates the run that just ended. `--max-seconds` defaults to 540, under the
ten-minute call cap. `wait` is read-only and does not take the lock, so it
behaves the same on every harness. Each gate also writes
`.harness/logs/<timestamp>-<gate>.log` as it runs, so a log can be read while the
run is still going. A killed run is recovered automatically (see the lock
paragraph below).

### Wait for a pull request

```powershell
npm run harness -- pr-watch 2699 --max-seconds 1800
```

Run `pr-watch` in the background after pushing. It checks once a minute and
prints nothing until there is something to do, then exits with one short report:

| Report | Exit | Meaning |
|---|---|---|
| `GREEN`, `MERGED`, `CLOSED` | 0 | Checks passed, or the pull request is finished |
| `FAILED`, `CONFLICT`, `COMMENTS` | 1 | A job failed (reported while others still run), the branch conflicts, or someone commented |
| `RUNNER`, `UNCLEAR`, `BLOCKED` | 2 | A required check lost its runner (the report prints the re-run command), a run ended another way, or GitHub cannot be read |
| `TIMEOUT` | 124 | Nothing to act on yet; run it again |

The first watch reports every comment since the pull request opened; later ones
report only newer comments. Comments that carry the Claude Code footer are
skipped. While a watch runs, end the turn on any other pull-request notification
that needs no action.

`verify` first prints the advisory [self-review prompts](self-review.md):
formatting-only hunks inside behaviour commits, absolute claims in added
comments and documents, and a seven-line checklist digest. They compare the
working tree with the verification base, never fail a gate, and are not part of
the receipt's outcome; a plan substituted by a test skips them. When they
flagged something, the receipt records the count and `wait` adds one line with
the command that prints them again (`npm run self-review -- --base <commit>`),
which is also the cheap check to run before pushing a repair.

### What a product gate runs

`verify` answers "did this diff break something it can reach". CI answers "does
everything pass", on every pull request, before a merge. `planGates` in
`scripts/harness-plan.mjs` holds the rules:

| Gate | Joins the plan when | Runs |
|---|---|---|
| `frontend-build`, `bundle`, `bundle-composition` | a source, asset, config or build script of the bundles changed | the whole build |
| `frontend-tests` | the frontend scope is selected | `scripts/frontend-related-tests.mjs`: the tests whose import graph reaches a changed file, plus every test that reads files or starts processes |
| `browser-smoke` | an input of the app in the browser, or a smoke spec, changed | `verify-smoke.spec.ts` plus the changed specs; every spec when a shared e2e file or the mock changed |
| `rust-clippy` | the Rust scope is selected | every target |
| `rust-tests` | the Rust scope is selected | the library tests; the integration tests, examples and binary join when the diff touches code they use (`RUST_OTHER_TARGETS`) or is wider than Rust and frontend source |

The input lists there also key the gate cache, so a list that omits a real input
reuses a stale PASS. Rust reads three things from the frontend: the generated
bindings, `circuitVocabulary.ts` and the mobile page shell. It also reads the
wire fixtures under `android/`. `tests/agent-infra/product-test-contracts.test.mjs`
pins the paths outside the crate that Rust string literals name, files and
directories alike, and the files that climb to the repository root. A new one
fails the test until it is classified. A path assembled at run time from
variables is outside what the scan can see.

`node scripts/rust-test-shards.mjs --lib` compiles the library's test target
alone. Without it Cargo builds the library a second time without `cfg(test)` and
links the binary, the examples and the integration tests, which is about half of
an incremental compile. `RUST_OTHER_TARGETS` names the modules those targets
execute; a module they only import is left out. Rustdoc runs when the crate has a
runnable doctest, because it type-checks the whole crate before it can report
that there is none.

Three kinds of run take everything, as CI does: `--full`, an empty diff, and a
diff with a path that selects both layers without being Rust or frontend source
(an unknown path, or a script that selects or runs the gates). A change to
`package.json` or `package-lock.json` runs every test of the layers it selects,
because the import graph stops at `node_modules`.

The import graph cannot see a test that opens a file by name, so
`readsOutsideGraph` searches a test and the modules it imports from `tests/` and
`scripts/` for file, process and glob access, and always runs those tests. The
four `browser-tools` files drive the screenshot tool and the app in Chromium and
take longer than the rest of the suite together. They run when that tool, the
mock, a step file or the Vite configuration changed, or when the diff removes or
rewrites a line holding a test id or label they look up. An edit that breaks one
of their scenarios without touching such a line is caught in CI.

Two consequences to plan for. A Windows-only failure in a test that the
selection left out appears in the post-merge `platform-smoke` job or a `--full`
run, because the pull-request Rust jobs run on Linux. And a change to a shared
module still selects a large part of the suite: `providerCache` reaches about
290 of 481 files.

### Lanes and the machine-wide slot limit

Quick infrastructure gates (whitespace, shared rules, docs, README, process
spawns, contract tests, ESLint) run first, in order. The product gates then run
as two lanes at the same time, each keeping its own order and fail-fast:

The agent-infrastructure contract suite has a fifteen-minute deadline on
Windows, where its CLI subprocess and PowerShell startup costs can exceed the
five-minute deadline used elsewhere. Its assertions and failure handling are
the same on each platform.

Gates without a lane run first, one at a time, and stop the plan at the first
non-PASS: `whitespace`, `staged-content`, `agent-rules`, `docs`, `readme`,
`process-spawns`, `known-flakes`, `lint-comments` and `rust-paths`, each a few
seconds at most. Every other gate runs in a lane, and the lanes start together:

| Lane | Order |
|---|---|
| Infra | `agent-tests` |
| Checks | `lint-tests` → `readme-tests` → `wire-fixtures` → `lint-fixtures` → `docs-tests` → `lint` → `android` |
| Frontend | `frontend-build` → `bundle` → `frontend-tests` → `browser-smoke` |
| Rust | `rust-format` → `rust-clippy` → `rust-tests` → `binding-drift` |

The contract suites read the tree beside the product lanes; that is safe
because a clean run writes nothing under `src/` (the Rust export below), and a
gate that did write would fail the run's final source fingerprint check.

`rust-clippy` and `rust-tests` also wait for `frontend-build` to pass: that build
empties `dist/` (including `dist/mobile/`, which the Rust crate embeds), so the
crate must not compile while it runs. `rust-format` only parses and overlaps it.
`cargo test` truncates and rewrites every ts-rs binding on every run, so under
`npm run verify` the Rust tests export into `.harness/bindings/<inputs>/`
(`TS_RS_EXPORT_DIR`) instead of `src/types/generated/`, which other lanes read
while they run (Vitest imports `ProbeSpawnPromptExamples.json`). `binding-drift`
compares that export with the tree; on a difference it writes the regenerated
files into `src/types/generated/` to commit and fails, naming them. An export
that is missing fails the gate, and a cached `rust-tests` PASS is reused only
while its export folder still exists. The shard runner gives test binaries the
`.cargo/config.toml` `[env]` values only where the caller has not set the
variable, as `cargo test` does. A plain `cargo test` still writes the tree, so
`vite.config.ts` excludes that directory from the watcher.
With no frontend scope the Rust lane opens with `mobile-build` and has nothing
to wait for. After any nonpassing gate no new gate starts in either lane, gates
already running finish so their logs and receipt rows stay complete, and a gate
whose dependency did not pass is not run. The receipt lists gates in plan order
whatever order they finished in, and its `durationMs` is wall time.

Each command has its own deadline. A timeout is persisted and printed against
that gate as soon as its guard finishes, while another running lane may still
be draining. Its receipt row includes `elapsedMs` and `deadlineMs`, and the
reason shown by both `verify` and `wait` names those times. Command elapsed time
includes termination and bounded output draining; it excludes prerequisite
probes and time queued for a machine-wide slot. A timeout stops further gates
from starting and remains `TIMEOUT` in the receipt.

When both lanes hold a heavy gate, each of `frontend-tests`, `rust-clippy` and
`rust-tests` is limited to half the cores (`BUILDMESH_FRONTEND_TEST_WORKERS`,
`CARGO_BUILD_JOBS`, and `BUILDMESH_RUST_TEST_CORES` with two concurrent Rust
test processes; the shard runner's compile takes `CARGO_BUILD_JOBS` too). Left
at one worker per core each, the suites oversubscribe the machine and tests
with real-time bounds (process spawns, pipe drains) fail on load instead of on
a defect. The same share applies when the overlap is with another worktree: a
gate that finds another live holder of a machine-wide slot when it takes its
own gets the cores divided by the number of holders, capped at the slot limit.
The count is taken once, when the gate starts: a gate that started alone keeps
its full share if a second run arrives later. Two Rust-only verifies in two worktrees each have
a "lone" heavy lane, and each used to compile and test on every core. A lone
heavy gate on an otherwise idle machine keeps the whole machine.
`rust-clippy` is heavy for the same reason: unmarked, `cargo clippy
--all-targets` compiled using the host's full core count beside the frontend
lane's `frontend-tests` gate, a contention first flagged in the #2558 review and
left outside that change (#3180). It now takes a machine-wide slot like the
two suites and runs at half cores when the lanes overlap.

`scripts/rust-test-shards.mjs` treats its cores (the budget, or the whole
machine) as shared by its concurrent test processes: each runs
`--test-threads` = cores ÷ processes. Libtest's default of one thread per core
in every process ran 4 × 24 = 96 test threads on a 24-core host. Measured on
that host (runner alone, alternating, other sessions also loading it): 289 s
and 306 s with no failures at 6 threads per process, against 338 s with two
load failures at the default. `BUILDMESH_RUST_TEST_THREADS` or
`RUST_TEST_THREADS` still sets the per-process count explicitly.

Gates from several worktrees compete for the same CPU, so the heavy gates,
`rust-clippy`, `rust-tests` and `frontend-tests`, take a machine-wide slot
first: at most 2 run at once across all worktrees (set
`BUILDMESH_HEAVY_GATE_LIMIT` to change it). The scoped check's Vitest and
Cargo runs take the same slots: every agent iterates with
`npm run harness -- check`, and unslotted, five agents meant five suites at
one worker per core each. A
gate that has to wait prints `QUEUED <gate>: ...` naming the holders, repeats
the notice every minute, and records `queuedMs` in its receipt row; its own
`durationMs` and deadline start only once it holds a slot. Slots are files under
`%LOCALAPPDATA%\buildmesh\gate-slots` (`$XDG_STATE_HOME` or `~/.local/state` off
Windows; `BUILDMESH_GATE_SLOTS_DIR` overrides). A slot held by a dead process is
reclaimed, so a killed run needs no cleanup. The per-worktree `.harness/lock` is
unchanged.

Waiters are served first come, first served. Each takes the next numbered
ticket under the slot directory's `queue/` folder, created exclusively so two
arrivals never share a number, and only the lowest-numbered live tickets may
claim a free slot. A gate that arrives later cannot take a slot from one that
has been queuing, even when both arrive within the same millisecond. Without the queue, every waiter polled each second and a newcomer
could win every time a slot came free: one verify waited 99 minutes for the
agent-tests slot while other worktrees' later runs took it. A ticket whose
process died is pruned, as a stale slot is.

### The agent-infrastructure suite's own budget

`npm run test:agent` runs the agent-infrastructure contract suite, and Node's
test runner starts one process per test file with a default concurrency of the
machine's core count minus one. The suite's files are not equally heavy — a
few compile Rust or build a Tauri app — so on a 24-core workstation 23 of its
30 files ran at once, while a 2-core CI runner ran them one at a time. The
suite's demand scaled with the machine, and under overlapping checks the
fixtures that carry a wall-clock budget expired on contention rather than on a
defect (issue #2254).

Two bounds own that now:

- `scripts/agent-tests.mjs` caps the file concurrency at four, and never raises
  it above the runner's own default, so a small runner keeps running as few
  files as it did and a workstation asks for about what CI asks for.
- The suite takes a machine-wide slot of its own, so `scripts/check.ps1 all-ts`
  and `npm run verify` do not both run a copy beside the frontend suite and a
  Rust compile. The copy that waits prints `QUEUED agent-tests: ...`. The
  budget lives in `scripts/harness-lanes.mjs` beside the heavy-gate slots, but
  it is deliberately separate from them: the product lanes need both of those
  to overlap, and a suite holding one for minutes would serialise them.
  `BUILDMESH_AGENT_TEST_LIMIT` changes the limit and
  `BUILDMESH_AGENT_TEST_SLOTS_DIR` moves the slot directory.

`tests/agent-infra/harness.test.mjs` holds most of the suite's work in one
file, and Node runs a file's tests one after another, so that file alone set
the suite's wall time. The suite lists `harness-part-1.test.mjs` to
`harness-part-6.test.mjs` instead: each sets `globalThis.harnessTestPart` and
imports the file, which then registers every sixth test, so the six parts run as
concurrent processes under the cap above and together run each test once. Run
directly, `harness.test.mjs` registers every test. The scheduling test fails
when a part is missing, unlisted or declares a different count.

The slot is taken by the harness before it starts the `agent-tests` gate, so
the gate's own deadline starts once it holds the slot, exactly as a heavy
gate's does. Everything the suite starts inherits
`BUILDMESH_AGENT_TEST_SLOT=held`, so a nested run — the suite's own
`agent-tests` gate, or a fixture that verifies a plan — never waits for a slot
its own tree holds. That flag is trusted as set: exporting it in a shell
profile would disable the mutual exclusion for every copy of the suite.

A fixture gate's own budget is a hang detector, not a load detector. The gates
in `tests/agent-infra/harness.test.mjs` that compile a crate or run a real
Vitest suite get half the `agent-tests` gate's budget
(`AGENT_TEST_GATE_MINUTES` in `scripts/harness-plan.mjs`), and the harness CLI
the fixture drives gets that budget plus a minute. Half, and not the whole,
because the two nest: a fixture gate that outlives the gate that runs it is
killed by the enclosing run, and the fixture gate's own attribution — its name,
its log, the failing test — is destroyed with it. The half that is left has to
cover the suite's own runtime, so a hung fixture keeps its attribution for as
long as the suite's runtime stays under the other half. Thirty seconds for the
CLI was a load detector: under issue #2254 it killed a child that was still
working and reported a null exit status instead of the failure that caused it.

Without an active task, `npm run verify -- --base <commit>` runs the same checks
and records a standalone receipt. It cannot finish a task. `--full` expands
verification to both frontend and Rust even for documentation changes, and runs
every test in both.
A run resolves `--base` to a full commit once, before it publishes the identity
its gates read. `runIdentity` hashes the base string, so a short sha and its
full hash are two identities for one commit, and both sides of the
`binding-drift` comparison use the resolved one (issue #2350).

That identity also covers the environment the gates ran in — `NODE_OPTIONS`,
`RUSTFLAGS`, `BUILDMESH_RUST_DEBUG_SYMBOLS`, `CARGO_PROFILE_DEV_DEBUG`,
`CARGO_PROFILE_TEST_DEBUG`, `CARGO_TARGET_DIR`, `CC`, `CXX` and
`TS_RS_EXPORT_DIR` — so a receipt describes one run rather than one tree. Keeping `CARGO_TARGET_DIR` in
it is a deliberate call, not an oversight: the variable redirects build output,
so the harness treats a change to it as a change of run and asks for
verification again (issue #2377). Verifying under one target directory and
finishing under another therefore reports a stale receipt, which is the
intended verdict and used to be indistinguishable from a missing check. The
receipt now records the run identity it was written under, so that verdict
names what differs (`CARGO_TARGET_DIR: recorded D:\shared\target, now unset`),
`harness status` lists the same differences under `verification.differs`, and
the repair is either to re-run `npm run verify` here or to run the harness in
the environment that verified. A stale receipt caused by a source change, and a
receipt written before this field existed, keep the plain `Run npm run verify`
advice.

The fingerprint and the identity answer different questions, and the
separation is load-bearing. The fingerprint identifies the tree: the base, the
node, the platform, the environment above and the tool versions on disk. The
identity adds the toolchain the run read, and the verdict compares the two
separately — a tree that did not move is current, and a receipt from another
run is named as such rather than folded into the tree.

The probed toolchain version is deliberately not in the fingerprint.
`cargo --version` runs under a five-second bound, and under load that bound
expires: measured on a 24-core host at 24 CPU plus 24 spawn workers, 5 of 960
probes failed and the slowest took 39 seconds. A probe that missed its
deadline recorded a different toolchain, so the fingerprint moved, so a receipt
written by one process could be stale in the next one even though the tree had
not moved (issue #2581). A probe that did not answer now records the absence
of information, and an absence is not reported as a difference between two
runs, so a slow machine does not fail a verdict by itself. The probe's bound is
configurable through `BUILDMESH_TOOLCHAIN_PROBE_TIMEOUT_MS`, and a preflight
that finds the toolchain too slow to answer lets the gate run and lets the
gate's own deadline measure it, rather than reporting a toolchain that is
installed as missing.

Every verification receipt also carries advisory `remoteDivergence` for the
checked-out branch. The harness fetches the configured upstream — or, when no
upstream is configured, the same-named branch on `origin` or the sole remote —
with a ten-second bound and records `status` (`in-sync`, `ahead`, `behind`, `diverged`,
`no-upstream`, `unavailable`, or `detached`), the remote and branch names, the
remote SHA, and the ahead/behind counts from `HEAD...FETCH_HEAD`. It is evidence
about publication risk, not a gate: offline hosts, missing remotes and detached
heads are reported in place and never fail verification. `pr-preflight` refreshes
the comparison for the publish decision and copies the receipt's observation
beside the local verification verdict.

Committed, staged, unstaged, deleted and untracked paths determine scope.
Unknown paths select both product layers; generated wire types always select
both. Executable hooks and harness tests still run infrastructure gates.
Ordinary `scripts/` and `.github/` edits select frontend coverage without the
Rust graph. The exact Rust tooling exceptions and their per-file rationale live
in `scripts/ci/changed-scope.mjs`: gate selection/execution, Rust shard coverage
and failure handling, and ConPTY build inputs retain both graphs, including in
the local harness. Changes to `.github/workflows/verify.yml` also run both
graphs so a matrix-only change exercises the Rust ownership check. The Android
Circuit wire generator writes Kotlin under `android/` and does not select Rust.
Add a script to the exceptions when it controls Rust verification or supplies
an input to the Rust build.
Adding only harness package scripts, or the exact `.harness` ESLint ignore,
keeps infrastructure scope; dependency/build/rule changes retain product gates.

The contract-test gates are scoped by their own inputs rather than run on every
change. Each declares the paths it provably does not read, so `agent-tests`,
`readme-tests`, `lint-tests` and `lint-fixtures` join the plan only when a changed
path is one they read, and a Rust- or frontend-only edit skips all four (issue
#2221). `docs-tests` reads all of `docs/**` plus every `src-tauri/src/**/*.rs`, so
it stays unconditional. It also runs
`tests/agent-infra/product-test-contracts.test.mjs`, the two infrastructure
tests that read `tests/unit`, `tests/integration`, `tests/e2e` and
`tests/setup`. They are kept out of `test:agent` so that `agent-tests` does not
read those folders: nearly every product change edits a test there, and each
one used to schedule the whole infrastructure suite to re-check two snapshots.
A new infrastructure test that reads a product test goes in that file. A gate with no declared inputs reads the whole tree and is
never skipped; `--full` and an empty diff run the whole plan.
`tests/agent-infra/harness.test.mjs` pins each mapping, so a gate that starts
reading a path it does not declare fails the suite instead of silently reusing a
stale PASS.

One rule cuts across all of them: a contract-test gate always reads its own
implementation script and its own test file, because those two files *are* the
gate. Auditing only the repo files a suite opens at runtime misses them, and then
a change to either skips the suite that would have caught it — the gate reports
PASS having never run.

| Scope | Required gates |
|---|---|
| Every change | Whitespace, staged/working consistency, shared agent rules, docs impact against base, README drift, process-spawn discipline, docs contract tests, ESLint |
| Contract-test inputs only | agent-infra contract tests, README drift tests, lint violation tests and fixtures — when a changed path is one those gates read |
| Frontend | TypeScript + desktop/mobile builds, bundle budget, related Vitest unit/integration tests, Playwright verify-smoke — each [scoped to the diff](#what-a-product-gate-runs) |
| Android | APK and instrumentation compilation, executed JVM tests, strict Android lint through `scripts/check-android.mjs`; device instrumentation runs separately |
| Rust | Fresh mobile build (or frontend build), Rust formatting, strict all-targets Clippy (`-D warnings`), locked Rust tests (the CI shards as concurrent multi-threaded processes, `scripts/rust-test-shards.mjs`), generated-binding drift |

Cargo runs inside `src-tauri` so its binding-export configuration applies.
The Rust test gate compiles once, then runs the CI shards and any integration
binaries up to four processes at a time, with a doctest job when the crate has a
runnable doctest; each process runs its
own tests multi-threaded, which is safe because every DB-backed test installs
a private database for its own thread (issue #2048). The concurrency suites
assert a mechanism instead of a wall-clock budget (#2049). Verification
reruns failing tests alone as described below.

The shard runner copies each test executable out of the Cargo target before
running it. `src-tauri/build.rs` stamps the Buildmesh library binary with a
hash of the manifest directory, and the runner refuses a binary that does not
carry this worktree's stamp. A shared target, including a junctioned
`src-tauri/target`, can report another worktree's executable as fresh: Cargo's
metadata hash for a path package omits that path (issue #2339). The runner
then removes this repository's packages from the target (`cargo clean -p`,
including path dependencies such as `buildmesh_macros`) and compiles them
again. Registry dependency artifacts stay. `scripts/check.ps1` uses this
runner. A direct `cargo test` against the shared target can still execute the
other worktree's binary. Doctests stay on `cargo test --doc`, which holds the
target lock for that whole invocation.

A test process counts as finished when it exits, and its stdout and stderr are
collected for a bounded drain after that — the same cap `scripts/ci/run-guarded.mjs`
drains with, shared as `drainBounded`. A descendant that inherited those pipes
(a lingering `conhost.exe`, a stray cargo child) keeps them open past the child's
exit, and waiting for them left a process that was already gone reading as still
running (issue #2374). Reporting on `exit` settles a process the runner is no
longer waiting for; `tests/agent-infra/rust-test-shards.test.mjs` pins it.
Rust tests compile the desktop target as well as executing tests; this is a
compile smoke, not a packaged Tauri or real-window smoke. Playwright smoke uses
mock IPC. Visible UI or backend acceptance still requires the relevant real
dev-profile evidence from [verify-ui](../../.claude/skills/verify-ui/SKILL.md).

Vitest partitions the same unit/integration file patterns into the parallel
`jsdom` project and the `browser-tools` project. The four process-owning suites
listed in `vitest.config.ts` run after jsdom drains, one file at a time; this
also applies to the integration-only CI leg. Browser diagnostic string variants
are collector unit tests, with one real-browser warning case retaining the CLI
integration. Exact millisecond search benchmarks do not belong in the shared
correctness gate; Omnibar matching, ranking and limits remain covered there.

Two unit tests stay in the parallel project but declare spawn budgets above
the 30s default (#3092): the guard-commit-staging PowerShell-entrypoint test
(`git init` plus two hook spawns) and the tauri-mock-loader test (two Node
loader runs). Alone they take about 2s together; in a full-suite run at 88%
CPU both exceeded 30s, the same saturation `app-version.test.ts` records for
a ~75ms spawn reaching ~50s. Each spawn carries a 60s hang-detector timeout
and each test's budget is its sequential children plus 30s of slack, so the
owner outlives the work it supervises —
`tests/unit/vitest-browser-projects.test.ts` pins that arithmetic and the
removal of their `scripts/known-flakes.json` entries.

React Testing Library polls an async query for 1s before it reports a miss.
The suite gives that wait the same budget philosophy as its 30s per-test
budget: `tests/setup/vitest.setup.ts` sets a 10s async-query budget for the
suite's files, because on Windows the machine decides how long a render
takes. The last #2539 failure was that budget rather than a product defect —
the Agent Harness defaults reset button renders only after `list_providers`
lands, `get_app_preferences` delivers the stored default and the section's
re-key effect has flushed, and that wait measured 305-889ms inside a real
`npm run verify`, whose `frontend-tests` gate shares the machine with a
concurrent Rust compile. That is within 11% of RTL's 1s default, so one
more contention burst failed a test that passes in isolation. The ceiling
applies to the wait, not to the expectation: a query that is already
satisfied resolves on its first check, so a larger ceiling only widens the
window in which a slow render can still land.

A test's own budget has the same owner rule as the query budget: it must
outlive the waits it supervises, in sum, not one at a time. The
spawn-configuration effort test (#3180, recurrence of #2932) stacked four
timed waits — two `findBy*` queries and two `waitFor` polls, each with the
10s ceiling above — against the 30s per-test budget, leaving no slack: each
wait could succeed inside its own ceiling and the test still expire as a
bare `Test timed out in 30000ms`. Alone the test takes 76ms inside the full
suite (344ms run filtered), and a step probe under 240 busy CPU processes on
this 24-core host put each step between 6ms and 40ms, so the waits were polling for
conditions the preceding events had already settled: the deferred-discovery
promise resolves inside the catalog mock, `act` flushes the
catalog-driven effort clear, and the save mock is called synchronously by
the submit handler. The test keeps one wait and asserts the settled conditions
directly. That wait must be for the **New configuration…** item to be *enabled*:
the item is on screen, disabled, before the configuration list loads, and a
click on it then does nothing, so the untimed `await discovery.started` hung
until the test budget ran out (23 of 740 attempts on a loaded 4-core
host). `clickNewConfiguration` owns the wait for every test in the
file, and
`tests/unit/vitest-browser-projects.test.ts` pins that single timed wait
and the removal of its `known-flakes.json` entry. The deferred-discovery
sibling tests take the same event synchronization instead of polling.

The three flakes recorded in #3182 are the same owner rule in three shapes.
The Mesh Channel verify-smoke spec typed its reply with `pressSequentially`:
one character at a time into a composer whose every keystroke
re-renders it, so under load a character could land after the rest
(`Use the existing parser.` arrived as `se the existing parser.U`). The
spec now writes the reply with one `fill` and asserts the value before
Enter, like every later send in the same spec; Playwright gates have no
isolation path, so a `known-flakes.json` entry could never have covered
it. The ui-shot critical-UX wait for `editor-save` inherited Playwright's
30s default although the circuit editor is a `React.lazy` chunk whose
first transform is the work being waited for: `LAZY_SURFACE_TIMEOUT_MS`
is now 60s in `scripts/ui-shot-budgets.mjs` (priced from the
20s Settings observation in #2876 and this >30s editor observation; the
diagnostic for this change measured 368ms quiet and 1.9s under 168 busy
CPU processes, so the overrun is host contention a CPU-only load does
not reproduce), the editor wait names it, and the Settings test's own
budget is now the navigation budget plus both lazy waits plus slack.
The Rust `git_fetch_deadline` test gave git 4s to spawn, initialise and
reach its HTTP transport before the deadline it asserts — 2 failed of 6
runs under 72 busy CPU processes, each with the observer's 6s accept
deadline expiring first — so it now runs on the production
`SPAWN_FETCH_TIMEOUT` and the observer's accept and read deadlines are
that fetch deadline plus 30s of slack. `vitest-browser-projects.test.ts`
pins all three budgets and the absence of #3182 from
`scripts/known-flakes.json`. Running that verify across midnight also
exposed a fourth, pre-existing shape in the landing fixtures added by
#3211: their “merged today” pull requests were dated by elapsed time
alone, so in the early hours the glance's merged-today count was zero
and the waits for it timed out; the fixtures now clamp those merges to
just after the start of the current day (the digest counts a message
only strictly after its since bound).

The `browser-smoke` gate serves the app from a dev server of its own. Every
checkout's Vite server binds port 1420 and the Playwright configuration
attaches to whatever answers there, which suits one developer with
`npm run dev` already running. With several worktrees it meant the second
run's specs loaded the first run's sources, and lost their server when the
first run ended; a developer's own dev server on the main checkout was tested
in place of the worktree under verification. The gate now picks a free port,
passes it as `BUILDMESH_E2E_PORT`, and the configuration starts
`scripts/vite-warm-dev.mjs` on exactly that port with reuse disabled. A direct
`npm run test:e2e` without the variable keeps the shared-port behaviour.

Vite's ordinary optimizer cache lives in this worktree's `.tmp/vite`, outside
the potentially shared `node_modules`. Each `ui-shot --serve` child instead gets
a private directory under `.tmp/ui-shot-vite`, passed through
`BUILDMESH_VITE_CACHE_DIR`. Stopping an exited owned child removes its cache;
reusing an existing server does not take ownership of its cache or process.

That separation is not tidiness. Vite removes `<cacheDir>/deps` when it starts
with a config hash that differs from the cached one — it logs `Re-optimizing
dependencies because vite config has changed` — and that hash covers the
absolute root, so servers in different worktrees compute different hashes.
With Vite's default `node_modules/.vite` — one directory when the worktrees
share a node_modules junction — that is what happened: the second server
removed the dependency graph the first one was serving, and the browser
answered `504 (Outdated Optimize Dep)` instead of the app (#2515). A
worktree-local cache is not shared with a sibling worktree, and a private one
is not shared with another server; `tests/integration/ui-shot-server.test.ts`
reads the directory each server serves its dependencies from and asserts both.

The `ui-shot` mock renders charge their time to named phases in
`scripts/ui-shot-budgets.mjs`: dev-server startup, browser launch, page setup,
reading the mock fixtures, navigation, mount, the step script, importing the
steps module, the selector wait, the screenshot, the browser close, and the
dev-server stop. Reading the fixtures file and importing a steps module are
separate phases too, since both are awaited before the phase they feed.

A supervising wrapper needs only **one** deadline, and it is derived rather than
hand-summed: `UI_SHOT_WATCHDOG_DEADLINE_MS` is `UI_SHOT_WATCHDOG_MULTIPLE` times
the slowest per-phase budget, both computed in that module from the budgets
themselves. It replaced a 12-term sum of every phase (#2168). The sum was a
second copy of the phase list, and the copy — not the code — was the invariant:
nothing detected a phase present in neither copy, and keeping them in step cost
eight review rounds on the pattern that introduced it. Raising any phase now
widens the deadline with it, and no list is maintained twice.

A child-side watchdog in `scripts/phase-watchdog.mjs` supplies the diagnostic a
fixed deadline cannot. The child appends each phase name to a file as it enters
one, and the wrapper reads that file when it kills the child, so the report is
`ui-shot did not finish within 960000ms (killed while in phase: step script)`
rather than a bare timeout. The file is used rather than a stderr marker because
a killed child's pipes are lost with it; an appended file is already on disk.
`tests/integration/ui-shot.test.ts` asserts on the phases a real run emits
rather than auditing the script's source text, which could not see a phase in
neither copy and matched the first occurrence of a call string.

Phases Playwright cannot bound itself are bounded in `scripts/ui-shot-deadline.mjs`:
the step script, importing the steps module, reading the mock fixtures, page setup
(`browser.newPage` and `page.addInitScript`) — none of which accept a timeout
argument. A hanging step script is reported as the step script phase with the
offending steps file named.

Both `browser.close()` call sites are different: they are bounded by
`scripts/ui-shot-close.mjs`, which bounds how long the run *waits* without
letting a slow browser decide the run's verdict. The close resolves only once
Chromium has exited and Playwright has removed the profile directory it created,
which is work this repo does not own: measured on Windows it costs 2-3s on a
quiet host and 24-50s while a full suite saturates the machine, because
Playwright force-kills the browser it launched 30s into the close
(`DEFAULT_PLAYWRIGHT_TIMEOUT`) and the profile removal follows that. Racing that
at 15s and failing the run reported host contention as a product failure, for a
screenshot already written — the four `ui-shot` tests that carried this in
`scripts/known-flakes.json` each failed with that same close-timeout error
(#2245). An overrun is now reported on stderr and handed off;
`BROWSER_CLOSE_GRACE_MS` keeps the process alive to Playwright's own 30s kill
point so its profile cleanup runs in-process instead of losing to the exit
handler, whose synchronous removal runs against a browser that has not finished
dying and fails with EPERM (each occurrence observed under load left a
`playwright_chromiumdev_profile-*` directory behind; the four load runs after
this change left none). A close that *errors* is still the run's failure: slow
teardown is host contention, a broken one is not.

The step budgets and the teardown deadlines apply to `--mock` only. `--url` and
CDP-attach drive a real app with no supervising wrapper and no priced budget, so
their step phases and teardown stay unbounded rather than being cut off by a
number nothing accounts for: they pass a null close budget and keep the
unbounded close they used before the close budget existed. Their navigation is
bounded, but by Playwright's own default rather than by a priced budget.

`startDevServer` decides whether the URL is already served with a TCP connect, not
an HTTP request, and waits for readiness afterwards. A live dev server whose first
response is slow would otherwise look dead to a probe and be duplicated on a port
already taken. The trade-off: something that holds the port but never answers HTTP
now fails after the startup budget instead of being treated as absent and spawned
over.

There is no established frontend formatter, so this harness uses ESLint and
Git whitespace checks rather than imposing a new formatting policy. The
harness's ESLint runs (the `lint` gate and the changed-file lint of `check`
and the edit hook) keep a content-keyed cache in `.harness/eslint-cache/`, so
a file whose bytes and lint configuration are unchanged is not parsed again;
`npm run lint` typed in a shell and CI run without it. Clippy
runs strict over all targets — `cargo clippy --locked --all-targets --
-D warnings` — because the crate is warning-free (#1491); any diagnostic,
in any file, fails the gate by exit code. The same invocation runs in CI's
`rust-build` job, on the merge path through the `Rust tests + TS bindings`
aggregate. Rust formatting is equally strict, because the crate is
rustfmt-clean (#2022):
`cargo fmt --all --check` runs over the whole crate and **any** diff fails,
not only one in a touched file. From the repository root, run
`node scripts/rustfmt-touched.mjs <file.rs>...` with the files named in the failure,
then commit formatting alone as `style(rust): format <files>`. The helper restores
other tracked and non-ignored Rust files, including child modules that rustfmt
rewrites. Its named-file scope also matches the formatter hook; bare `rustfmt`
and writing `cargo fmt` commands are blocked because they can rewrite children
or the whole crate. The `guard-rustfmt.mjs` hook is an early warning: it denies a
`rustfmt` or `cargo fmt` command that is not `--check`, but cannot see a
command built at run time. A rustfmt failure that reports no diff (for example
a parse error) stays red. Any other existing failure stays red too: reproduce
at the recorded base before attributing it to baseline debt.

Checks run under deadlines using the existing process-tree guard. Output goes
to `.harness/logs/`; agents receive gate names, results, counts and log paths.
`verify`, `check`, `evaluate` and the PostToolUse fast checks lower their own
scheduling priority (below normal on Windows, nice 10 elsewhere) and every gate
process inherits it, so the gates still use every idle core but an editor, a
terminal or the app itself is scheduled first.
`BUILDMESH_HARNESS_PRIORITY=normal` keeps the default priority.
Child environments use `NODE_ENV=production` for frontend/mobile build gates
and `NODE_ENV=test` for test gates, clear `BUILDMESH_PREFILL` and `FORCE_COLOR`,
and use `NO_COLOR`. The outer npm/Node process may still warn if
its parent shell exports both color variables; clear `FORCE_COLOR` there too.
Building under the test environment includes development React code and makes
the production bundle budget check the wrong artifact.

A gate chooses its own environment by declaring `nodeEnv: 'production'` in the
plan (`scripts/harness-plan.mjs`); a gate without that property runs with the
harness-wide `test` value. The declaration travels with the gate rather than
living in a list of gate ids in the executor, so a new build gate is visibly
undeclared instead of quietly defaulting to the test environment. `scripts/check.ps1`
makes the same choice for its own `npm run build` and `npm run build:mobile`
calls, scoped to those invocations so its vitest calls still get the test
environment React's `act` requires.

On Windows that wrapper has to name npm's `.cmd` shim rather than bare `npm`,
because the two npm shims do not accept arguments the same way. `npm.cmd` takes
a real argument vector; `npm.ps1` rebuilds its own argument list by re-parsing
the *text* of the command that called it, so a forwarded `@args` splat is lost
and `npm run build` quietly becomes a script listing that exits 0. The wrapper
falls back to a bare `npm` only where no `.cmd` exists (pwsh on POSIX). A build
gate that prints a script list and reports success has built nothing: treat a
missing `dist` or a stale-bundle budget failure as this symptom first, not as a
build failure.

| Outcome | Meaning and next action | Exit |
|---|---|---|
| PASS | Every required gate passed, including executed tests | 0 |
| FAIL | Compiler, assertion, lint, drift or source-change failure; inspect the log and repair | 1 |
| FLAKY | Failed in the suite, passed alone; unlisted tests block completion | 1 |
| BLOCKED | A known prerequisite or command is unavailable; repair the environment or hand off with the reason | 2 |
| TIMEOUT | Deadline exceeded; inspect for code hangs and resource contention before retrying | 124 |

Unexpected nonzero commands are FAIL, not automatically attributed to the
environment. The first nonpassing gate stops the attempt (gates already running
in the other lane finish); unrun gates remain absent and cannot count as green. Receipt JSON preserves the command, base,
HEAD, worktree, paths, outcome, count, duration and log reference. Its content
fingerprint includes tracked/untracked inputs, tests, harness configuration,
lockfiles, HEAD, index content, tool versions and the run environment, which the
receipt records alongside the tree it hashed. Staged paths must match the
working content being tested. Source changes during verification invalidate
the result. Passing gates are reused across runs until the inputs they read change,
keyed on each gate's definition, input set and environment identity; see
[Gate result reuse](#gate-result-reuse). Gates with no
explicit ignores read the whole tree. Completion continues to require that every planned
gate has a PASS record in the receipt for the current tree.

### Gate result reuse

A PASS is a statement about the files a gate read, so it is keyed on them and
on nothing else that identifies who earned it. Two stores hold it:

- `.harness/gate-cache.json` in the worktree, written as each gate passes, so
  a failed or interrupted attempt keeps the gates it passed. It is not tied to
  the task: a second task, a standalone `--base` run and a task's own verify
  share it. It used to be discarded whenever the task id differed, so a
  reviewer's `verify --base` in the implementer's worktree ran every gate
  again and replaced the cache the implementer's next run would have used.
- A machine-wide store under the same state directory as the gate slots
  (`%LOCALAPPDATA%\buildmesh\gate-results`; `$XDG_STATE_HOME` or
  `~/.local/state` off Windows; `BUILDMESH_GATE_CACHE_DIR` overrides and
  `BUILDMESH_GATE_CACHE=off` disables it). Any worktree on the machine reads
  it, so a reviewer's checkout of the same commit, or a second worktree whose
  change does not touch a gate's inputs, reuses the PASS and prints
  `PASS <gate> (cached, inputs <hash>, verified in <worktree>)`.

The machine-wide store is written once per run, after the final check that
the sources did not change during verification, and only for gates that ran
and passed in that run. Entries are pruned two weeks after they were written. Three kinds
of gate do not use it:

- A gate that leaves output in the tree for later gates declares `writes`
  (`frontend-build`, `mobile-build`). It is reused only from the worktree's
  own cache, whose one row per gate is the last PASS there: a PASS from
  another checkout built nothing on this disk.
- `rust-tests` is reused only together with its binding export. The export is
  stored beside the entry with a digest of its files. A reuse from the
  machine-wide store replaces `.harness/bindings/` with that copy and checks
  the digest, so `binding-drift` compares the files the passing run exported
  and a partial export left by a killed run is not paired with the PASS.
- The Rust gates add the probed Cargo version to their machine-wide key, and
  skip the store when the probe fails: a PASS earned before a toolchain update
  is not offered to a run after it.
- `known-flakes` and FLAKY rows are never stored, as before.

The key covers the base commit, the Node and tool versions, the run
environment (including `CARGO_TARGET_DIR`) and the content of every file the
gate reads. It does not cover `node_modules` beyond those tool versions or the
state of the Cargo target, which is the same limit the per-worktree cache has
always had: install from the lockfile the tree names. The agent-infrastructure
suite runs with the machine-wide store disabled, so its fixtures neither read
nor publish real results.

### Named test failures and isolation

Frontend tests use Vitest JSON; Rust shards record cargo/libtest failure ids and
their library, binary, integration or doctest target. Verify and `harness wait`
print up to ten names; the receipt retains every failure and the original log.
Once both lanes have drained, verify reruns each failed test once, sequentially:
one Vitest file with an escaped, anchored test-name pattern and one worker (the
Node API constrains discovery because CLI file filters match substrings), or the exact
Cargo library, binary or integration test in its original target with
`--test-threads=1`. Doctest failures remain named and FAIL with an explicit
"Doctest isolation unavailable" reason: rustdoc does not reliably select one
exact doctest on Windows. Each attempted rerun stores its command, log, executed
count, exit code and duration. Reruns have a five-minute individual limit and
a shared ten-minute deadline starting at the first diagnosis. Each rerun is
limited to the remaining budget; after exhaustion, remaining tests are TIMEOUT
and explicitly reported as not isolated. Neither the full
suite nor other gates run again to diagnose a failure.

A repeat failure stays FAIL. An isolated pass is FLAKY. Missing executables and
deadlines stay BLOCKED and TIMEOUT; zero executed tests, unreadable reports,
ambiguous duplicate names, file setup failures and unhandled runtime errors
cannot produce an accepted flake. Collection/setup failures still name the
failed file.

Runtime errors are attributed from Vitest's own reporting structures — the
`Errors  N error(s)` summary row, an `Unhandled Error(s)`/`Unhandled
Rejection`/`Uncaught Exception` banner, and its `Vitest caught N unhandled
error` sentence — rather than from the bare phrase appearing anywhere in the
output. The default reporter prints a test's title verbatim in the slow-test
listing and in the `stderr | file > suite > title` prefix, so a *passing* test
named after a runtime error would otherwise fail an otherwise healthy gate with
"Additional suite/runtime failures remain" (#2204). A test title is repository
data and is not reliably told apart from a diagnostic by wording; naming a test
after the failure it prevents is safe.

Git is checked before product test gates. On Windows, Rust compilation checks
network access to the pinned ConPTY package when its archive is absent from the
worktree cache;
an unavailable download is BLOCKED before Cargo builds. Cached archives do not
require network access. The Windows Rust runner checks
the staged ConPTY runtime after compilation, before starting test processes.
The [ConPTY unit test](../../tests/unit/conpty-runtime.test.ts) builds its own
fixture. The separate [app-version test](../../tests/unit/app-version.test.ts)
compares app manifests with local Git tags. Neither requires a blanket network
or installed-runtime exemption.

[`scripts/known-flakes.json`](../../scripts/known-flakes.json) maps exact ids to
open issue numbers. Vitest ids are `relative/file > full test name`; Rust library
ids are fully qualified names, and other targets use `kind:target > test name`.
The known-flakes gate and agent-infra tests validate that linked issues are open
GitHub issues. Every verify, including docs-only plans, performs this fresh
check before product gates; the result is never cached. Set `GH_TOKEN` or
`GITHUB_TOKEN` to authenticate and avoid the lower unauthenticated API limit.
Offline access or API rate limiting makes the check BLOCKED and stops the
entire verification plan. A closed issue fails validation and names the issue
in the gate reason. Only listed tests that actually pass alone allow subsequent
gates and `finish` to proceed. The gate row remains FLAKY with the issue link, while
the overall receipt is PASS if every gate is acceptable. These rows are never
cached. Persistent failures remain blocking even when listed. For an unlisted
flake, file an issue with both logs and add its exact id rather than retrying the
whole suite or changing an unrelated test.

`finish` launches no tests. It requires all planned gates, current source,
one current evidence entry per criterion, a current independent review entry,
and no unresolved blockers. Evidence prose is an agent/reviewer assertion;
the harness cannot prove a natural-language criterion or a reviewer's honesty.
Green checks do not replace semantic review.

## Hooks and guardrails

Claude SessionStart injects bounded Git/task context. PostToolUse performs
asynchronous changed-file lint and source type checks plus the portable agent
rules; unchanged fast evidence is reused. Existing edit/commit guards remain.
PreToolUse protects direct edits of `.harness` state; use the CLI instead.
Stop checks the current receipt and evidence rather than rerunning expensive
suites at every turn. While a live verify holds `.harness/lock`, Stop names
that run and `harness wait` instead of the earlier receipt's verdict. A task
whose phase is already `complete` is not
re-checked, so a later run that invalidated its recorded evidence does not
re-block finished work; start a new task for new work instead. A first
nonpassing stop presents the diagnostic. A recursive BLOCKED/TIMEOUT stop
permits an incomplete handoff, and a session is not told the same
BLOCKED/TIMEOUT state for the same tree twice. Once recorded
blockers exist, the very first stop of every later turn is released, so
the diagnostic is not repeated once per turn. A FAIL is never
released by a written report, however many times it is repeated. For a failed
implementation that cannot be repaired, run
`npm run harness -- update --phase blocked --blocker "<why>"`; the FAIL stop message repeats this
command. Never edit `.harness/active-task.json` by hand. None of these paths
marks the task complete. A stale receipt names the run identity that differs
when there is one, so a block caused by a different `CARGO_TARGET_DIR` reads as
an environment mismatch rather than as a check the agent forgot.

These hooks apply to Claude; other agents use the portable CLI and existing CI
gates. Tasks must be started explicitly for this completion guard to apply;
read-only sessions are unaffected. Hooks are not a security sandbox: shell
writes can bypass direct-edit protection, and agents can modify local files.
Do not disable hooks or edit a receipt to obtain green. CI independently tests
the harness through `test:agent`; it does not trust local receipts.

Task operations serialize with `.harness/lock`; advisory fast checks use
`.harness/fast-lock` and publish only if the tested tree stayed current. An
operation reclaims a lock whose recorded PID is no longer alive, so a killed
run (a `verify` past the tool cap, for example) does not need manual cleanup;
the reclaim is recorded as a `lock-reclaimed` event. A lock that cannot be
read, or whose owner is still running, is left in place: inspect the PID
recorded there before removing it by hand. Otherwise resume
the existing task and rerun verification. State survives context resets and
process restarts, but deleting the worktree deletes its local continuity data.

## Checkpoints, evaluations and feedback

```powershell
npm run harness -- checkpoint
npm run harness -- record-rollback --ref <recorded-ref>
npm run eval:harness
npm run eval:behaviour
npm run harness -- evaluate --case terminal-mesh-switch
npm run harness -- metrics
```

`checkpoint` requires a clean worktree, creates a task-specific Git ref pointing
to committed HEAD, and records it in the task. It does not snapshot uncommitted
edits or `.harness` state. `record-rollback` verifies that clean HEAD matches a
recorded checkpoint after an operator has restored it; it never resets a
branch or discards files. Checkpoint refs remain recovery anchors until
explicitly removed by the operator. These new developer refs are separate
from product Circuit evidence checkpoints; the old product Git-checkpoint
table was removed.

[harness-corpus.json](../../scripts/harness-corpus.json) names seven important
product scenarios, the existing test selectors, evidence boundaries and
remaining live-runtime checks. The harness evaluation suite exercises actual
Git repositories/worktrees, task/receipt isolation, checkpoint recovery,
outcomes, zero-test rejection, hooks and stale evidence. The product corpus
executes targeted existing tests, not a coverage quota. Cargo cases require
fresh mobile assets (`npm run build:mobile`) and Tauri dependencies. A passing
case proves its stated boundary; it does not erase its remaining runtime gap.

Append-only `.harness/events.jsonl` records task/model identity when supplied,
verification attempts, individual gate outcomes/durations, progress phases,
checkpoints, recovery and evaluation results. Explicit phase transitions also
accumulate elapsed time in understand/plan/implement/verify/review phases;
completion records those phase durations. `metrics` aggregates outcomes,
verification time, failed gates, phase durations and recovery use. Phase and
task elapsed time include idle time; they do not measure active CPU work or
tokens. Native token counters and causal first-pass improvement metrics
are future work. Promote repeated failures into captured fixtures or an
executable regression, using the [audit](../archive/2026-10/harness-audit-2026-10-02.md) as the
initial evidence. Avoid adding every incident to always-on instructions.
