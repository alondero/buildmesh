# Development guide

This guide is the contributor-facing map for the Tauri desktop application. It
assumes a Windows checkout when it gives PowerShell commands; CI also runs
Linux and platform smoke builds.

## Start here

1. Read [CONTRIBUTING.md](../../CONTRIBUTING.md) for the contribution and PR
   contract.
2. Read [CONTEXT.md](../../CONTEXT.md) for domain vocabulary.
3. Read [the engineering contract](../agents/engineering.md) for seams,
   evidence, and scope-based checks.
4. Read [CLAUDE.md](../../CLAUDE.md) for always-on rules. `AGENTS.md` points to
   the same canonical file for other coding agents.
5. Run the smallest relevant check, then the full check before handoff.

## Repository map

| Area | Responsibility |
|---|---|
| `src/` | React UI, Zustand state, Tauri IPC wrapper, mobile SPA, and generated TS wire types |
| `android/` | Native Kotlin/Compose remote client; [build, pairing and verification](android.md) |
| `src-tauri/src/commands/` | Tauri command boundary and command-level tests |
| `src-tauri/src/agent/` | Harness adapters, detection, launch recipes, lifecycle, and provider routing |
| `src-tauri/src/db/` | SQLite schema, migrations, and persistence tests |
| `src-tauri/src/env/` | Host/WSL path and runtime translation |
| `src-tauri/src/http/` | Loopback/LAN server, auth, pairing, TLS, WebSockets, and remote routes |
| `tests/unit/` | Frontend unit/component tests |
| `tests/integration/` | Frontend integration tests with shared harnesses |
| `tests/e2e/` | Browser/runtime tests; read the Playwright config before running |
| `scripts/` | Windows check wrapper, CI drift gates, bundle budget, and test helpers |
| `docs/adr/` | Durable architectural decisions |
| `docs/specs/` | Product and technical design contracts |

For the Circuit side-effect inventory and restart/replay policy, see the
[Circuit effect recovery contract](circuit-effect-recovery.md).
For the Rust backend's seams — which module owns git access, why the stepper is
pure, where the large files still are — see the
[Rust module map](module-map.md).
For implicit and explicit workflow states across desktop, backend, web mobile
and Android, see the [state-machine inventory](state-machines.md).
For a Codex model-switch report checkpoint, see the
[run 293 investigation](../archive/2026-10/circuit-run-293-codex-context.md).
For Settings keyboard behavior, compact sidebar targets and the theme inventory,
see [desktop interaction and theme polish](../archive/2026-10/desktop-polish-2026-10.md).

## Local development

Prerequisites are Node.js 22.22.2+ (22.x), 24.15.0+ (24.x), or 26+ with npm,
Bun 1.4.4, Rust through rustup (version in `rust-toolchain.toml`), Git, and the Tauri 2 platform dependencies. Optional
WSL2 and `gh` are needed only for the features that use them.

```powershell
npm install
npm run tauri dev
```

The dev profile is separate from the stable profile. Use the repository scripts
when possible because they build mobile assets, clear leaked test environment,
select the safe Vitest pool, and handle Windows worktree behavior.

