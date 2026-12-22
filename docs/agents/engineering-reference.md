# Engineering reference

Read the section selected by [the engineering contract](engineering.md). Reviewers
apply the design and evidence sections to the complete change.

## Design for evidence

| Change | Design seam and minimum useful regression evidence |
|---|---|
| Async UI, refresh, polling | Give requests an owner and define which result may commit. Use controlled promises to resolve old/new requests in both orders; cover rejection, unmount, and event versus polling reconciliation when applicable. Assert visible state and pending controls. Enforce state machine invariants inside the primary transition setter (`setViewMode`), never via caller-dependent side-doors or indirect cross-store subscriptions (`subscribe`). Example: `tests/unit/usage-tab.test.tsx`. A `React.lazy` tab is async UI too: wait for the content under test (`findBy*`, never a synchronous `getBy*` after waiting for something that renders from props) or preload the chunk (`tests/unit/helpers/preloadProbeTabs.ts`); a single `act` flush followed by a synchronous query only passes while the dynamic import happens to be fast. |
| Database evolution | Pass an explicit `&Connection` to schema logic; avoid initializing the process singleton just to test migrations. Run the production schema initializer against a fresh in-memory DB and a legacy schema with rows; assert preserved data, new columns/indexes, and repeat initialization. Never perform slow filesystem operations, git commands, or subprocess work while holding the DB writer mutex (three-phase pattern: prepare under lock, perform I/O lock-free, batch-write under lock). Example: `src-tauri/src/db/migration_tests.rs`, `init_schema_upgrades_legacy_circuit_runs_before_creating_the_queue_index`. |
| HTTP / IPC / provider integration | Keep adapters thin; test the actual route/adapter as well as pure parsing. Cover malformed input, unavailable dependencies, and acknowledged success. Client mocks cannot prove Rust registration, delivery, or CLI compatibility. Fallbacks are strictly secondary: an offline/disk fallback must never gate, preempt, or discard an already successful live probe. Consolidate mock request capture state into a single struct rather than loose synchronization primitives. Test fresh and resume paths for changed launch recipes; record the CLI version for live contract checks. |
| Worker / lifecycle / resource ownership | Keep decisions independent of SQLite, PTY, clocks, and network; inject observations at the existing seam. Test cancellation, restart/replay, stale completion, and cleanup failure where relevant. Assert durable state and effects together. Defensive fencing must be best-effort: never drop lifecycle events (turn completion, idle, exit) solely because an optional correlation token is absent; only drop on explicit mismatch. Examples: circuit `stepper` and `services/circuit_worker` tests. |
| UI layout and gestures | Verify actual narrow layout (Probe: 240px), error/loading/empty states, and keyboard/touch behavior. Keyboard navigation models must match rendered geometry: when a grid collapses to a 1D column at narrow widths, horizontal arrows must be inert and vertical arrows must walk linearly. Tab strips must render in stable insertion order (MRU is eviction-only). Never apply CSS `filter` (`hover:brightness-*`) on containers hosting `position: fixed` overlays. Alert placement and accessibility-role changes are UI changes. Test rendered geometry in a browser; jsdom class assertions cannot establish fit or scrolling. Read `docs/development/probe-ui-checklist.md`. |

Use the smallest existing seam that hides the external dependency. Avoid exporting internals only to test them, reproducing production algorithms inside tests, empty tests, and mocks that merely echo the expectation. Avoid paper-tiger tests: do not use early-returns (`if (!condition) return;`) that silently skip assertions in CI environments, tautological assertions (`assert_eq!(f(x), f(x))`), arbitrary magic bounds (`assert!(n < 1024)`), or testing basic DB/framework guarantees instead of business logic. Use promises/events/fake clocks for ordering rather than arbitrary sleeps. A no-console-warning assertion alone does not prove unmount safety.

### Review cross-boundary behavior

- **Write authority.** For overlapping operations, identify who owns each field
  or resource and where that authority is checked before committing. Exercise
  both completion orders and a failure. For persisted settings, check the value
  after reload as well as the immediate UI.
- **Recovery.** Identify the states earlier versions could persist that can reach
  the changed branch. Exercise restart or replay through the production entry
  point. Verify that recovery clears the intended blocker and preserves unrelated
  checkpoints.
- **Contract consumers.** For a new outcome or capability, name the producer,
  each affected consumer and the fallback. Check what each observes on partial
  success and missing evidence. Record the CLI version and the real signal for a
  provider capability claim.

