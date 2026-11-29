// harness-check.mjs — the scoped check every harness can run.
//
// `npm run verify` is the completion gate and stays the full plan. This module
// is the fast, harness-independent sibling: it maps the changed files to the
// checks that can actually exercise them, so a Codex (or any non-Claude) session
// gets real behavioural and Rust coverage from the diff instead of running
// focused commands by hand. See docs/agents/development-harness.md.
//
// It is deliberately advisory. A scoped check that passes is not completion
// evidence; `npm run verify` still runs the full plan (issue #2221).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { categorisePath } from './ci/changed-scope.mjs';

const RUST_SRC = 'src-tauri/src/';

// Lintable source that ESLint actually checks. Generated bindings are produced
// by `cargo test` and fixtures must keep violating the hooks rules, so neither
// is linted here.
export function lintablePaths(paths, exists = () => true) {
  return paths.filter(path =>
    /^(?:src|tests|scripts)\/.+\.(?:tsx?|m?js)$/.test(path) &&
    !path.startsWith('src/types/generated/') &&
    !path.startsWith('tests/lint-fixtures/') &&
    exists(path));
}

// The fast gates the Claude PostToolUse hook already runs. The hook and
// `harness -- check` share this table so the two cannot drift apart.
export function fastGates(paths, { exists = () => true } = {}) {
  const gates = [{ id: 'fast-agent-rules', command: ['node', 'scripts/check-agent-diff.mjs', '--base', '$BASE'], minutes: 1 }];
  const lintable = lintablePaths(paths, exists);
  if (lintable.length) gates.push({ id: 'fast-lint', command: ['node', 'node_modules/eslint/bin/eslint.js', '--max-warnings', '0', ...lintable], minutes: 2 });
  if (paths.some(path => /^src\/.+\.tsx?$/.test(path))) gates.push({ id: 'fast-types', command: ['node', 'node_modules/typescript/bin/tsc', '--noEmit'], minutes: 2 });
  return gates;
}

// The trees Vitest actually runs over: the sources under test, the suites
// themselves, the shared setup file, the brand assets a test reads, and the
// build config. `categorisePath` calls every `tests/` path 'frontend', so using
// it here started Vitest for `tests/agent-infra/**`, `tests/e2e/**` and
// `tests/lint-fixtures/**` and then selected nothing — the scoped check burned a
// dependency-graph walk to execute zero tests (review of PR #2232). Generated
// wire types live under `src/types/generated/`, so `src/` already covers them.
const FRONTEND_TEST_ROOTS = [
  'src/',
  'mobile/',
  'public/',
  'tests/unit/',
  'tests/integration/',
  'tests/setup/',
  'docs/brand/',
  'vitest.config.ts',
  'vite.config.ts',
];

// Whether a frontend test could plausibly be affected. Deliberately narrower
// than `categorisePath`, which also sends an unknown path to both product
// layers: this check is a fast loop, and starting Vitest for a diff that no
// frontend test imports only costs a dependency-graph walk. Such a change stays
// the full plan's business.
export function frontendInScope(paths) {
  return paths.some(path => FRONTEND_TEST_ROOTS.some(root => path.startsWith(root)));
}

