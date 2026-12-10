# Dependency and workflow supply-chain controls

Status: current

This is the contract for the third-party code this repository executes: the
npm and Cargo dependency trees, and the GitHub Actions every workflow runs. It
covers what is checked, on which cadence, what fails a pull request, and how a
warning is reviewed and retired.

The threat is not hypothetical for this repository specifically. The release
job holds `contents: write` and the updater signing keys
(`TAURI_SIGNING_PRIVATE_KEY`), so a mutable `uses:` tag in a workflow that the
release path reaches is remote code execution with the authority to sign an
update that every installed client will trust. The Android release key has a
second path: `android-dev.yml` signs a development APK on pushes to `main`,
each after its own full-profile `verify.yml` run on that commit.

## What runs, and where

| Control | Local command | CI job |
|---|---|---|
| Action pins (with SHA resolution) | `npm run check:actions` | `Verification / Supply chain` |
| npm advisory policy | `npm run check:audit` | `Verification / Supply chain` |
| RustSec advisory policy | `npm run check:audit:rust` | `Verification / Supply chain` |

The CI job is not one of the three required status checks, so a supply-chain
failure blocks the release (the `release` job `needs: verify`, which runs the
whole `verify.yml` graph) and the development APK (`android-dev.yml`'s
`publish` job `needs` the same full-profile graph on the pushed commit) rather
than the merge. Promoting it to a required
merge check is a deliberate future step, not an omission — see
[Not yet a required check](#not-yet-a-required-check).

Its step order is part of the contract: the two dependency-free checks (action
pins, npm) run immediately after checkout and finish in seconds, so the two most
common failures are reported in seconds rather than after `cargo-audit` is
built. The Rust check then restores the cached `cargo-audit` binary, paying the
~2m45s source build only on a cache miss.

## Repository settings

These are repository settings rather than files, so they do not travel with a
clone and cannot be asserted by a test. They were confirmed enabled while this
policy was written:

- **Dependency graph** — enabled.
- **Vulnerability alerts** — enabled. The endpoint returns "disabled" when off;
  `gh api repos/<owner>/<repo>/vulnerability-alerts` is the check.
- **Dependabot security updates** — enabled. These are separate from the version
  updates in `.github/dependabot.yml` precisely so a security fix does not wait
  for the weekly batch.

Verify with:

```powershell
gh api repos/alondero/buildmesh --jq .security_and_analysis
gh api repos/alondero/buildmesh/vulnerability-alerts   # HTTP 404 when disabled
```

Secret scanning and push protection were already enabled and are unchanged.

## Dependabot

`.github/dependabot.yml` runs npm, Cargo, and GitHub Actions weekly on Monday
morning, each **grouped**. Ungrouped npm on a repository this size produces
dozens of single-bump pull requests a week, and every pull request pays the
frontend quality gate (and, for a Rust or workflow change, the Rust graph), so
the review cost is real. Grouping keeps one reviewable pull request per
ecosystem while the gates keep the safety. Both the npm and the Cargo
configuration are split by semver level so a major bump — the kind that changes
an API — arrives alone rather than hidden in a batch.

npm goes one level finer than Cargo, because a major bump in one frontend
toolchain routinely breaks the peer range of another:

| Group | Holds |
|---|---|
| `production-dependencies` | runtime dependencies |
| `development-patches-minors` | every development patch and minor bump |
| `eslint-toolchain-majors` | `eslint`, `@eslint/*`, `eslint-plugin-*`, `typescript-eslint`, `@typescript-eslint/*`, `globals` |
| `vite-toolchain-majors` | `vite`, `@vitejs/*`, `tailwindcss`, `@tailwindcss/*`, `postcss`, `autoprefixer` |
| `vitest-toolchain-majors` | `vitest`, `@vitest/*`, `jsdom`, `@testing-library/*`, `@playwright/test` |
| `development-majors` | any other development major |

Dependabot applies the first group a dependency matches, so the family groups
precede the catch-all. Grouping the whole development toolchain together is
what produced the nineteen-update pull request that no single reviewer could
install (issue #2247).

Tauri plugins have Rust crates and npm companion packages; update a plugin pair
to the same major/minor together in `Cargo.lock`, `package.json`, and
`package-lock.json`. The Tauri CLI rejects a mismatch during native builds
(`Found version mismatched Tauri packages`). The PR macOS candidate audit in
[verify.yml](../../.github/workflows/verify.yml) exercises that guard for Rust
changes, while an npm-only change can skip the Rust graph, so frontend CI alone
does not prove the pair is aligned.

TypeScript majors are `ignore`d outright. `typescript-eslint` publishes
`typescript: ">=4.8.4 <6.1.0"`, so a TypeScript 7 bump arriving in the same
batch made `npm ci` fail with `ERESOLVE` before `tsc`, ESLint, or Vitest could
run — and the grouped bump rewrote the manifest's own `~5.8.3` pin to
`~7.0.2`, so the range did not hold it back. A manifest range is not a
sufficient guard for a dependency whose real constraint is another package's
peer range; lift the ignore when typescript-eslint's declared peer range admits
the target TypeScript release.

Dependabot's `labels` override is omitted because the repository does not define
the custom `security` label. With no override, Dependabot can apply its default
`dependencies` and ecosystem labels. If a custom label is configured but absent
from the repository, GitHub documents that it is ignored; it does not reject the
update configuration ([Dependabot labels documentation](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference#labels)).

The Actions group matters most for this policy: Dependabot rewrites a
SHA-pinned `uses:` **and** the `# vX.Y.Z` comment beside it, so pinning does not
mean updates become manual.

## Action pinning

Every third-party `uses:` reference is pinned to a full 40-character commit
SHA with a version comment:

```yaml
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
```

`scripts/check-action-pins.mjs` enforces the rule across `.github/workflows/*.yml`
and `.github/actions/*/action.yml`:

- local (`./…`) and `docker://` references are exempt;
- a tag **or a branch** reference fails — a branch is mutable by definition, so
  pinning to one is a pin that can move under a merge;
- a SHA without a version comment fails, because the comment is what makes the
  pin readable and is what Dependabot updates;
- `--verify` (used by `npm run check:actions` and CI) resolves each pinned SHA
  against the GitHub API, so a typo or truncated SHA fails here rather than at
  run time. A subdirectory action (`actions/cache/restore`, and the reusable
  workflow form `owner/repo/.github/workflows/x.yml`) is queried by its
  **repository** slug `owner/repo`, not by its full action path — asking for
  `repos/actions/cache/restore/commits/<sha>` is a 404 for a repository that
  does not exist. Messages and the allowlist key keep the full action path, so
  an exception for `acme/action/post` never covers `acme/action/restore`.

To pin a new action, resolve its tag (following `object.url` once for an
annotated tag):

```powershell
gh api repos/<owner>/<repo>/git/ref/tags/<tag>
gh api repos/<owner>/<repo>/git/tags/<annotated-sha>   # only if type == "tag"
```

The gate does **not** require the pin to be the latest tag, or on the default
branch. Both change constantly, and a gate that fails for those reasons trains
people to bypass it. Age and provenance are judged when the pin is written or
bumped.

`dtolnay/rust-toolchain@stable` is the one action pinned to a moving channel
rather than a release tag; it is still pinned to an immutable commit SHA and
labelled `# stable`.

### Exceptions

An action that genuinely cannot be pinned (no releases, for example) goes in
`.github/action-pin-allowlist.txt` as `owner/action@ref`, with a `#` comment
explaining why. Nothing currently does.

## npm advisory policy

`scripts/check-npm-audit.mjs` is two-tiered, and the tier is the point:

| Scope | Fails at | Why |
|---|---|---|
| Production (`--omit=dev`) | `moderate` and above | These packages ship inside the packaged application and run with user data. |
| Development | `high` and above | Dev packages are not in a shipped artifact, but they execute at build time and can be fed attacker-influenced input (install scripts, a parser reading a crafted fixture). |

Dev-only `low` and `moderate` advisories are **reported, not failed**. Failing
them is what pushes people toward `--audit-level=0` or `--force`, which
disables the gate entirely.

### How dev-only status is determined

Not from the report. `npm audit --json` carries **no `dev` flag** on either a
vulnerability or its `via` entries — verified against npm 11, where the keys are
`name`, `severity`, `isDirect`, `via`, `effects`, `range`, `nodes`,
`fixAvailable`. A gate that guessed here would silently apply the stricter
production threshold to every advisory and quietly contradict its own policy.

So npm is asked twice and the difference is the answer: `npm audit --omit=dev`
reports exactly the advisories affecting the production tree, so a package
present only in the unfiltered report is dev-only. One `npm run check:audit`
invocation performs both runs and applies both tiers.

`tests/fixtures/npm-audit-vulnerable.json` is real captured npm output from a
throwaway project with a vulnerable production dependency (`lodash` 4.17.15)
and a vulnerable dev-only one (`minimist` 0.0.8), so the tiering is tested
against the shape npm actually emits.

An advisory report shape the gate does not recognise is a **failure**, not a
clean result: an unreadable audit is not a clean audit.

### Exceptions

There are none. Unlike the RustSec gate below, `check-npm-audit.mjs` has no
allowlist: an npm advisory is fixed with `npm audit fix` or a deliberate
upgrade. This is a real asymmetry, not an oversight, and it is acceptable
because npm advisories in the production tree have a fix path in essentially
every case, whereas the Rust warnings that remain are largely unfixable
transitive crates. If an npm advisory ever needs a time-bound exception, add
the allowlist then — rather than shipping an unused mechanism now.

## RustSec advisory policy

`cargo audit` splits findings into *vulnerabilities* (exploitable) and
*warnings* (unmaintained, unsound, yanked). `scripts/check-rust-advisories.mjs`
treats them differently on purpose:

- **A vulnerability always fails.** There is no exception mechanism. A reviewed
  exception to a known vulnerability is precisely what this gate exists to
  prevent, so an advisory in this class must be fixed by upgrading the crate.
  This is why `RUSTSEC-2026-0285` (rustls) was fixed rather than recorded when
  this policy was written.
- **A warning fails unless reviewed** in `.github/rustsec-exceptions.json` with
  an `owner`, a `rationale`, and a `reviewBy` date. An unlisted warning fails as
  *unreviewed*, which is a different and louder failure than *known and
  accepted*.
- **An expired review fails.** Past `reviewBy`, somebody must re-affirm the
  rationale or fix the crate, so an exception cannot become permanent by
  neglect.
- **An exception for an advisory no longer reported is stale** and fails, so the
  file cannot accumulate rationales describing a dependency tree that no longer
  exists.

A yanked crate has no RustSec advisory document, so those entries are matched by
`crate@version` instead of advisory ID.

**Matching is exact, and that is load-bearing.** A finding that carries an
advisory ID is matched by that ID or by nothing; it never falls back to
`crate@version`. A crate-level fallback would turn any one exception into a
permanent get-out-of-jail-free card for that crate@version, so a *new* advisory
arriving for a crate that already had *some* exception would pass unreviewed on
the strength of a rationale written about a different problem. The
`crate@version` fallback exists only for id-less (yanked) findings, and then
only to an entry of the same `kind`. Every exception therefore declares the
`kind` it excuses, which the gate requires.

### Recording an exception

```json
{
  "id": "RUSTSEC-2025-0141",
  "crate": "bincode",
  "version": "1.3.3",
  "kind": "unmaintained",
  "owner": "maintainers (transitive)",
  "rationale": "Why the advisory does not apply here, and what would change that.",
  "reviewBy": "2027-01-15"
}
```

Write the rationale against the actual dependency tree, not the advisory text.
The useful question is "why is this reachable-but-harmless here?", and the
answer usually names where the crate comes from (`cargo tree -i <crate>`) and
which code path avoids the vulnerable behaviour.

### When no fixed release exists

A vulnerability always fails, so the fix is normally a version bump. Sometimes
there is no version to bump to — an upstream crate pins its vulnerable
dependency below the fixed line — and the only remaining fix is to stop depending
on it. That is still a fix rather than an exception: the crate leaves the
tree.

Before dropping it, establish that the path which uses it is genuinely
unreachable in what this repository ships, rather than assuming so.
`cargo tree -i <crate>` shows what pulls it in; if it arrives through a default
feature, the manifest shows whether that feature can be turned off. Turning a
feature off is safe only when the behaviour it gates cannot be reached, and that
evidence belongs with the decision rather than in this policy page — record it
where the next person will find it: a comment at the manifest line, or a dated
entry under [`docs/archive/`](../archive/README.md) when it is a one-off
investigation. Cite the mapping or the versions you actually checked, so it can
be re-derived instead of re-argued.

Then watch for the reverse case. If no upstream release ever lifts the floor, the
crate stays out of the tree and a future advisory naming it is a false alarm
rather than a regression to fix. Both halves of that reasoning — that no release
raises the floor, and that the fixed line is what you think it is — are upstream
state that changes without a commit here, so re-check the crate's version list
and the advisory's own `solution` field before repeating either.

Worked example, with the evidence for a specific set of versions and a specific
published updater feed:
[`zip` extraction advisories (issue #2438)](../archive/2026-10/rustsec-zip-extraction-2026-10.md).

The rule has a second outcome, reached when the feature switch does not exist.
Turning the dependency's default features off then leaves the crate in the tree,
and the honest statement narrows to where the subtree *ships*: name the artifacts
this repository actually releases and show the code is not linked into them. For
the worked example below that is the Windows installers, the macOS installers and
the Android APK, per the extension assertions in `release.yml`. Note what such a
claim does **not**
cover — `verify.yml` still compiles the Linux target in its `ubuntu-latest` Rust
jobs, so "not released" is not "not built" and must not be written as though it
were.

Work through both failure modes — the feature switch and the upstream version list
— before settling, because either one alone is a thin reason to leave an advisory
unaddressed. Worked example:
[`zvariant` / `zbus_names` unmaintained advisories (issue #2444)](../archive/2026-10/rustsec-zbus-unmaintained-2026-10.md).

## Workflow permissions

Every workflow declares an explicit top-level `permissions:` block, so no job
inherits a read-write repository default. Job-level permissions *replace* the
top-level block rather than adding to it, which is what keeps `verify` in
`release.yml` from escalating to `contents: write` through the release job
alongside it.

- `verify.yml`, `build.yml`, `android.yml`, `android-dev.yml`, `release.yml`:
  `contents: read` at the top level.
- In `release.yml`, only the jobs that create, upload to or inspect the draft
  release hold `contents: write`: `release`, `macos-release`,
  `macos-candidate-audit`, `updater-feed` and `android-release`. Its `verify`
  job stays read-only.
- `android-dev.yml`'s `publish` job holds `contents: write`, for creating the
  `android-dev` anchor tag once and replacing that prerelease's assets.
- `build.yml`'s `alert-on-failure` holds `issues: write` to open the weekly
  failure-tracking issue.

Secrets stay away from untrusted pull-request code by trigger, not by
convention: `release.yml` runs only on a `v*` tag, and `android-dev.yml`, which
signs the development APK with the Android release key, only on a push to `main`
of this repository and only after its own verification of that commit passes,
so the signing keys are never in scope for a pull request. There is no `pull_request_target` trigger in this
repository, which is what would otherwise be the way to run fork code with
repository secrets.

## Not yet a required check

`Verification / Supply chain` is not one of the three required status checks in
`docs/development/releasing.md`, so it blocks a **release** (the release job
needs the whole verify graph) but not a **merge**. The reason is cost: the job
clones the RustSec advisory database and runs `npm audit` against the registry,
so it is minutes rather than seconds, and making it required would put it on the
critical path of every pull request including documentation-only ones.

If it is promoted to required, update the `main: verified merges only` ruleset
and the required-checks table in `docs/development/releasing.md` in the same
commit, and give the job a `changes`-based skip for pull requests that touched
neither a lockfile, a manifest, nor a workflow.

## Local use

The three gates need no arguments and no network beyond the audit itself:

```powershell
npm run check:actions      # pins, with SHA resolution (needs gh)
npm run check:audit        # npm, both tiers (runs the audit twice by design)
npm run check:audit:prod   # npm, production dependencies only
npm run check:audit:rust   # RustSec policy (needs cargo-audit)
```

`node --test tests/agent-infra/supply-chain-gates.test.mjs` covers the policy
itself, including deliberately unpinned and deliberately vulnerable fixtures
that must fail — a gate only ever run against a clean tree is a gate nobody has
watched reject anything.