### Production-boundary regression

For a bug fix, new correctness guard, or new regression test for an existing
guard, run the focused test through the production entry point it protects.
Keep the test in an [isolated copy](development-harness.md#isolated-review-checks)
and restore only the faulty behavior. Run the same test there and record the
specific assertion that fails. Record the passing result on the final tree.
Both runs must compile, discover the test, and reach the assertion.

If an isolated reversion cannot compile, inject the same faulty condition at
an existing seam and record the expected assertion failure there. When the
necessary runtime is unavailable, record the criterion as blocked.

## Choose checks by scope

| Scope | Commands / evidence |
|---|---|
| Any change, any harness (fast) | `npm run harness -- check [--base <commit>]` maps the diff to agent rules, changed-file ESLint, `tsc`, `vitest run --changed <base>` for frontend files and `cargo test --lib <module>::` for changed Rust modules. It is the harness-independent sibling of Claude's PostToolUse fast check and the quickest real behavioural coverage of a diff. Advisory only: it writes no receipt, a zero-test run is not evidence, and `npm run verify` remains the completion gate (issue #2221). |
| Instructions, hooks, verification scripts | `npm run harness -- check`; `npm run test:agent`; `npm run test:docs`; `npm run check:agent` (content rules plus the line-ending invariant); run changed hooks through their stdin entrypoints and run affected script paths. |
| Documentation | `npm run test:docs`; `npm run check:docs`. The gate checks required information architecture, level-one headings, local links/anchors, harness coverage, and source-of-truth coverage. |
| Frontend | `scripts\check.ps1 all-ts` on Windows; elsewhere `npm run build`, `npm run lint`, and `npm test`. The ESLint gate (issue #1542) catches `rules-of-hooks` violations — the regression class behind closed #1242 — and `exhaustive-deps` / `eqeqeq` / `ban-ts-comment` warnings. `npm run lint:fixtures` is the inverse: it MUST trip on the two fixtures in `tests/lint-fixtures/`, proving the React Hooks rules are live. Focused tests are useful during iteration; report their scope. |
| Generated PR feed fixtures | `npm run check:wire-fixtures` type-checks the shared desktop and mobile feed builder against the generated Rust wire types. |
| Rust | `scripts\check.ps1 rust` on Windows. Elsewhere build mobile assets, unset `BUILDMESH_PREFILL`, then `node scripts/rust-test-shards.mjs` (every target, with the CI shards as concurrent processes; a single `cargo test --locked` in `src-tauri/` gives the same coverage and is itself multi-threaded, since each DB-backed test installs a private database for its own thread — issue #2048). Changed mobile source requires a fresh mobile build before Rust embeds it. The HTTP request fuzz target runs with the same toolchain (`cargo test --lib http::fuzz` in `src-tauri/`; see [Fuzzing the request-read path](../development/remote-access.md#fuzzing-the-request-read-path)). |
| Frontend + Rust | `scripts\check.ps1 all` (build + unit + integration + Rust + agent checks). This does not run Clippy, binding drift, or browser tests. |
| Rust wire types | Regenerate via `cargo test`; inspect `git status --short -- src/types/generated` including new files and commit generated outputs. CI independently checks drift. |
| Terminal rendering / browser events | `npx playwright test --project=verify-smoke` (Vite + mock IPC; no backend proof). |
| Visible UI | Check UI-only changes with `node scripts/ui-shot.mjs --mock --serve --mock-url http://127.0.0.1:3999 --out .tmp/ui-after.png --steps <steps.mjs>` first: real browser, fixture IPC, no native build. Inspect the screenshot, assert the changed behavior and record elapsed time in the PR. Read `.claude/skills/verify-ui/SKILL.md`. |
| Real backend / runtime | Use the native dev profile when backend behavior is part of the change or a required acceptance check needs it: `scripts\run-dev.ps1 -Detach -CdpPort 9223 -TestBridge`, then CDP functional assertions and inspected screenshots. `-TestBridge` writes `.tmp/test-bridge-token`; bridge calls send `Authorization: Bearer` from that file. Full `chromium` e2e has additional runtime requirements; read the specs/config before running it. Mock evidence cannot establish backend behavior. |

`npm run verify` runs the tests a diff can reach; `npm run verify -- --full` and CI run every one ([what a product gate runs](development-harness.md#what-a-product-gate-runs)). Vitest defaults to threads, rejects zero discovered tests, and fails on unhandled errors. Do not weaken assertions, ignore errors globally, or change test discovery to get a green result. `cargo check`, `--no-run`, and successful compilation are not executed tests. A filtered Rust invocation that ran zero tests provides no behavioral evidence.

For repeated browser checks, use `npm run dev:bg -- --port 3999` and
`npm run dev:stop` rather than a foreground Vite command. Start waits for HTTP
readiness and records its PID under `.harness/`; stop targets only the server
owned by this worktree. One-shot `ui-shot --mock --serve` manages its own server.

## Evidence at handoff

Prefer the canonical `npm run verify` receipt over reconstructing check results
from conversation. Named scenarios and outcome/timing records live in the
development harness; a case's stated mock or module boundary does not establish
the remaining real-runtime promise. Unavailable checks produce BLOCKED;
deadlines produce TIMEOUT and still require diagnosis before attribution.

Report the commands actually run, result, executed test counts, and relevant platform/runtime. Separate passed, failed, and not run checks. State whether browser evidence used mock IPC or the real backend. A failed command stays failed even if a subset passes. Call a failure pre-existing only after reproducing it at a recorded base with equivalent conditions; unrelated file paths alone are insufficient. If baseline comparison is unavailable, say attribution is unverified.

Before committing, apply the [self-review list](self-review.md) to your own diff (`npm run verify` prints its flags; `npm run self-review -- --base <commit>` prints them alone), and inspect `git diff --check`, `git diff --stat`, and `git diff --cached --stat` against the intended changes. Verify that touched files produce zero compiler or linter warnings (`cargo clippy`, unused imports) and confirm commit message claims match the actual diff (no leftover dead casts or abandoned refactors). After committing, inspect the actual commit. Before handoff, run `npm run check:agent -- --base <recorded-base>` so already committed changes are covered. Keep scratch bodies/logs in ignored `.tmp/`; do not publish screenshots, PRs, or messages unless the task authorizes publication.

## Verifying a push or merge

Before handing a pushed PR back to review, run
`npm run harness -- pr-preflight <PR URL>` from the implementation checkout.
Add `--ci-run <id>` when citing a GitHub Actions run. The command reports the
head, target base and available local or cited CI evidence. GitHub can report
mergeability as unknown while computing it.

Remote CI verification — resolving the run for a pushed commit instead of trusting the `gh pr checks` rollup, and reading a PowerShell condition as an exit code — lives in the `verify` skill (`.claude/skills/verify/SKILL.md`, "Remote CI"). It loads only when the task actually involves remote state, so it is not part of every task's read cost. Required-check names and what each one covers are owned by `docs/development/releasing.md#required-checks-and-branch-protection`, not restated here.

## Enforcement and maintenance

- The same changed-code gate enforces Rust test placement through `scripts/check-rust-test-layout.mjs`: additions within `#[cfg(test)]` items or `#[test]`/`#[tokio::test]` bodies in production Rust belong in sibling test files. It also recognizes `all`/`any` predicates that require `test`. External module declarations (including visibility-qualified and file-named modules), test files and untouched legacy items are exempt. Input paths are normalized to forward slashes before scope checks. A shared fixture requires `// allow-test-in-production: <reason>` on its attribute or declaration. The check uses the full item and added-line locations, so adding a helper inside an existing inline suite is covered. It masks Rust comments and literals; mixed production/dev conditions such as `any(test, debug_assertions)` remain allowed. It does not evaluate arbitrary `cfg_attr` or negated predicates.
- `npm run check:agent` checks added lines in staged, unstaged, and untracked `src/`, `src-tauri/`, and `scripts/` files against HEAD. `--base <commit>` includes commits since that base; an empty or all-zero base means HEAD. CI uses the PR base or push predecessor. It reuses `.claude/hooks/guard-antipatterns.mjs`; it does not alter the index.
- A base that does not resolve is a **missing signal, not a violation**, so the checker warns instead of failing: on a force-moved release tag, the push event's `before` is the previous annotated tag object, which a fresh checkout does not contain, and failing there reddened a release run with nothing to report and stopped the build that depended on it (issue #2299). The gate emits a `::warning::` naming the base, skips the diff-scoped content rules, and still runs the line-ending invariant below, which reads only the index and needs no base. The documentation gate draws the same line for the same input. A resolved base is unchanged: the scan runs and still fails on a violation.
- The same entry point also runs the line-ending invariant (`scripts/check-line-endings.mjs`, issue #2044), which is repository-wide rather than diff-scoped: every tracked text file must be stored LF in the index. It reads only the index column of `git ls-files --eol`; a worktree file still holding pre-policy bytes is invisible to git by design, because `git status` compares through the same clean filter and any `git add` normalises on the way in. Binaries are exempt twice over — git's own `i/-text` heuristic, and the `-text` attribute on `src-tauri/fuzz/corpus/**`, whose CRLF and invalid UTF-8 are the fixture under test. A `.ps1`/`.cmd`/`.bat` file is stored LF and checked out CRLF, so the gate stays green while PowerShell gets the endings it needs. `npm run check:eol` runs the invariant alone.
- Renormalising a whole tree is `git add --renormalize .` for the index. Rewriting the working tree needs more than `git checkout -- .`, which skips files the stat cache still considers current; from a clean tree `git rm -r --cached . && git reset --hard` re-materialises every file under the current policy. Git 2.30 has no `checkout --renormalize`.
- Merging a branch that predates the policy into one that has it needs `git merge -X renormalize main`, not a plain merge: the merge base stores CRLF where the branch stores LF, so the 3-way merge collides on line endings and produces conflict markers. `-X renormalize` tells the merge strategy to re-run the clean filter on the files it touches. Verified on PR #2310 against two commits of `main` that edited two files the normalisation commit had rewritten (58 files changed, no conflicts, and the index still had zero mixed or CRLF text files afterwards).
- These are content heuristics: terminal-named TS files, Rust WSL UNC strings outside `env/`, component radius tokens, and PowerShell conditions wrapping a native command. They do not establish terminal ownership, path correctness, DB lock safety, command registration, wire-type completeness, or that a shell check reaches the branch it names. Per-line exceptions require a local reason. Renames are checked as additions; existing unchanged violations are not a baseline-wide gate.
- The PowerShell rule matches any `.ps1` through the Claude hook, and `scripts/**/*.ps1` through `check:agent`. It fires when the condition *is* a native command call: `if`/`elseif`/`while`/`until`, optionally negated with `!` or `-not`, with the brace or a trailing comment on the same or the next line, and continued with `-and`/`-or`. `if (Test-Path $log)`, `if ((git status --porcelain).Length -gt 0)`, and `if (@(git ls-files).Count -gt 0)` stay clean because they compare the output instead of using it as the condition. Known limits: a condition split across several lines, `$ok = git …` followed by `if ($ok)` which never captures the exit code, and a native call in a later clause of a compound condition such as `if ($dirty -or (git diff --quiet))` — catching that one would also flag legitimate comparisons like `if ($env:PATH -like "*git *")`. All of them need `$LASTEXITCODE`. It deliberately does not police `.md`, because the wrong form is quoted in the `verify` skill on purpose to teach it. Escape a justified case with `# allow-native-condition` on that line.
- Claude `Edit|Write|MultiEdit` hooks do not cover shell writes or other harnesses. The persistence hook checks modification time, not content; `git diff` remains the evidence. The staging hook only catches some empty commits. CI also checks process-spawn patterns and generated binding drift; those gates do not replace behavior tests.
- `CLAUDE.md` is canonical; Git records `AGENTS.md -> CLAUDE.md` and `.agents/skills -> ../.claude/skills`. On Windows with symlink checkout disabled, these can be plain files containing the target. Follow that target and read `.claude/skills/<name>/SKILL.md` explicitly when discovery is unavailable; do not edit the pointer as if it were the instructions.
- Documentation is a maintained product surface. Use `docs/README.md` for navigation, `docs/documentation-standards.md` for update rules, and `docs: none — <reason>` only when a behavior-sensitive commit truly needs no documentation. Keep historical specs/ADRs explicitly marked instead of silently presenting them as current.
- Keep always-on instructions short. Add a durable lesson here or in the relevant architecture section only when it changes a future decision. Prefer an executable regression over another prohibition; keep historical evidence in the audit, not every skill. Changes to enforcement need allowed and denied cases plus real entrypoint tests.
- For a changed gate, exercise its real command with a passing and failing
  input. Assert the failure diagnostic and check that a change to each input
  selects the gate in the verification plan.