// Rust test modules attached to another file with `#[path = "..."]` (issue
// #2221). A plain path walk maps `src/git/mesh_health_tests.rs` to
// `git::mesh_health_tests`, but the module is declared inside `git/health.rs`,
// so its tests run under `git::health::mesh_health_tests` and the naive filter
// would match nothing. Each entry maps the included file to the module path
// that actually owns it.
//
// Both the agent-infra test and the `rust-paths` gate call
// `pathIncludeDrift` below, so a new `#[path]` fails the gate that runs on the
// Rust diff itself, not only the one CI happens to run (review of PR #2232).
export const RUST_PATH_INCLUDES = {
  'src-tauri/src/coordinator/node_digest_tests.rs': 'coordinator::node_digest::node_digest_tests',
  // The HTTP auth layer's suite moved to a sibling file (issue #589): the
  // module keeps the name `tests`, so every test path is unchanged.
  'src-tauri/src/http/auth_tests.rs': 'http::auth::tests',
  'src-tauri/src/http/routes/attention/normalizers/devin_tests.rs': 'http::routes::attention::normalizers::devin::tests',
  'src-tauri/src/http/routes/session_tests.rs': 'http::routes::session::tests',
  'src-tauri/src/services/device_session_expiry_tests.rs': 'services::device_session_expiry::tests',
  'src-tauri/src/commands/build_run_tests.rs': 'commands::build_run::tests',
  // The opt-in DevTools port (issue #2836): the resolution rules and the
  // command that reports them live in their own modules.
  'src-tauri/src/diagnostics/cdp_tests.rs': 'diagnostics::cdp::tests',
  'src-tauri/src/diagnostics/heartbeat_tests.rs': 'diagnostics::heartbeat::heartbeat_tests',
  'src-tauri/src/commands/devtools_tests.rs': 'commands::devtools::tests',
  'src-tauri/src/commands/diagnostics_recovery_tests.rs': 'commands::diagnostics::recovery_tests',
  'src-tauri/src/pty/output_window_tests.rs': 'pty::output_window::tests',
  'src-tauri/src/pty/sink_tests.rs': 'pty::sink::tests',
  'src-tauri/src/agent/launch_tests.rs': 'agent::launch::tests',
  'src-tauri/src/agent/model_catalog_tests.rs': 'agent::model_catalog::tests',
  // The owner keeps its inline `mod tests` for the cases that already live
  // there, so the new sibling takes its own module name.
  'src-tauri/src/agent/managed_config_replace_tests.rs': 'agent::managed_config::replace_tests',
  'src-tauri/src/agent/provider/adapters/anthropic_tests.rs': 'agent::provider::adapters::anthropic::tests',
  'src-tauri/src/agent/provider/adapters/commandcode_tests.rs': 'agent::provider::adapters::commandcode::tests',
  'src-tauri/src/agent/provider/adapters/cursor_tests.rs': 'agent::provider::adapters::cursor::tests',
  'src-tauri/src/agent/provider/adapters/dsh_tests.rs': 'agent::provider::adapters::dsh::tests',
  'src-tauri/src/agent/provider/adapters/devin_tests.rs': 'agent::provider::adapters::devin::tests',
  'src-tauri/src/agent/provider/adapters/kimi_tests.rs': 'agent::provider::adapters::kimi::tests',
  'src-tauri/src/agent/provider/adapters/muse_tests.rs': 'agent::provider::adapters::muse::tests',
  'src-tauri/src/agent/provider/adapters/terminal_tests.rs': 'agent::provider::adapters::terminal::tests',
  'src-tauri/src/models/models_tests.rs': 'models::tests',

  'src-tauri/src/db/mesh_properties_tests.rs': 'db::mesh_properties::tests',
  'src-tauri/src/diff/engine_tests.rs': 'diff::engine::tests',
  'src-tauri/src/diff/highlight_tests.rs': 'diff::highlight::tests',
  'src-tauri/src/diff/cancel_tests.rs': 'diff::cancel::tests',
  'src-tauri/src/services/usage/adapters/anthropic/anthropic_tests.rs': 'services::usage::adapters::anthropic::tests',
  'src-tauri/src/services/usage/adapters/anthropic/parse_tests.rs': 'services::usage::adapters::anthropic::parse::tests',
  'src-tauri/src/services/interruption_recovery_tests.rs': 'services::interruption_recovery::tests',
  'src-tauri/src/services/transcript_reader/interruption_tests.rs': 'services::transcript_reader::interruption::tests',
  'src-tauri/src/services/transcript_reader/readers/codex_failure_tests.rs': 'services::transcript_reader::readers::codex::failure_tests',
  'src-tauri/src/services/transcript_reader/readers/codex_location_tests.rs': 'services::transcript_reader::readers::codex::location_cache_tests',
  'src-tauri/src/commands/agent_spawn_menu_tests.rs': 'commands::agent::spawn_menu_tests',
  'src-tauri/src/circuit/lineage_tests.rs': 'circuit::lineage::tests',
  'src-tauri/src/db/circuit/overview_tests.rs': 'db::circuit::overview::tests',
  'src-tauri/src/circuit/evaluator_tests.rs': 'circuit::evaluator::tests',
  'src-tauri/src/db/circuit/recovery_tests.rs': 'db::circuit::recovery::tests',
  'src-tauri/src/db/circuit/review_rounds_tests.rs': 'db::circuit::review_rounds::tests',
  'src-tauri/src/agent/opencode_detection_tests.rs': 'agent::detection::opencode_detection_tests',
  'src-tauri/src/agent/provider/adapters/opencode2_tests.rs': 'agent::provider::adapters::opencode2::tests',
  'src-tauri/src/agent/provider/adapters/opencode_version_tests.rs': 'agent::provider::adapters::opencode_version::tests',
  'src-tauri/src/services/transcript_reader/readers/opencode2_tests.rs': 'services::transcript_reader::readers::opencode2::tests',
  'src-tauri/src/git/trust_tests.rs': 'git::trust::tests',
  'src-tauri/src/db/circuit/review_configuration_tests.rs': 'db::circuit::review_configuration::tests',
  'src-tauri/src/db/circuit/context_store_tests.rs': 'db::circuit::context_store::tests',
  'src-tauri/src/agent/terminal_input.rs': 'agent::process::terminal_input',
  'src-tauri/src/agent/process_tests.rs': 'agent::process::tests',
  'src-tauri/src/agent/provider_menu_tests.rs': 'agent::provider_menu::tests',
  'src-tauri/src/agent/spawn_environment_tests.rs': 'agent::spawn_environment::tests',
  'src-tauri/src/agent/attention_hooks_tests.rs': 'agent::attention_hooks::tests',
  'src-tauri/src/agent/harness_catalog_tests.rs': 'agent::harness_catalog::tests',
  'src-tauri/src/agent/provider/adapters/codex_tests.rs': 'agent::provider::adapters::codex::tests',
  'src-tauri/src/agent/provider/adapters/freebuff_tests.rs': 'agent::provider::adapters::freebuff::tests',
  'src-tauri/src/agent/provider/adapters/grok_tests.rs': 'agent::provider::adapters::grok::provisioning_tests',
  'src-tauri/src/agent/provider/adapters/mcode_tests.rs': 'agent::provider::adapters::mcode::tests',
  'src-tauri/src/agent/provider/adapters/perch_tests.rs': 'agent::provider::adapters::perch::tests',
  'src-tauri/src/circuit/compatibility_tests.rs': 'circuit::compatibility::tests',
  'src-tauri/src/agent/prompt_delivery_tests.rs': 'agent::prompt_delivery::tests',
  'src-tauri/src/agent/prompt_delivery/prefill_tests.rs': 'agent::prompt_delivery::prefill_tests',
  'src-tauri/src/agent/prompt_delivery/operation_tests.rs': 'agent::prompt_delivery::operation_tests',
  // The installed-harness smoke is opt-in; scoped checks also run executable
  // operation coverage instead of selecting an ignored-only test module.
  'src-tauri/src/agent/prompt_delivery/conpty_tests.rs': 'agent::prompt_delivery',
  'src-tauri/src/circuit/observation_tests.rs': 'circuit::observation::owned_work_tests',
  'src-tauri/src/circuit/vocabulary_tests.rs': 'circuit::vocabulary::tests',
  'src-tauri/src/commands/git_status_bench.rs': 'commands::git_tests',
  'src-tauri/src/commands/git_status_counts_tests.rs': 'commands::git_tests::status_counts',
  'src-tauri/src/db/circuit/evidence_tests.rs': 'db::circuit::evidence::tests',
  'src-tauri/src/db/circuit/history_compaction_tests.rs': 'db::circuit::history_compaction::tests',
  'src-tauri/src/db/circuit/evidence/prompt_delivery_tests.rs': 'db::circuit::evidence::prompt_delivery::tests',
  'src-tauri/src/services/circuit_prompt_tests.rs': 'services::circuit_prompt::tests',
  'src-tauri/src/services/circuit_triggers_interval_tests.rs': 'services::circuit_triggers::interval_tests',
  'src-tauri/src/git/branches_tests.rs': 'git::branches::tests',
  'src-tauri/src/git/diff_tests.rs': 'git::diff::tests',
  'src-tauri/src/git/fetch_origin_tests.rs': 'git::sync::fetch_origin_tests',
  'src-tauri/src/git/fetch_failure_tests.rs': 'git::fetch_failure::tests',
  'src-tauri/src/git/fetch_freshness_tests.rs': 'git::fetch_freshness::tests',
  'src-tauri/src/git/index_tests.rs': 'git::index::tests',
  'src-tauri/src/git/mesh_health_tests.rs': 'git::health::mesh_health_tests',
  'src-tauri/src/git/remote_tests.rs': 'git::remote::tests',
  'src-tauri/src/git/sha_tests.rs': 'git::sha::tests',
  'src-tauri/src/git/state_tests.rs': 'git::state::tests',
  'src-tauri/src/git/sync_lock_tests.rs': 'git::sync_lock::tests',
  'src-tauri/src/git/tree_tests.rs': 'git::tree::tests',
  'src-tauri/src/git/worktree/provision_tests.rs': 'git::worktree::provision::tests',
  'src-tauri/src/git/worktree/warm_tests.rs': 'git::worktree::warm::tests',
  'src-tauri/src/git/worktree/worktree_tests.rs': 'git::worktree::tests',
  'src-tauri/src/commands/file_tree_tests.rs': 'commands::file_tree::file_tree_tests',
  'src-tauri/src/commands/prune_tests.rs': 'commands::prune::prune_tests',
  'src-tauri/src/http/ws_tests.rs': 'http::ws::tests',
  'src-tauri/src/http/events_tests.rs': 'http::events::tests',
  'src-tauri/src/http/read_status_tests.rs': 'http::read_status::tests',
  'src-tauri/src/http/mobile_wire_tests.rs': 'http::mobile_wire::tests',
  'src-tauri/src/http/router_tests.rs': 'http::router::tests',
  'src-tauri/src/http/routes/providers_tests.rs': 'http::routes::providers::usage_tests',
  'src-tauri/src/http/routes/issues_tests.rs': 'http::routes::issues::tests',
  'src-tauri/src/http/routes/pr_tests.rs': 'http::routes::pr::tests',
  'src-tauri/src/http/routes/circuit_tests.rs': 'http::routes::circuit::tests',
  'src-tauri/src/http/routes/nodes_close_tests.rs': 'http::routes::nodes::close_tests',
  'src-tauri/src/http/routes/nodes_glance_tests.rs': 'http::routes::nodes::glance_tests',
  'src-tauri/src/preferences/custom_providers_tests.rs': 'preferences::custom_providers::tests',
  'src-tauri/src/preferences/launch_catalog_tests.rs': 'preferences::launch_catalog::tests',
  'src-tauri/src/preferences/launch_configurations_tests.rs': 'preferences::launch_configurations::tests',
  'src-tauri/src/preferences/spawn_configurations_tests.rs': 'preferences::spawn_configurations::tests',
  'src-tauri/src/preferences/resolver/accounts_tests.rs': 'preferences::resolver::accounts::tests',
  'src-tauri/src/preferences/resolver/cascade_tests.rs': 'preferences::resolver::cascade::tests',
  'src-tauri/src/preferences/resolver/catalog_tests.rs': 'preferences::resolver::catalog::tests',
  'src-tauri/src/preferences/resolver/harness_tests.rs': 'preferences::resolver::harness::tests',
  'src-tauri/src/preferences/resolver/pairings_tests.rs': 'preferences::resolver::pairings::tests',
  'src-tauri/src/preferences/resolver/snapshot_tests.rs': 'preferences::resolver::snapshot::tests',
  'src-tauri/src/services/mcode_session_tests.rs': 'services::mcode_session::tests',
  'src-tauri/src/services/freebuff_usage_tests.rs': 'services::freebuff_usage::tests',
  'src-tauri/src/services/freebuff_daily_tests.rs': 'services::freebuff_usage::daily_tests',
  'src-tauri/src/services/agent_node_tests.rs': 'services::agent_node::tests',
  'src-tauri/src/services/agent_node_discovery_tests.rs': 'services::agent_node_discovery::tests',
  'src-tauri/src/services/circuit_worker/dispatch_tests.rs': 'services::circuit_worker::dispatch::tests',
  'src-tauri/src/services/circuit_worker/native_hooks_tests.rs': 'services::circuit_worker::native_hooks::tests',
  'src-tauri/src/services/circuit_worker/native_pull_tests.rs': 'services::circuit_worker::native_pull::tests',
  'src-tauri/src/services/circuit_worker/result_handoff_tests.rs': 'services::circuit_worker::result_handoff::tests',
  // The typed wake channel's own suite (issue #2831). `wake.rs` declares it,
  // so the tests run under the module that declares them.
  'src-tauri/src/services/circuit_worker/wake_tests.rs': 'services::circuit_worker::wake::tests',
  'src-tauri/src/services/legacy_retirement/retirement_crash_tests.rs': 'services::legacy_retirement::retirement_crash_tests',
  'src-tauri/src/services/pool_worker_tests.rs': 'services::pool_worker::tests',
  'src-tauri/src/services/transcript_reader/report_snapshot_tests.rs': 'services::transcript_reader::report_snapshot::tests',
  'src-tauri/src/services/transcript_reader/glance_read_tests.rs': 'services::transcript_reader::glance_read_tests',
  'src-tauri/src/services/transcript_reader/glance_tests.rs': 'services::transcript_reader::glance::tests',
  'src-tauri/src/services/node_glance_tests.rs': 'services::node_glance::tests',
  'src-tauri/src/services/warm_pool_tests.rs': 'services::warm_pool::tests',
  'src-tauri/src/services/warm_pool_backoff_tests.rs': 'services::warm_pool_backoff::tests',
  'src-tauri/src/services/mesh_folder_tests.rs': 'services::mesh_folder::tests',
  'src-tauri/src/commands/usage_tests.rs': 'commands::usage::tests',
  'src-tauri/src/services/usage/adapter_tests.rs': 'services::usage::adapter::tests',
  'src-tauri/src/services/usage/outcome_tests.rs': 'services::usage::outcome::tests',
  'src-tauri/src/services/usage/adapters/agy_tests.rs': 'services::usage::adapters::agy::tests',
  'src-tauri/src/services/usage/adapters/commandcode_tests.rs': 'services::usage::adapters::commandcode::tests',
  'src-tauri/src/services/usage/adapters/devin_tests.rs': 'services::usage::adapters::devin::tests',
  'src-tauri/src/services/usage/adapters/grok_tests.rs': 'services::usage::adapters::grok::tests',
  'src-tauri/src/services/usage/adapters/minimax_tests.rs': 'services::usage::adapters::minimax::tests',
  'src-tauri/src/services/transcript_reader/readers/opencode_tests.rs': 'services::transcript_reader::readers::opencode::opencode_tests',
  'src-tauri/src/services/transcript_reader/mod_tests.rs': 'services::transcript_reader::tests',
  'src-tauri/src/services/usage/adapters/opencode_tests.rs': 'services::usage::adapters::opencode::tests',
  'src-tauri/src/services/usage/adapters/perch_tests.rs': 'services::usage::adapters::perch::tests',
  'src-tauri/src/services/provider_verification_tests.rs': 'services::provider_verification::tests',
  'src-tauri/src/agent/launch_routing_tests.rs': 'agent::launch_routing::launch_routing_tests',
  'src-tauri/src/agent/launch_routing_cache_tests.rs': 'agent::launch_routing::routing_cache_tests',
  'src-tauri/src/services/codex_session_login_tests.rs': 'services::codex_session::login_tests',
  'src-tauri/src/commands/agent_node_login_tests.rs': 'commands::agent_node::login_tests',
  'src-tauri/src/commands/harness_logins_tests.rs': 'commands::harness_logins::tests',
  'src-tauri/src/preferences/harness_logins_tests.rs': 'preferences::harness_logins::tests',
  'src-tauri/src/services/harness_logins_tests.rs': 'services::harness_logins::tests',
  'src-tauri/src/services/usage/logins_tests.rs': 'services::usage::logins::tests',
  'src-tauri/src/commands/preferences_tests.rs': 'commands::preferences::preferences_tests',
  // The webview user-data folder (issue #2469). The sibling is included by
  // `startup/webview_data.rs`, so the tests run under
  // `startup::webview_data::tests`, not under a module named after the file.
  'src-tauri/src/startup/webview_data_tests.rs': 'startup::webview_data::tests',
  // The Circuit control module (issue #2673). The command adapter's suite and
  // the control module's suites are `#[path]`-included siblings, so their
  // tests run under the module that declares them.
  'src-tauri/src/commands/circuit_tests.rs': 'commands::circuit::tests',
  'src-tauri/src/services/circuit_control/control_tests.rs': 'services::circuit_control::tests',
  'src-tauri/src/services/circuit_control/cancellation_tests.rs': 'services::circuit_control::cancellation::tests',
  // The kill seam's own regression (issue #2220) is a `#[path]`-included
  // sibling of `process_util.rs`, so its tests run under the module that
  // declares it rather than under a module named after the file.
  'src-tauri/src/process_util_tests.rs': 'process_util::process_util_tests',
  // The renderer diagnostics sink's suite (issue #2833). `renderer.rs`
  // declares it with `#[path]`, so its tests run under the module that
  // declares them, not under a module named after the file.
  'src-tauri/src/diagnostics/renderer_tests.rs': 'diagnostics::renderer::renderer_tests',
  'src-tauri/src/services/devin_session_tests.rs': 'services::devin_session::tests',
  'src-tauri/src/env/environment_tests.rs': 'env::environment::environment_tests',
  'src-tauri/src/http/request_tests.rs': 'http::request::request_tests',
};

