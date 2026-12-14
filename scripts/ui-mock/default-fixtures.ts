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
import type { ChangedFileList } from '../../src/types/generated/ChangedFileList';
import type { SavedPrompt } from '../../src/types/generated/SavedPrompt';
import type { WorktreeEnvironment } from '../../src/types/generated/WorktreeEnvironment';
import type { ResolvedWorktreeVariable } from '../../src/types/generated/ResolvedWorktreeVariable';
import type { WorktreeEnvironmentSuggestion } from '../../src/types/generated/WorktreeEnvironmentSuggestion';
import type { MachineLoad } from '../../src/types/generated/MachineLoad';
import type { LoadStat } from '../../src/types/generated/LoadStat';
import type { LoadUsage } from '../../src/types/generated/LoadUsage';
import type { MeshTokenUseReport, NodeTokenUse, NodeTokenUseReport } from '../../src/types/generated/ObservedTokenUse';

/** Fresh wire responses for each browser, checked by the root tsc gate. */
export function buildDefaultFixtures() {
  const meshDefaults = {
    layout: 'grid', position: 0, created_at: '1970-01-01T00:00:00Z',
    build_command: null, run_command: null, model: null, effort: null,
    use_worktree: true, worktree_mode: 'perNode', default_provider: null,
    base_ref: 'origin/main', scratchpad: '', sandbox: false,
    pre_spawn_pool_size: 1, color: null, root_build_command: null, root_run_command: null,
    circuit_run_capacity: 2, worktree_directory: null, custom_commands: [],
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
      produces_readable_transcript: true,
      supports_model_override: true, supports_model_effort_discovery: false, supports_agent: false, supports_effort_override: true,
      supports_extra_args: true, supports_prefill: true, accepts_initial_prompt: true, is_plain_terminal: false,
      effort_control: { kind: 'closed', allowed: ['low', 'medium', 'high'] },
      permission_modes: [], default_permission_mode: null,
      available_on: ['windows', 'macos', 'linux'],
    },
  }] satisfies ProviderInfo[];

  return {
    list_meshes: meshes,
    list_agent_nodes: agentNodes,
    list_saved_prompts: [] satisfies SavedPrompt[],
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
    get_github_url_for_mesh: null as string | null,
    get_git_branch_status: null as GitBranchStatus | null,
    get_git_summary: { total: 0, added: 0, modified: 0, deleted: 0 } satisfies GitSummary,
    get_app_identifier: 'com.alond.buildmesh.dev',
    log_frontend: null,
    subscribe_agent_output: null,
    resize_agent: null,
    watch_agent_node: null,
    unwatch_agent_node: null,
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
      diag_cdp_port: null,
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
    auto_resume_agent_nodes: [] as number[],
    is_agent_running: false,
    is_attention_pending: false,
    get_git_status: {
      files: [], total: 0, summary: { total: 0, added: 0, modified: 0, deleted: 0 },
    } satisfies ChangedFileList,
    get_open_pr_for_node: { pr: null, remote_state: 'unknown' } satisfies OpenPrLookup,
    get_mesh_pool_count: 0,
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
