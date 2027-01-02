import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { CircuitWithRuns } from '../../src/types/generated/CircuitWithRuns';
import type { CircuitQueueEntry } from '../../src/types/generated/CircuitQueueEntry';
import type { CircuitProbeSnapshot } from '../../src/types/generated/CircuitProbeSnapshot';
import type { ProviderInfo } from '../../src/types/generated/ProviderInfo';
import type { CircuitAgentOwnership } from '../../src/types/generated/CircuitAgentOwnership';
import type { SemanticTurnPayload } from '../../src/types/generated/SemanticTurnPayload';
import type { GitBranchStatus } from '../../src/types/generated/GitBranchStatus';
import type { GitSummary } from '../../src/types/generated/GitSummary';
import type { AppPreferences } from '../../src/types/generated/AppPreferences';
import type { ProviderAccount } from '../../src/types/generated/ProviderAccount';
import type { NetworkStatus } from '../../src/types/generated/NetworkStatus';
import type { ProbeSpawnPromptDefaults } from '../../src/types/generated/ProbeSpawnPromptDefaults';
import type { PreferencesHealth } from '../../src/types/generated/PreferencesHealth';
import type { ProviderPairing } from '../../src/types/generated/ProviderPairing';
import type { PairingVerification } from '../../src/types/generated/PairingVerification';
import type { CoordinatorStatus } from '../../src/types/generated/CoordinatorStatus';
import type { DeviceSession } from '../../src/types/generated/DeviceSession';
import type { SpawnConfiguration } from '../../src/types/generated/SpawnConfiguration';
import type { HarnessLoginStatus } from '../../src/types/generated/HarnessLoginStatus';
import type { LaunchTarget } from '../../src/types/generated/LaunchTarget';
import type { OpenCodeConsoleStatus } from '../../src/types/generated/OpenCodeConsoleStatus';
import type { OpenPrLookup } from '../../src/types/generated/OpenPrLookup';
import type { MeshSetupReview } from '../../src/types/generated/MeshSetupReview';
import type { ChangedFileList } from '../../src/types/generated/ChangedFileList';
import type { SavedPrompt } from '../../src/types/generated/SavedPrompt';
import type { WorktreeEnvironment } from '../../src/types/generated/WorktreeEnvironment';
import type { ResolvedWorktreeVariable } from '../../src/types/generated/ResolvedWorktreeVariable';
import type { WorktreeEnvironmentSuggestion } from '../../src/types/generated/WorktreeEnvironmentSuggestion';
import type { MachineLoad } from '../../src/types/generated/MachineLoad';
import type { LoadStat } from '../../src/types/generated/LoadStat';
import type { LoadUsage } from '../../src/types/generated/LoadUsage';
import type { MeshTokenUseReport, NodeTokenUse, NodeTokenUseReport } from '../../src/types/generated/ObservedTokenUse';
import type { MeshHealth } from '../../src/types/generated/MeshHealth';
import type { MeshGitStateBatch } from '../../src/types/generated/MeshGitStateBatch';
import type { FileNode } from '../../src/types/generated/FileNode';
import type { AgentHistoryEntry } from '../../src/types/generated/AgentHistoryEntry';
import type { NodeRunRecord } from '../../src/types/generated/NodeRunRecord';
import type { GitHubIssueFeed } from '../../src/types/generated/GitHubIssueFeed';
import type { GitHubPullRequestFeed } from '../../src/types/generated/GitHubPullRequestFeed';
import type { RepoOpenPulls } from '../../src/types/generated/RepoOpenPulls';
import type { GitRepoPruneInfo } from '../../src/types/generated/GitRepoPruneInfo';
import type { ProviderMeters } from '../../src/types/generated/ProviderMeters';
import type { AutopilotCircuit } from '../../src/types/generated/AutopilotCircuit';
import type { CircuitRunDetail } from '../../src/types/generated/CircuitRunDetail';
import type { StateRecoveryInfo } from '../../src/types/generated/StateRecoveryInfo';
import type { StateSnapshot } from '../../src/types/generated/StateSnapshot';
import type { StateIntegrityReport } from '../../src/types/generated/StateIntegrityReport';
import type { PendingWorktreeRemoval } from '../../src/types/generated/PendingWorktreeRemoval';
import type { MeshRow } from '../../src/types/generated/MeshRow';
import type { FleetRollup } from '../../src/types/generated/FleetRollup';
import type { RelayStreamPage } from '../../src/types/generated/RelayStreamPage';
import type { RelayUnread } from '../../src/types/generated/RelayUnread';
import type { MeshOverlapReport } from '../../src/types/generated/MeshOverlapReport';