// A Rust production file whose tests live in a sibling `<stem>_tests` module
// that the PARENT declares (`mod y_tests;`) rather than the file itself
// including (`#[path = "y_tests.rs"] mod tests;`).
//
// The path walk maps the production file to its own module, and that module
// holds no tests — a scoped `cargo test --lib` filter for it selects zero,
// which the strict zero-test rule reports as a failure that carries no
// information about the code. These entries point the filter at the module
// that holds the file's tests. A file that keeps BOTH an inline `mod tests`
// and a sibling keeps its own module, so its inline tests still run.
//
// `RUST_PATH_INCLUDES` covers the `#[path]` half of the same problem; the
// two tables cover different shapes, because a `#[path]`-included
// sibling is registered in that table and keeps its owner's filter.
//
// The entries below have the shape "the parent declares `mod <stem>_tests;`
// and the production file is that module's same-stem submodule". A production
// file that carries test items of its own needs no entry: a filter on its own
// module already selects them, and redirecting it would skip them.
//
// A file whose tests live in a suite that covers a whole subtree takes the
// same shape with a wider target: the parent declares one `mod <area>_tests;`
// for the area, and the production files under it share that suite. The entry
// names the suite, so a scoped filter still selects the tests that cover the
// file.
export const RUST_SIBLING_TESTS = {
  'src-tauri/src/agent/spawn/command.rs': 'agent::spawn::command_tests',
  'src-tauri/src/agent/spawn/orchestrator.rs': 'agent::spawn::orchestrator_tests',
  'src-tauri/src/agent/spawn/preflight.rs': 'agent::spawn::preflight_tests',
  'src-tauri/src/agent/spawn/prepare.rs': 'agent::spawn::prepare_tests',
  'src-tauri/src/agent/spawn/provision.rs': 'agent::spawn::provision_tests',
  'src-tauri/src/agent/spawn/reader.rs': 'agent::spawn::reader_tests',
  'src-tauri/src/agent/spawn/streams.rs': 'agent::spawn::streams_tests',
  'src-tauri/src/db/circuit/operator_push.rs': 'db::circuit::operator_push_tests',
  // The queue and the recovery path carry no tests of their own: the circuit
  // suite the crate root declares covers them.
  'src-tauri/src/db/circuit/queue.rs': 'db::circuit_tests',
  'src-tauri/src/db/circuit/recovery.rs': 'db',
  'src-tauri/src/db/create_operation.rs': 'db::create_operation_tests',
  'src-tauri/src/db/mesh.rs': 'db::mesh_tests',
  'src-tauri/src/db/warm_pool.rs': 'db::warm_pool_tests',
  // The startup reconcile pass is covered by the worker test suite the parent
  // declares (`tests/lineage_recovery.rs`).
  'src-tauri/src/services/circuit_worker/restart.rs': 'services::circuit_worker::tests',
  'src-tauri/src/services/circuit_worker/admission.rs': 'services::circuit_worker::tests',
  // Report admission is covered by the worker suite (`tests/review_reports.rs`,
  // `tests/result_handoff.rs`) the parent declares.
  'src-tauri/src/services/circuit_worker/readiness.rs': 'services::circuit_worker::tests',
  'src-tauri/src/services/github/pagination.rs': 'services::github::pagination_tests',
  // The preferences production files carry no tests of their own: the suites
  // the `preferences::tests` parent declares cover them.
  'src-tauri/src/preferences/secrets.rs': 'preferences::tests::secrets_tests',
  'src-tauri/src/preferences/storage.rs': 'preferences::tests::storage_tests',
  'src-tauri/src/preferences/store.rs': 'preferences::tests::store_tests',
  // The Circuit control module (issue #2673) keeps its contract tests in the
  // suite the module root declares, so an edit to a private child still runs
  // that suite rather than a filter that selects nothing.
  'src-tauri/src/services/circuit_control/mod.rs': 'services::circuit_control',
  'src-tauri/src/services/circuit_control/catalog.rs': 'services::circuit_control',
  'src-tauri/src/services/circuit_control/operator.rs': 'services::circuit_control',
  'src-tauri/src/services/circuit_control/review.rs': 'services::circuit_control',
  'src-tauri/src/services/circuit_control/cancellation.rs': 'services::circuit_control',
};

