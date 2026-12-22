# 83. Local verify runs what a diff can affect, and CI runs everything

Status: accepted

`npm run verify` selects the frontend tests, browser specs, bundles and Rust test
targets a diff can reach. `npm run verify -- --full` and CI run all of them.

## Context

Several agents verify at the same time on one workstation, each in its own
worktree. A verify ran the complete suite of each layer it touched. A
one-line component edit ran 481 Vitest files, rebuilt both bundles and drove 23
browser specs, and in a diff that also held Rust code it ran the Rust suite again.
On recent commits the median frontend diff reaches about 60 test files. CI then
ran the same suites again on the pull request, which is the check that gates the
merge.

Builds repeated work too. Each commit recompiled the crate because the build
script embedded the commit and the time into test builds, and on Windows the
harness and a hand-run `cargo` compiled the dependencies separately, because the
harness set `RUSTFLAGS`.

## Decision

1. **Local verify answers "did this diff break something it can reach".** Vitest's
   module graph selects tests. Tests that read files or start processes always
   run, because the graph cannot show their inputs.
2. **CI keeps running everything** before a merge. The existing jobs are
   unchanged.
3. **A diff the rules do not understand runs everything**, as do `--full`, an empty
   diff and a change to the scripts that select or run gates.
4. **Test builds carry no commit identity.** App builds do.
5. **Test-heavy dependencies are optimised** (SQLite, the regex engine), because
   the suite runs far more often than they compile.
6. **The dev app is built for launch speed**: no link-time optimisation and no
   installers. A release is unchanged.

## Consequences

- A failure in a test the selection left out is found in CI, one push later. The
  pull-request Rust jobs run on Linux, so a Windows-only one is found by a `--full`
  run or the post-merge `platform-smoke` job.
- Each narrowed input list is a claim that a gate does not read something.
  `tests/agent-infra/product-test-contracts.test.mjs` scans the Rust sources and
  the Vitest files for reads that would make a claim false.
- The dev app is not a build to measure performance on.
