---
name: add-setting
description: Add or change a user setting or preference. Use when editing AppPreferences, the settings UI, the resolver cascade, or a launch configuration.
---

# Add a setting

Before raw Cargo commands in this recipe, set `CARGO_TARGET_DIR` to a private
absolute path under this worktree, such as `<worktree>/.tmp/cargo-focused`.
Restore the previous environment after focused checks. Final verification uses
`npm run verify` and its stamped Rust runner; see
[worktree setup](../../../docs/agents/development-harness.md#worktree-setup).

`AppPreferences` in `src-tauri/src/preferences/model.rs` is the wire struct. Import `src/types/generated/AppPreferences.ts`. Do not declare a parallel TypeScript interface.

1. Add the field on `AppPreferences` with a serde default so an existing preferences file still loads. A JSON shape change goes through `src-tauri/src/preferences/migrations.rs`. Load and save stay in `src-tauri/src/preferences/storage.rs`, off the async worker pool. Write the setting with `preferences::update` or `PreferencesStore::try_update`, and do any validation that reads preferences before the call.
2. A value that changes how an agent spawns is resolved in `src-tauri/src/preferences/resolver/cascade.rs` (explicit, then mesh, then application). The spawn path and `get_resolved_harness_view` both use that cascade. Do not re-derive the order in a command or a React component.
3. A per-harness launch default (model, effort, extra arguments, permission mode) belongs in `src-tauri/src/preferences/launch_configurations.rs`, not a one-off field on the modal.
4. Put the control in the existing pane under `src/components/AppSettings`: `GeneralPane.tsx`, `ProvidersPane.tsx`, `HarnessesPane.tsx`, `AutopilotPane.tsx` (Circuit limits), `PromptsPane.tsx` (spawn prompts) or `RemoteAccessPane.tsx`, all in `src/components/AppSettings`. Colours come from `src/App.css`. Do not hardcode a colour.
5. Document the default, what it changes, and how to undo it in `docs/user-guide.md`.
6. A per-Mesh setting (a `meshes` column) must be classified in `MESH_COLUMNS` in `src-tauri/src/services/mesh_setup/catalog.rs`. Choose `Proposable` when an agent that inspects the repository could recommend a value, and add its `SettingSpec`, `parse` arm and `SettingsWriter` arm. Choose `Context` when the setup agent should only see it, and `Private` otherwise. `every_mesh_column_is_classified_for_the_setup_agent` fails until you do. See [ADR 0076](../../../docs/adr/0076-mesh-setup-scoped-mcp-token.md).

When the wire struct changes, run `cargo test` from `src-tauri/` and commit `src/types/generated`.

From `src-tauri/`: `cargo test --lib preferences`. For a visible control, also run the unit test that renders the pane you edited (`npx vitest run <file>` from the worktree root, with `NODE_ENV=test`).