// Private implementations keep their contract tests at the owning facade.
// Map them explicitly so editing an extracted child still executes that suite.
export const RUST_IMPLEMENTATION_TESTS = {
  'src-tauri/src/agent/prompt_delivery/observation.rs': 'agent::prompt_delivery',
  'src-tauri/src/agent/spawn/startup_prompt.rs': 'agent::prompt_delivery',
  'src-tauri/src/agent/provider/adapters/opencode2/config.rs': 'agent::provider::adapters::opencode2',
  'src-tauri/src/agent/process/input.rs': 'agent::process',
  'src-tauri/src/agent/process/registry.rs': 'agent::process',
  'src-tauri/src/agent/process/commands.rs': 'agent::process',
  'src-tauri/src/agent/provider/adapters/codex/hooks.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/install_cache.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/install_probe.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/profiles.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/runtime_files.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/trust.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/services/agent_node/create.rs': 'services::agent_node',
  'src-tauri/src/services/agent_node/discovery.rs': 'services::agent_node',
  'src-tauri/src/services/agent_node/cleanup.rs': 'services::agent_node',
  'src-tauri/src/services/agent_node/lifecycle.rs': 'services::agent_node',
  'src-tauri/src/git/worktree/create.rs': 'git::worktree',
  'src-tauri/src/git/worktree/include.rs': 'git::worktree',
  'src-tauri/src/git/worktree/maintenance.rs': 'git::worktree',
  'src-tauri/src/git/worktree/remove.rs': 'git::worktree',
  'src-tauri/src/git/worktree/safety.rs': 'git::worktree',
  'src-tauri/src/db/circuit/evidence/read_view.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/native_hooks.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/outcome.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/waits.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/transition.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/effects.rs': 'db::circuit::evidence',
  // The GitHub service files carry no tests of their own: the suite the
  // `services::github` module root declares (`pr_tests`) covers them, and
  // it moved here from `commands::pr` with the functions it exercises
  // (issue #2236).
  'src-tauri/src/services/github/feeds.rs': 'services::github::pr_tests',
  'src-tauri/src/services/github/pr_workflow.rs': 'services::github::pr_tests',
  'src-tauri/src/services/github/repository.rs': 'services::github::pr_tests',
  // The committed schema snapshot. It is not Rust, so the path filter cannot
  // scope it, and without an entry the scoped check falls back to the whole
  // lib suite. The test that owns it is the seam test.
  'src-tauri/src/db/schema_dump.txt': 'db::seam_tests',
};

