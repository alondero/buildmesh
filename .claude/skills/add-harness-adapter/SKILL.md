---
name: add-harness-adapter
description: Add or change an agent harness adapter. Use when adding a Provider variant, a spawn recipe, harness capabilities, or attention-hook support.
---

# Add a harness adapter

Before raw Cargo commands in this recipe, set `CARGO_TARGET_DIR` to a private
absolute path under this worktree, such as `<worktree>/.tmp/cargo-focused`.
Restore the previous environment after focused checks. Final verification uses
`npm run verify` and its stamped Rust runner; see
[worktree setup](../../../docs/agents/development-harness.md#worktree-setup).

The adapter owns the spawn recipe, including `WindowsShell`: `PowerShell`, `Cmd` for a `.cmd` shim, or `Direct`. `spawn_environment::wrap` in `src-tauri/src/agent/spawn_environment.rs` reads that declaration. Do not hard-code a shell in the spawner. On macOS and Linux every provider uses `Direct`.

1. Add one file under `src-tauri/src/agent/provider/adapters` implementing `AgentProvider`. The trait is `src-tauri/src/agent/provider/mod.rs`. Register the module and its static in `src-tauri/src/agent/provider/adapters/mod.rs`.
2. Add the `Provider` variant and the `adapter()` arm in `src-tauri/src/models/agent.rs`. Add the id to `BUILTIN_HARNESS_IDS` in `src-tauri/src/agent/provider/mod.rs`. `claude` is an alias of `anthropic` via `HARNESS_PROFILE_ALIASES` in `src-tauri/src/agent/harness_catalog.rs`, not a second provider.
3. Add an `inspector_label` arm in `src-tauri/src/agent/harness_catalog.rs`. The match is exhaustive. `capabilities()` on the adapter is the source of truth. `builtin_harness_catalog()` writes the table. Do not hand-write a TypeScript capability map.
4. Declare `circuit_observation()` for the observation the harness really supports. The default is unwired. Do not add a harness-name branch under `src-tauri/src/services/circuit_worker`. The contract is `docs/development/circuit-session-observation.md`.
5. A transcript reader lives under `src-tauri/src/services/transcript_reader/readers`. It serves the Node Glance and the Uplink through the `recent_window` and `describe_tool_call` defaults on `TranscriptReader`. Override `recent_window` when the store is not a JSONL tail, and `describe_tool_call` when the harness's tools carry their subject outside the common input fields. Add the reader's fixture to `every_wired_file_reader_serves_a_glance_from_its_fixture` in `glance_read_tests.rs`. Set `structured_chat: StructuredChat::Projected` in the adapter's `capabilities()` only once the reader is wired; the default `None` keeps the harness in its terminal. See `docs/development/node-glance.md` and `docs/development/uplink.md`. For the Uplink's `/` menu, list the skill and command folders the CLI reads in `command_folders()`, or implement `command_probe()` and `parse_command_report()` when the CLI can report them without a model call or a session. Never write command names into Buildmesh.
6. Cover a fresh spawn and a resume. When a test runs a real CLI, record that CLI's version next to the assertion.
7. Run `cargo test` from `src-tauri/` and commit `src/types/generated/HarnessCapabilitiesTable.ts` and `src/types/generated/HarnessCapabilitiesTable.json`.
8. Add the harness to `.github/harness-cli-baseline.json`: its npm package and the flags the adapter passes, or why it cannot be checked. `npm run check:harness-cli -- --only <id> --update` records its version.
9. Update the harness row in `docs/user-guide.md`. Add a caveat to `docs/troubleshooting.md` when runtime behaviour needs one. Touch `README.md` only when the user-facing harness list changes. Put externally verified CLI notes in `docs/learning` with a source link, not in the user guide as an assumption.

From `src-tauri/`: `cargo test --lib harness_catalog`. Then, from the worktree root, `npm run check:docs`.