/** Fresh wire responses for each browser, checked by the root tsc gate. */
export function buildDefaultFixtures() {
  const meshDefaults = {
    layout: 'grid', position: 0, created_at: '1970-01-01T00:00:00Z',
    build_command: null, run_command: null, model: null, effort: null,
    use_worktree: true, worktree_mode: 'perNode', default_provider: null,
    reviewer_provider: null,
    base_ref: 'origin/main', scratchpad: '', sandbox: false,
    pre_spawn_pool_size: 1, color: null, root_build_command: null, root_run_command: null,
    circuit_run_capacity: 2, worktree_directory: null, custom_commands: [], temporary: false, discard_on_close: false,
  };

  const nodeDefaults = {
    env: 'windows' as const, provider: 'anthropic', cli_session_id: null,
    worktree_name: null, use_worktree: true, source_issue: null,
    source_pr: null, head_repo_owner: null, head_repo_clone_url: null,
    source_pr_pinned_sha: null, is_pinned: false, signal_health: null, worktree_path: null, created_at: '1970-01-01T00:00:00Z',
  };

  const meshes = [
    { ...meshDefaults, id: 1, name: 'buildmesh', path: '/home/user/buildmesh', position: 0, color: '#6366f1' },
    { ...meshDefaults, id: 2, name: 'playground', path: '/home/user/playground', position: 1, color: '#10b981' },
  ] satisfies Mesh[];

  const agentNodes = [
    { ...nodeDefaults, id: 1, mesh_id: 1, name: 'fix-terminal-blank', path: '/home/user/buildmesh', branch: 'origin/main', status: 'running', position: 0 },
    { ...nodeDefaults, id: 2, mesh_id: 1, name: 'diff-panel-refactor', path: '/home/user/buildmesh', branch: 'origin/main', status: 'awaiting_input', position: 1 },
    { ...nodeDefaults, id: 3, mesh_id: 2, name: 'scratch', path: '/home/user/playground', branch: 'origin/main', status: 'idle', position: 0 },
  ] satisfies AgentNode[];

  const circuitsWithRuns = [
    {
      circuit: {
        is_preset: false,
        id: 101,
        mesh_id: 1,
        name: 'Issue review loop',
        description: 'Review labelled issues and report the result.',
        enabled: true,
        graph_json: '{"nodes":[],"edges":[]}',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      runs: [
        {
          run: {
            source_agent_node_id: null, attention_dismissed_at: null,
            id: 1001,
            circuit_id: 101,
            mesh_id: 1,
            trigger_identity: 'issue:1468:buildmesh:run',
            state: 'failed',
            context_json: '{}',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:02:00Z',
          },
          steps: [
            {
              id: 1002,
              run_id: 1001,
              node_id: 'reviewer',
              agent_node_id: 2,
              status: 'failed',
              attempt: 1,
              outcome: 'failed',
              error_message: 'The review command exited before producing a result.',
              started_at: '2026-01-01T00:01:00Z',
              completed_at: '2026-01-01T00:02:00Z',
            },
          ],
        },
      ],
    },
  ] satisfies CircuitWithRuns[];

  const circuitQueue = [
    {
      run: {
        source_agent_node_id: null, attention_dismissed_at: null,
        id: 1002,
        circuit_id: 101,
        mesh_id: 1,
        trigger_identity: 'issue:1501:buildmesh:run',
        state: 'pending',
        context_json: '{}',
        created_at: '2026-01-01T00:03:00Z',
        updated_at: '2026-01-01T00:03:00Z',
      },
      circuit_name: 'Issue review loop',
      queue_rank: 1,
    },
    {
      run: {
        source_agent_node_id: null, attention_dismissed_at: null,
        id: 1003,
        circuit_id: 101,
        mesh_id: 1,
        trigger_identity: 'issue:1502:buildmesh:run',
        state: 'pending',
        context_json: '{}',
        created_at: '2026-01-01T00:04:00Z',
        updated_at: '2026-01-01T00:04:00Z',
      },
      circuit_name: 'Issue review loop',
      queue_rank: 2,
    },
  ] satisfies CircuitQueueEntry[];

  const meshHealth = {
    base_ref: 'origin/main', local_base_branch: 'main', current_branch: 'main', current_short_sha: '1234567',
    is_detached: false, is_dirty: false, unpushed_ahead: 0, has_upstream: true,
    is_drifted: false, base_branch_holder: null, pool_fill_failure: null,
  } satisfies MeshHealth;

  const branchStatus = { name: 'main', ahead: 0, behind: 0, short_sha: '1234567' } satisfies GitBranchStatus;

  const providers = [{
    id: 'anthropic', label: 'Claude', color: '#d97757', icon: 'C',
    resumable: true, harness_id: 'anthropic', provider_id: null,
    is_proxied: false, group_key: 'anthropic',
    capabilities: {
      harness_id: 'anthropic', background_inference: null,
      supports_resume: true, auto_resume_on_startup: true,
      requires_attention_hook: true,
      attention_capability: { kind: 'hook', events: ['turn_completed'], launch_mode: 'skip_permissions', trust: null, min_version: null },
      supports_passive_turn_watcher: false, supports_native_turn_pull: false,
      supports_result_file_handoff: true,
      produces_readable_transcript: true, structured_chat: 'projected',
      supports_model_override: true, supports_model_effort_discovery: false, supports_agent: false, supports_effort_override: true,
      supports_extra_args: true, supports_prefill: true, accepts_initial_prompt: true, requires_initial_prompt: false, is_plain_terminal: false,
      effort_control: { kind: 'closed', allowed: ['low', 'medium', 'high'] },
      permission_modes: [], default_permission_mode: null,
      display_modes: [
        { id: 'fullscreen', label: 'Fullscreen (tui: fullscreen)', description: 'Claude Code owns the screen and its own scrolling.' },
        { id: 'inline', label: 'Inline (tui: default)', description: 'Claude Code draws into the terminal scrollback.' },
      ],
      default_display_mode: 'fullscreen',
      available_on: ['windows', 'macos', 'linux'],
    },
  }] satisfies ProviderInfo[];

  return {
    list_meshes: meshes,
    list_agent_nodes: agentNodes,
    list_saved_prompts: [] satisfies SavedPrompt[],
    relay_stream: { messages: [], latestSeq: 0 } satisfies RelayStreamPage,
    relay_unread: { relay: 0, meshes: [] } satisfies RelayUnread,
    relay_mark_read: null,
    relay_rollup: {
      generatedAt: 0,
      needsYou: [],
      stalled: [],
      working: [],
      finished: [],
      active: [],
      idle: meshes.map(mesh => ({ meshId: mesh.id, name: mesh.name, nodes: [], unread: 0 })),
      relayUnread: 0,
    } satisfies FleetRollup,
    get_default_provider: 'anthropic',
    get_mesh_worktree_environment: {
      setup_command: 'npm ci',
      variables: [{ name: 'PORT', value: '{port}' }],
    } satisfies WorktreeEnvironment,
    preview_worktree_variables: [
      { name: 'BUILDMESH_WORKTREE_SLOT', value: '1', built_in: true },
      { name: 'BUILDMESH_WORKTREE_PORT', value: '21000', built_in: true },
      { name: 'PORT', value: '21000', built_in: false },
    ] satisfies ResolvedWorktreeVariable[],
    detect_mesh_worktree_environment: {
      environment: {
        setup_command: 'npm ci',
        variables: [{ name: 'COMPOSE_PROJECT_NAME', value: 'demo-{slot}' }],
      },
      findings: [
        { kind: 'dependencies', file: 'package-lock.json', detail: 'A new worktree has no installed packages.', covered: true },
        { kind: 'fixed_port', file: 'vite.config.ts', detail: 'The dev server uses port 1420 in every checkout.', covered: false },
      ],
      agent_prompt: 'Make vite.config.ts read its port from the PORT environment variable.',
    } satisfies WorktreeEnvironmentSuggestion,
    get_machine_load: machineLoadFixture(),
    get_mesh_token_use: meshTokenUseFixture(),
    get_node_token_use: nodeTokenUseFixture(),
    list_providers: providers,
    list_routing_options: providers,
    list_circuit_agent_ownerships: [] satisfies CircuitAgentOwnership[],
    list_semantic_turns: [] satisfies SemanticTurnPayload[],
    list_circuits_with_runs: circuitsWithRuns,
    list_circuit_queue: circuitQueue,
    count_circuit_run_attention: 1,
    list_circuit_probe: { circuits: circuitsWithRuns, queue: circuitQueue, queue_waits: {} } satisfies CircuitProbeSnapshot,
    list_circuits: circuitsWithRuns.map(row => row.circuit) satisfies AutopilotCircuit[],
    get_circuit: circuitsWithRuns[0].circuit satisfies AutopilotCircuit,
    list_circuit_runs: circuitsWithRuns[0].runs satisfies CircuitRunDetail[],
    list_agent_history: [] satisfies AgentHistoryEntry[],
    get_node_run_record: {
      node_id: 1,
      status: 'running',
      observed_at_ms: 1_796_921_137_000,
      status_since_ms: 1_796_921_130_000,
      session_started_at_ms: 1_796_921_110_000,
      created_at_ms: 1_796_921_000_000,
      change_set: { total: 3, added: 1, modified: 2, deleted: 0 },
      commits: [{ short_sha: 'abc1234', summary: 'Preserve the redirect query string' }],
      commits_truncated: false,
      repository_error: null,
      transcript: {
        prompts: ['Inspect the circuit handoff', 'Open the pull request'],
        commands: [
          { command: 'npm test', kind: 'test', status: 'failed', exit_code: 1 },
          { command: 'npm run build', kind: 'build', status: 'succeeded', exit_code: 0 },
        ],
        final_message: 'The handoff is ready and verified.',
        truncated_prompts: false,
        truncated_commands: false,
      },
      transcript_unavailable: null,
    } satisfies NodeRunRecord,
    list_directory: {
      name: 'buildmesh', path: '/home/user/buildmesh', is_dir: true,
      children: [
        { name: 'src', path: '/home/user/buildmesh/src', is_dir: true, children: [] },
        { name: 'package.json', path: '/home/user/buildmesh/package.json', is_dir: false, children: [] },
      ],
    } satisfies FileNode,
    get_repo_issues: {
      items: [],
      completeness: { returned: 0, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: 0 },
      remote_state: 'github',
    } satisfies GitHubIssueFeed,
    get_repo_labels: [] as string[],
    get_repo_pulls: {
      items: [],
      completeness: { returned: 0, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: 0 },
      remote_state: 'github',
      next_cursor: null,
    } satisfies GitHubPullRequestFeed,
    get_open_pulls_by_repo: [] satisfies RepoOpenPulls[],
    get_git_prune_info: [] satisfies GitRepoPruneInfo[],
    get_mesh_overlap_report: {
      mesh_id: 1,
      base_ref: 'origin/main',
      base_ref_available: true,
      nodes: agentNodes.map(node => ({
        node_id: node.id,
        node_name: node.name,
        changed_files: 0,
        listed_files: 0,
        window_truncated: false,
        overlaps: false,
        stale_base: false,
        base_commits_behind: 0,
        conflicts_with_base: false,
        error: null,
      })),
      files: [],
      pairs: [],
    } satisfies MeshOverlapReport,
    get_provider_meters: [] satisfies ProviderMeters[],
    get_mesh_health: meshHealth,
    get_mesh_setup_review: null satisfies MeshSetupReview | null,
    get_mesh_properties: {
      name: meshes[0].name,
      build_command: meshes[0].build_command,
      run_command: meshes[0].run_command,
      model: meshes[0].model,
      effort: meshes[0].effort,
      base_ref: meshes[0].base_ref,
      use_worktree: meshes[0].use_worktree,
      worktree_mode: meshes[0].worktree_mode,
      default_provider: meshes[0].default_provider,
      reviewer_provider: meshes[0].reviewer_provider,
      sandbox: meshes[0].sandbox,
      pre_spawn_pool_size: meshes[0].pre_spawn_pool_size,
      root_build_command: meshes[0].root_build_command,
      root_run_command: meshes[0].root_run_command,
      circuit_run_capacity: meshes[0].circuit_run_capacity,
      worktree_directory: meshes[0].worktree_directory,
      custom_commands: meshes[0].custom_commands,
    } satisfies MeshRow,
    get_mesh_git_state_batch: {
      branch_statuses: [
        { path: '/home/user/buildmesh', status: branchStatus, error: null },
        { path: '/home/user/playground', status: branchStatus, error: null },
      ],
      mesh_healths: [
        { mesh_id: 1, health: meshHealth, error: null },
        { mesh_id: 2, health: meshHealth, error: null },
      ],
    } satisfies MeshGitStateBatch,
    get_github_url_for_mesh: null as string | null,
    get_git_branch_status: null as GitBranchStatus | null,
    get_git_summary: { total: 0, added: 0, modified: 0, deleted: 0 } satisfies GitSummary,
    get_app_identifier: 'com.alond.buildmesh.dev',
    get_diagnostic_paths: {
      profile_dir: '/home/user/.buildmesh',
      log_dir: '/home/user/.buildmesh/logs',
      main_log: '/home/user/.buildmesh/logs/buildmesh.log',
      panic_log: '/home/user/.buildmesh/logs/panic.log',
    },
    'plugin:app|version': '1.7.0',
    log_frontend: null,
    subscribe_agent_output: null,
    resize_agent: null,
    watch_agent_node: null,
    unwatch_agent_node: null,
    list_agent_windows: [],
    dismiss_agent_page: null,
    show_browser: null,
    hide_browser: null,
    navigate_browser: null,
    browser_action: null,
    close_browser: null,
    open_browser_externally: null,
    resolve_browser_url: 'https://example.com/',
    get_app_preferences: {
      companion: { launch_configuration: null, spawn_limit: 1 },
      default_provider: 'anthropic', reviewer_provider: null,
      minimax_api_key: null, google_cloud_project: null,
      harness_profiles: [], provider_accounts: [], provider_account_order: [], harness_order: [],
      provider_pairings: [], pairing_verifications: [], proxied_provider_order: [],
      ad0025_account_pairings_migrated: true, naming_provider: null,
      circuit_agent_pool_size: null, circuit_classifier_provider: null, subq_api_key: null,
      harness_defaults: {}, spawn_configurations: [], deleted_launch_configurations: [],
      detached_provider_routes: [], harness_logins: [], worktree_directory: null, confirm_before_quit: true,
      diag_cdp_port: null, external_editor: null, link_target: 'system', background_agent_windows: false, console_delegation_before: null,
      issue_spawn_prompt: null, pr_spawn_prompt: null, saved_prompts: [],
    } satisfies AppPreferences,
    // The DevTools port this process opened (issue #2836). The mock opens no
    // port, so the app-chrome banner stays away — the mock is not the hub.
    get_devtools_status: { port: null, source: 'off' },
    get_probe_spawn_prompt_defaults: {
      issue_template: 'Implement issue #{{number}}{{title_suffix}}: {{url}}',
      pr_template: '{{policy}}\nReview PR #{{number}}: {{url}}',
      review_policy: 'Review the change and report actionable findings.',
    } satisfies ProbeSpawnPromptDefaults,
    get_preferences_health: { status: 'healthy', corruption: null, preferences_directory: '/home/user/.buildmesh' } satisfies PreferencesHealth,
    get_provider_accounts: [] satisfies ProviderAccount[],
    get_keyed_first_class_catalog: [] satisfies ProviderAccount[],
    get_provider_accounts_with_preferences_keys: [] as string[],
    get_provider_pairings: [] satisfies ProviderPairing[],
    get_pairing_verifications: [] satisfies PairingVerification[],
    compatible_providers_by_harness: {} satisfies Record<string, ProviderAccount[]>,
    get_coordinator_status: { enabled: false, has_token: false } satisfies CoordinatorStatus,
    list_device_sessions: [] satisfies DeviceSession[],
    list_spawn_configurations: [] satisfies SpawnConfiguration[],
    list_harness_logins: [] satisfies HarnessLoginStatus[],
    get_launch_targets: [] satisfies LaunchTarget[],
    get_opencode_console_status: {
      signed_in: false, workspaces: [], active_workspace_id: null,
      access_token_expires_at_ms: null, session_expired: false,
    } satisfies OpenCodeConsoleStatus,
    get_network_status: { lan_exposure_enabled: false, port: 1992, tls_active: false, exposed_interfaces: [] } satisfies NetworkStatus,
    create_pairing_ticket: 'pairing-ticket-fixture',
    get_local_ip: '192.168.1.20',
    get_cert_chain_status: null,
    get_root_cert_mobileconfig: 'Zml4dHVyZSBtb2JpbGVjb25maWc=',
    get_state_recovery_info: {
      app_data_dir: '/home/user/.buildmesh',
      snapshot_dir: '/home/user/.buildmesh/snapshots',
      schema_version: 46,
      snapshot_count: 1,
      retention: 3,
      pending_restore: false,
      notice: null,
    } satisfies StateRecoveryInfo,
    list_state_snapshots: [
      {
        path: '/home/user/.buildmesh/snapshots/20260717T000000Z-manual.bmsnap',
        file_name: '20260717T000000Z-manual.bmsnap',
        kind: 'manual',
        created_at: '2026-07-17T00:00:00Z',
        schema_version: 46,
        size_bytes: 2048,
        redacted: false,
      },
    ] satisfies StateSnapshot[],
    check_state_integrity: {
      ok: true,
      scope: 'quick',
      checked_at: '2026-07-17T00:00:00Z',
      message: 'The database passed a quick check.',
    } satisfies StateIntegrityReport,
    auto_resume_agent_nodes: [] as number[],
    is_agent_running: false,
    is_attention_pending: false,
    get_git_status: {
      files: [], total: 0, summary: { total: 0, added: 0, modified: 0, deleted: 0 },
    } satisfies ChangedFileList,
    get_open_pr_for_node: { pr: null, remote_state: 'unknown' } satisfies OpenPrLookup,
    get_mesh_pool_count: 0,
    list_pending_worktree_removals: [] satisfies PendingWorktreeRemoval[],
  };
}

const GB = 1e9;
const BINS = 60;

function series(base: number, burst: number, phase: number): (number | null)[] {
  return Array.from({ length: BINS }, (_, i) => {
    if (i < 4) return null;
    const wave = Math.sin((i + phase) / 5) * 0.15 + 1;
    const spike = i >= 38 && i <= 46 ? burst : 0;
    return Math.max(0, base * wave + spike);
  });
}

function stat(history: (number | null)[]): LoadStat {
  const values = history.filter((v): v is number => v !== null);
  const sorted = [...values].sort((a, b) => a - b);
  return {
    now: values[values.length - 1] ?? 0,
    avg: values.reduce((sum, v) => sum + v, 0) / Math.max(values.length, 1),
    p95: sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0,
    peak: sorted[sorted.length - 1] ?? 0,
    history,
  };
}

function usage(cpu: number, burst: number, memory: number, memoryBurst: number, phase: number): LoadUsage {
  return {
    cpu_cores: stat(series(cpu, burst, phase)),
    memory_bytes: stat(series(memory * GB, memoryBurst * GB, phase)),
  };
}

const TOKEN_USE_SINCE = 1_796_000_000;

function tokenCounts(input: number, output: number, cacheRead: number, cacheWrite: number, requests: number) {
  return {
    requests, input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite, reasoning_tokens: 0, total_tokens: input + output + cacheRead + cacheWrite,
  };
}

function tokenUseNodes(): NodeTokenUse[] {
  return [
    {
      kind: 'observed_token_use', node_id: 1, mesh_id: 1, node_name: 'fix-terminal-blank', removed: false, harness: 'anthropic',
      availability: 'observed', totals: tokenCounts(18_400, 96_200, 4_310_000, 212_000, 342),
      subagent: tokenCounts(2_100, 11_800, 640_000, 31_000, 57),
      context: { used_tokens: 84_300, window_tokens: null, observed_at: TOKEN_USE_SINCE + 600_000 },
      model: 'claude-opus-5-5', sessions: 2, last_observed_at: TOKEN_USE_SINCE + 600_000,
    },
    {
      kind: 'observed_token_use', node_id: 2, mesh_id: 1, node_name: 'diff-panel-refactor', removed: false, harness: 'codex',
      availability: 'observed', totals: tokenCounts(240_000, 38_000, 1_120_000, 0, 96),
      subagent: tokenCounts(0, 0, 0, 0, 0),
      context: { used_tokens: 61_200, window_tokens: 272_000, observed_at: TOKEN_USE_SINCE + 500_000 },
      model: 'gpt-5.2-codex', sessions: 1, last_observed_at: TOKEN_USE_SINCE + 500_000,
    },
  ];
}

function meshTokenUseFixture(): MeshTokenUseReport {
  const nodes = tokenUseNodes();
  const sum = (pick: (node: NodeTokenUse) => ReturnType<typeof tokenCounts>) => nodes.reduce(
    (acc, node) => {
      const counts = pick(node);
      return tokenCounts(
        acc.input_tokens + counts.input_tokens, acc.output_tokens + counts.output_tokens,
        acc.cache_read_tokens + counts.cache_read_tokens, acc.cache_write_tokens + counts.cache_write_tokens,
        acc.requests + counts.requests,
      );
    },
    tokenCounts(0, 0, 0, 0, 0),
  );
  return {
    kind: 'observed_token_use', mesh_id: 1, period_days: 7, since: TOKEN_USE_SINCE,
    totals: sum(node => node.totals), subagent: sum(node => node.subagent), nodes,
    circuit_runs: [
      {
        run_id: 41, circuit_id: 3, circuit_name: 'Fix triaged issues', state: 'running',
        started_at: TOKEN_USE_SINCE + 400_000, ended_at: null, nodes: 2,
        totals: tokenCounts(12_000, 30_500, 1_400_000, 64_000, 118),
      },
      {
        run_id: 38, circuit_id: 3, circuit_name: 'Fix triaged issues', state: 'completed',
        started_at: TOKEN_USE_SINCE + 100_000, ended_at: TOKEN_USE_SINCE + 160_000, nodes: 1,
        totals: tokenCounts(4_100, 9_800, 520_000, 18_000, 41),
      },
    ],
  };
}

function nodeTokenUseFixture(): NodeTokenUseReport {
  return { period_days: 7, since: TOKEN_USE_SINCE, node: tokenUseNodes()[0] };
}

function machineLoadFixture(): MachineLoad {
  const meshOne = usage(2.4, 3.5, 5.2, 2.5, 0);
  const meshTwo = usage(0.6, 0.4, 1.4, 0.2, 3);
  const app = usage(0.4, 0.1, 0.9, 0, 1);
  const other = usage(1.8, 0.6, 9.5, 0.4, 2);
  const sum = (...parts: LoadUsage[]): LoadUsage => {
    const add = (pick: (u: LoadUsage) => LoadStat) =>
      stat(Array.from({ length: BINS }, (_, i) => {
        const values = parts.map(p => pick(p).history[i]);
        return values.some(v => v === null) ? null : values.reduce((s: number, v) => s + (v ?? 0), 0);
      }));
    return { cpu_cores: add(u => u.cpu_cores), memory_bytes: add(u => u.memory_bytes) };
  };
  const machine = sum(meshOne, meshTwo, app, other);
  const spareCpu = Math.max(0, 16 * 0.9 - machine.cpu_cores.p95);
  const spareMemory = Math.max(0, 32 * GB - machine.memory_bytes.peak - 3.2 * GB);
  const typicalCpu = 2.2;
  const typicalMemory = 3.2 * GB;
  const byCpu = Math.floor(spareCpu / typicalCpu);
  const byMemory = Math.floor(spareMemory / typicalMemory);
  return {
    supported: true,
    logical_cores: 16,
    memory_total_bytes: 32 * GB,
    window_secs: 900,
    covered_secs: 840,
    machine,
    buildmesh: sum(meshOne, meshTwo, app),
    app,
    wsl_vm: null,
    other,
    meshes: [
      {
        mesh_id: 1,
        usage: meshOne,
        agents: [
          { node_id: 1, mesh_id: 1, process_count: 14, inside_wsl_vm: false, usage: usage(1.9, 3.2, 3.6, 2.4, 0) },
          { node_id: 2, mesh_id: 1, process_count: 5, inside_wsl_vm: false, usage: usage(0.5, 0.3, 1.6, 0.1, 2) },
        ],
      },
      {
        mesh_id: 2,
        usage: meshTwo,
        agents: [
          { node_id: 3, mesh_id: 2, process_count: 4, inside_wsl_vm: true, usage: usage(0.6, 0.4, 1.4, 0.2, 3) },
        ],
      },
    ],
    headroom: {
      verdict: 'comfortable',
      spare_cpu_cores: spareCpu,
      spare_memory_bytes: spareMemory,
      reserve_fraction: 0.1,
      typical_agent_cpu_cores: typicalCpu,
      typical_agent_memory_bytes: typicalMemory,
      additional_agents: Math.min(byCpu, byMemory),
      limited_by: byMemory < byCpu ? 'memory' : 'cpu',
    },
    sampler: { sample_ms: 1.3, interval_secs: 2, idle_interval_secs: 10 },
  };
}