// Every `#[path = "..."]` module in the crate, as repo-relative paths. Entries
// in RUST_PATH_INCLUDES that no declaration backs are drift too: they would mask
// a file that stops being included.
export function pathIncludeDrift(root) {
  const declared = new Set();
  for (const file of execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', RUST_SRC], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n')) {
    if (!file.endsWith('.rs')) continue;
    const source = readFileSync(join(root, file), 'utf8');
    for (const match of source.matchAll(/#\[path\s*=\s*"([^"]+)"\]/g)) {
      declared.add(join(file.replace(/\/[^/]+$/, ''), match[1]).replaceAll('\\', '/'));
    }
  }
  const missing = [...declared].filter(file => !RUST_PATH_INCLUDES[file]).sort();
  const stale = Object.keys(RUST_PATH_INCLUDES).filter(file => !declared.has(file)).sort();
  return { missing, stale };
}

// The `cargo test --lib` module prefix a changed Rust path belongs to, or null
// when no module filter can scope it (crate root, manifests, build script,
// integration tests, or anything outside `src-tauri/src`).
export function rustModule(path) {
  if (RUST_PATH_INCLUDES[path]) return RUST_PATH_INCLUDES[path];
  if (RUST_SIBLING_TESTS[path]) return RUST_SIBLING_TESTS[path];
  if (RUST_IMPLEMENTATION_TESTS[path]) return RUST_IMPLEMENTATION_TESTS[path];
  if (path.startsWith('src-tauri/src/services/circuit_worker/tests/') && path.endsWith('.rs')) {
    return 'services::circuit_worker::tests';
  }
  if (!path.startsWith(RUST_SRC)) return null;
  const rest = path.slice(RUST_SRC.length);
  // The crate root and the binary entry can reach every module.
  if (rest === 'lib.rs' || rest === 'main.rs' || !rest.endsWith('.rs')) return null;
  const parts = rest.slice(0, -'.rs'.length).split('/');
  if (parts[parts.length - 1] === 'mod') parts.pop();
  return parts.length ? parts.join('::') : null;
}