For a persistent browser dev server, `npm run dev:bg` waits for readiness on
`http://127.0.0.1:3999` and returns its PID and log path. `npm run dev:stop`
stops the server recorded by this worktree. Native dev launches can use
`scripts\run-dev.ps1 -Detach -CdpPort 9223` (or
`scripts/run-dev.sh --detach` on macOS/Linux) to return after readiness.
See the [development harness](../agents/development-harness.md#detached-dev-processes)
for timeout and ownership details.

`npm run build` should finish without bundler warnings. Generated font CSS
refers to font files by filesystem-relative paths so the bundler does not
depend on package-export resolution for those assets. Rolldown warning
filtering is limited to the upstream `react-compiler-runtime` directive and the
deliberate dynamic navigation import that breaks the agent-node store
initialization cycle.

## Verification matrix

Start with `npm run verify` for an active harness task, or pass
`-- --base <commit>` for standalone verification. The
[development harness](../agents/development-harness.md) documents selected
gates, current-tree receipts, prerequisites, completion, evaluations and
recovery. Focused commands below remain useful during iteration.

| Scope | Command | Evidence it provides |
|---|---|---|
| Documentation and agent infrastructure | `npm run test:docs` and `npm run check:docs` | Link/structure contract, source drift, and documentation-impact regression tests |
| Source comments | `npm run lint:comments -- --base <commit>` | Rejects comment additions across the supported source and build formats |
| Frontend | `scripts\check.ps1 all-ts` | Build, lint, fixtures, unit/integration tests, README/docs gates, bundle budget |
| Rust | `scripts\check.ps1 rust` | Rust tests and generated TypeScript binding refresh |
| Frontend + Rust | `scripts\check.ps1 all` | The default Windows green bar; see the engineering contract for exclusions |
| Browser smoke | `npx playwright test --project=verify-smoke` | Real browser events with mock IPC; not backend proof |
| Visible UI | `node scripts/ui-shot.mjs --mock --serve --mock-url http://127.0.0.1:3999 --out .tmp/ui-after.png --steps <steps.mjs>` | Mock-first functional assertions and inspected screenshots; no native build |
| Real backend/runtime | Read `.claude/skills/verify-ui/SKILL.md` | Dev-profile checks when the backend is part of the change or required acceptance |

`npm run lint` intentionally excludes Markdown. Documentation has its own
`check:docs` gate so link and information-architecture failures are visible
without pretending that a code linter can judge prose quality. CI passes
`--base <commit>` to the same script to require documentation or a reasoned
`docs: none — <reason>` exemption for behavior-sensitive diffs.

### Named browser scenarios

Recurring browser-only assertions are registered in
`scripts/ui-shot-scenarios.mjs` so a reviewer does not assemble a throwaway
Playwright harness. List them with:

```sh
node scripts/ui-shot.mjs --list-scenarios
```

Run one by name; the scenario supplies its mock-IPC mode, dev server, steps and
default screenshot path:

```sh
node scripts/ui-shot.mjs --scenario idle-animation
```

The command exits nonzero when the assertion fails and writes the screenshot
under `.tmp/ui-shot-scenarios/`. Available scenarios:

| Scenario | Browser behaviour |
|---|---|
| `idle-animation` | Decorative animations pause while the window is unfocused and resume when focus returns (issue #2599) |
| `help-support` | Keyboard-only Help & Support discovery, reviewed diagnostic summary copy, opener links, no GitHub writes and focus return at 900px / 150% text (issue #2802) |
| `uplink` | Uplink and Terminal on one Agent Node: steps, file names, commands, the terminal panel, queued prompt, handover and the out-of-sync strip (issue #3552) |
| `mobile-uplink` | Uplink on a 390px phone: 44px targets, no sideways scroll, file names, commands, the terminal panel, Stop, permission and one-tap Terminal (issue #3552) |

When a review needs a browser behaviour that is not listed, say which scenario
is missing and add it to the registry rather than leaving the assertion in a
temporary directory. Agent-infrastructure tests execute every registered
scenario through this named-command path.

### Windows check script

`scripts\check.ps1` is the Windows green-bar wrapper. Its targets are `unit`,
`integration`, `rust`, `docs`, `all-ts`, and the default `all`; the matrix above
says which product areas those cover. The wrapper builds `dist/mobile` before
Rust, pins the Git for Windows tools ahead of incompatible MSYS copies, clears
leaked agent-shell environment variables, runs Vitest with the configured
`vmThreads` pool, and runs Rust through `scripts/rust-test-shards.mjs` so the
test binary belongs to the current worktree.

`-CleanRust` removes this package's Cargo artifacts first when a stale
incremental binary is suspected. `-SerialRust` is a diagnostic single-thread
mode, not the normal correctness setting. If `npm_config_omit=dev` already
produced an install without Vite, Vitest, jsdom, or TypeScript, reinstall with
`npm ci --include=dev`; clearing the variable afterwards cannot restore the
missing packages.

### Verification resource shape

The frontend test configuration uses Vitest `vmThreads` so each file keeps a
separate module registry and a fresh jsdom environment while the worker
threads themselves are reused. `scripts\check.ps1` uses the same pool rather
than overriding it. The worker count is half the machine and virtual-machine
workers recycle at 256 MB; do not trade this for `isolate: false`, which
changes mock and module visibility between files. The `verify-smoke` Playwright project caps browser
workers at six, or half the machine when that is lower. Its title-bar width
ladder resizes one browser session through the width matrix rather than
reloading the application for every width; keep new width cases in that ladder
unless they need independent browser state.

Local Rust dev and test profiles set `debug = 0`. On Windows `build.rs` also
passes `/DEBUG:NONE` to the MSVC linker in every build that is not an app build;
`debug = 0` alone does not stop rustc from requesting a program database. A
small host probe produced a 1.1 MB PDB without that linker flag and no PDB
with it. A release build and a Tauri CLI build keep Cargo's normal output.
`BUILDMESH_RUST_DEBUG_SYMBOLS=1` only permits PDB emission;
because the profiles still set `debug = 0`, it does not restore compiler
debuginfo. For source-level debugging use the matching Cargo profile override
as well: `CARGO_PROFILE_DEV_DEBUG=2` for dev-profile builds, or
`CARGO_PROFILE_TEST_DEBUG=2` for test binaries. Any of these settings disables
the linker opt-out.

`src-tauri/Cargo.toml` compiles SQLite, the regex engine and the syntax
highlighter at `opt-level = 2` in the dev and test profiles. The Rust suite
spends most of its CPU inside them: on a 4-core Linux host the same 6,930 tests
took 93 s of CPU before and 49 s after. Cargo compiles them once per target
directory.

The dev app (`npm run tauri:build:dev`) passes `src-tauri/dev-app.cargo.toml` to
Cargo. It keeps the release profile, so its output path, panic strategy and
`cfg(debug_assertions)` match the installed app, and drops link-time
optimisation. No installer build reads that file.

Production modules that keep process-lifetime state (an event subscription, a
cache, the Escape-handler stack) are reset before each Vitest test. The setup file
clears the mock listeners behind them, so a module that was not reset would
believe it is still subscribed (#345, #354, #649, #2531). `TEST_RESETS` in
`tests/setup/testResets.ts` names each module and its reset function, and
`testResetsPlugin` registers the reset when a test loads the module. The setup
file does not import them: that evaluated about 80 modules in every test file and
made every test depend on them, so `vitest --changed` selected the whole suite.
Every loaded copy registers, because a test that calls `vi.resetModules()` can
hold two. Add a new module of this kind to `TEST_RESETS`.

The `Dev app (Windows)` workflow runs on a pull request that changes the build
script, `prepare-conpty.mjs`, `Cargo.toml`, the Cargo configuration, the dev app
settings or `run-dev.ps1`. It links a fixture with and without symbols, checks that a repeat
build of the real crate recompiles nothing and that its test binary has no PDB,
then builds the dev app through the Tauri CLI and launches it. `cargo-profiles.test.mjs` runs the same fixture check on a Windows
workstation.

A change is not mergeable until the required status checks on `main` have run, so
CI gates every merge. Their names, what each one covers, the release gate, and
the emergency bypass are owned by
[the release procedure](releasing.md#required-checks-and-branch-protection),
which stays in step with `.github/workflows/verify.yml`; they are deliberately
not restated here, because a copied list of check names is a claim nothing
verifies. The Windows platform smoke build is a post-merge signal: it runs on
pushes to `main`, release tags, and manual dispatches, not on pull requests.
Native macOS builds run weekly.

### Source comment lint

`npm run lint` runs the comment check before ESLint. It uses `HEAD` for local
edits. Pass the branch comparison commit to check your committed changes
too. The harness uses its recorded base and pull request CI uses the target
commit. Existing comments may move within a file. Removed comments drop out
of the allowance when the base advances.

Delete tautologies and stale explanations. File a GitHub issue for an
implementation workaround. Move a one-way-door or architectural decision to an
[ADR](../adr/README.md), grouped by topic, and smaller rationale an agent needs
to the area's owner document from the [architecture index](../knowledge-primer.md).
Keep existing tool directives until their dependency can be removed. An empty
`catch` block is allowed without a marker comment. The check covers authored TypeScript, JavaScript,
Rust, Kotlin, stylesheets, markup, shell scripts, and configuration including
YAML and TOML; vendored third-party source under `src-tauri/vendor/` is excluded.
[ADR 0061](../adr/0061-source-comment-ratchet.md) records the
trade-offs and source exclusions.

## Common change checklists

The file-by-file order for a cross-cutting change is a skill. This page links
to that skill instead of keeping a second copy. `npm run check:docs` fails
when a path named in a skill does not exist.

- [Add or change a harness adapter](../../.claude/skills/add-harness-adapter/SKILL.md)
- [Add a Tauri command or HTTP route](../../.claude/skills/add-tauri-command/SKILL.md)
- [Change the database schema](../../.claude/skills/db-migration/SKILL.md)
- [Add or change a setting](../../.claude/skills/add-setting/SKILL.md)

### Changing a user-visible feature

- Update the task procedure, defaults, limitations, and recovery path.
- Write a Conventional Commit message clear enough to seed the release note
  drafted at release time (`npm run release:notes`); do not edit `docs/releases/`
  in the pull request.
- Add screenshots or browser evidence for layout, accessibility, or interaction
  changes when the engineering contract calls for it.
- Place an anchored overlay (help tip, popover, menu) so it stays inside the
  area the user can see: measure in the coordinate space the panel is
  positioned in — a canvas-relative drop point is not a viewport coordinate —
  flip or clamp it against that space, and bound its height so long content
  scrolls inside the panel instead of running off the edge. A panel inside a
  scrolling ancestor is clipped by that ancestor whatever its z-index, so
  portal it out first. `src/lib/overlayLayout.ts` owns that geometry and
  `useAnchoredPosition` applies it to a portalled menu.
- Run `npm run check:docs` and the product checks appropriate to the boundary.
- A workflow whose operation outlives its surface — a clone that keeps
  running after its dialog closes — owns that operation in a store ABOVE the
  surface, and names its dismissal for what it does ("Hide progress"). A
  control that says "Cancel" promises a capability the backend does not
  have, so the user believes the work stopped and starts it again. Keep one
  durable entry per live operation (a second clone with no entry of its own
  is invisible), and measure an operation's duration to the moment it
  settled rather than to the moment its surface opened.

### Changing a theme token

- A colour token is declared twice in `src/App.css` — in `@theme` (dark) and
  re-pointed by the `[data-theme="light"]` override. Change both, or the
  utility flips at the cascade in one theme only.
- Record the new value in `DESIGN.md`'s accent/colour table, and mirror it
  into `src/mobile/styles.css` and `Theme.kt` if the phone client paints it.
- The token-level contrast suites compare a foreground with a *neutral*
  surface. When the token is painted on a composed one — the Mesh-tinted node
  header (the Mesh colour at 8% over the card), a hover wash, a filled chip —
  measure the composition, not the token:
  `tests/unit/review-label-contrast.test.ts` recomposes the node header and
  pins the Review label, the automation chip, the resume glyph, the review
  dialog's primary action and the other violet-text surfaces in both themes
  (issue #2737), plus the violet labels outside the node header — the Agent
  History worktree name and the Circuits join-category label (issue #2745) —
  and all four Circuits category labels on their five surfaces, where the
  trigger, action and gate graphics fail in the light theme and their
  `-strong` text steps pass (issue #2781).
  `tests/unit/diff-status-contrast.test.ts` recomposes the renamed
  diff-status letter's translucent chip and pins its text-safe violet step
  in both themes (issue #2742).

## Architecture documents

The [October desktop UX audit](../archive/2026-10/desktop-ux-audit-2026-10.md) records ranked
findings, native evidence and the linked follow-up checklist.
The [October performance review](../archive/2026-10/performance-audit-2026-10.md) records request
and watcher fixes, memory/scaling findings, and the linked measurement backlog.
Both are historical records in the [archive](../archive/README.md), not current contracts.

Every document in *this* directory is a current contract and declares a `Status:`
line that `npm run check:docs` enforces. Durable architecture lives in one focused
owner document per subsystem, reachable from the
[knowledge primer index](../knowledge-primer.md):

| Owner document | Area |
|---|---|
| [frontend-ipc.md](frontend-ipc.md) | Frontend IPC facets and transport ownership |
| [providers.md](providers.md) | Model providers, usage meters, credentials, spawn recipes |
| [terminals.md](terminals.md) | Terminals, xterm lifecycle, PTY input and output streaming |
| [agent-nodes.md](agent-nodes.md) | Agent Node lifecycle, process registry, worktrees |
| [attention.md](attention.md) | Attention system, hooks, turn counting, node naming |
| [probe-ui.md](probe-ui.md) | Probe panel, view modes, context lenses |
| [browser-tabs.md](browser-tabs.md) | Browser tabs in a node, link routing, native page placement |
| [diagnostics.md](diagnostics.md) | Resource sampler, the opt-in DevTools port, the diagnostic capture, the renderer health line |
| [git-query-cache.md](git-query-cache.md) | Git query cache: freshness and retention contract |
| [windows.md](windows.md) | Windows, WSL paths, frameless window, shortcuts |
| [startup-and-profiles.md](startup-and-profiles.md) | Startup, profiles, crash recovery, environment detection |
| [circuits.md](circuits.md) | Autopilot circuits |
| [token-efficiency.md](token-efficiency.md) | Measure model cost, and the off-by-default experiments that lower it |
| [classifier-eval.md](classifier-eval.md) | Measure Circuit classifier rule and model changes against past reports |
| [remote-access.md](remote-access.md) | Coordinator API, LAN/VPN exposure |
| [state-recovery.md](state-recovery.md) | Snapshot, export, integrity check, restore |
| [rust-conventions.md](rust-conventions.md) | DB, threading, caches, pattern guards, wire types |
| [module-map.md](module-map.md) | Rust backend seams and which module owns which capability |
| [supply-chain.md](supply-chain.md) | Dependency and workflow supply-chain controls: action pinning, advisory policy |
| [mobile.md](mobile.md) | Mobile client |
| [uplink.md](uplink.md) | Uplink: one Agent Node as a conversation |

Add new architecture to the owning document rather than growing the primer; the
primer is an index and has an enforced read-cost budget.

- [Knowledge primer](../knowledge-primer.md) is the **index** to that
  architecture, not the architecture itself; read the row for your area first.
- [ADR index](../adr/README.md) explains which decisions are current,
  proposed, or superseded.
- [Specs index](../specs/README.md) explains how to treat implementation PRDs.
- [Release procedure](releasing.md) is authoritative for the updater and tag
  workflow, and owns the required-check names.