// Split changed paths into the Rust modules a `--lib` filter can select, and
// the ones it cannot: the crate root, a manifest, the build script, or an
// integration-test binary, which `cargo test --lib` does not run.
//
// A path the diff DELETED is skipped: the file is gone, so the module it
// named is gone with it and no test can live under it any more. A file that
// moved is a deletion plus an addition, and the addition carries the filter
// for the module's new home — without this, each move would ask Cargo for
// tests under a module that has been deleted, and a filter that matches
// no test is reported as a failure rather than as the no-op it is.
export function rustScope(paths, { exists = () => true } = {}) {
  const modules = new Set();
  const unscoped = [];
  for (const path of paths) {
    // `categorisePath` resolves everything under src-tauri/ (and the manifests
    // beside it) to 'rust', so that is the whole Rust surface here.
    if (categorisePath(path) !== 'rust') continue;
    if (!exists(path)) continue;
    const module = rustModule(path);
    if (module) modules.add(module);
    else unscoped.push(path);
  }
  return {
    modules: [...modules].sort(),
    // Any Rust path that no module filter can select — the crate root, a
    // manifest, the build script, an integration test — can change anything the
    // lib suite covers, so it never narrows to a module filter.
    whole: unscoped.length > 0,
    unscoped: unscoped.sort(),
  };
}

// Every scoped check for a diff, in run order. `$BASE` is substituted by the
// gate runner, so the plan stays a pure function of the changed paths. These
// gates declare no `ignores`: that list exists to key a cached PASS in
// `verify`, and `check` re-runs everything it plans, so the field would be inert.
// `vitest --changed` selects by what the diff touches, so an unrelated change
// legitimately matches nothing: `--passWithNoTests` lets the process succeed and
// `emptyOk` lets the classifier report that honestly instead of as a failure. The
// executed count is still printed, and zero executed tests is not evidence. The
// Rust module checks deliberately keep the strict zero-test rule — a filter that
// matched nothing there usually means the module mapping is wrong.
export function planChecks(paths, { exists = () => true } = {}) {
  const checks = fastGates(paths, { exists });
  if (frontendInScope(paths)) {
    checks.push({ id: 'check-frontend-tests', command: ['node', 'node_modules/vitest/vitest.mjs', 'run', '--changed', '$BASE', '--passWithNoTests'], tests: 'vitest', minutes: 10, emptyOk: true });
  }
  // agent-tests owns the #[path] drift guard but is skipped for a Rust-only
  // diff, which is exactly when a new #[path] is added. This runs the same
  // check on the Rust source the diff actually touches.
  if (paths.some(path => path.startsWith(RUST_SRC) && path.endsWith('.rs'))) {
    checks.push({ id: 'check-rust-paths', command: ['node', 'scripts/harness.mjs', 'gate', 'rust-paths'], minutes: 2 });
  }
  const rust = rustScope(paths, { exists });
  if (rust.whole) {
    checks.push({ id: 'check-rust-tests', command: ['cargo', 'test', '--lib'], cwd: 'src-tauri', rust: true, tests: 'rust', minutes: 30 });
  } else {
    rust.modules.forEach((module, index) => {
      checks.push({ id: `check-rust-${index + 1}`, command: ['cargo', 'test', '--lib', `${module}::`], cwd: 'src-tauri', rust: true, tests: 'rust', minutes: 30, module });
    });
  }
  return { checks, rust };
}
