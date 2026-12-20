import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import { meshSyncRecoveryPrompt, spawnSyncRecoveryAgent } from '../../src/lib/meshSyncRecovery';
import { useMeshStore } from '../../src/stores/meshStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { useUIStore } from '../../src/stores/uiStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const MESH: Mesh = {
  id: 7,
  name: 'Repo Seven',
  path: '/repos/repo-seven',
  layout: 'grid',
  position: 0,
  created_at: '2026-01-01T00:00:00Z',
  build_command: null,
  run_command: null,
  model: null,
  effort: null,
  use_worktree: true,
  worktree_mode: null,
  default_provider: null,
  base_ref: 'origin/main',
  scratchpad: '',
  sandbox: false,
  pre_spawn_pool_size: 1,
  color: null,
  root_build_command: null,
  root_run_command: null,
  circuit_run_capacity: 2,
  worktree_directory: null,
  custom_commands: [],
};

const ACTION = {
  kind: 'mesh-sync-failure' as const,
  path: MESH.path,
  meshName: MESH.name,
  detail: 'Fetched 1 new commit but fast-forward failed: diverged',
  evidence: 'behind' as const,
};

const PROMPT_PROVIDER = {
  id: 'codex',
  label: 'Codex',
  color: '#000000',
  icon: '',
  resumable: true,
  harness_id: 'codex',
  provider_id: null,
  is_proxied: false,
  group_key: 'codex',
  capabilities: { accepts_initial_prompt: true },
};

const NODE: AgentNode = {
  id: 42,
  mesh_id: MESH.id,
  name: 'sync-resolver',
  path: MESH.path,
  branch: 'main',
  env: 'windows',
  provider: 'codex',
  status: 'idle',
  created_at: '2026-01-01T00:00:00Z',
  cli_session_id: null,
  worktree_name: null,
  use_worktree: false,
  position: 0,
  is_pinned: false,
  source_issue: null,
  source_pr: null,
  head_repo_owner: null,
  head_repo_clone_url: null,
  source_pr_pinned_sha: null,
  signal_health: null,
  worktree_path: null,
};

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  seedAgentNodes([]);
  useMeshStore.setState({ selectedMeshId: null, meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
  useUIStore.setState({ probeOpen: false, viewMode: 'mesh' });
});

describe('meshSyncRecoveryPrompt', () => {
  it('names the mesh and failure and asks for a careful upstream merge', () => {
    const prompt = meshSyncRecoveryPrompt(ACTION);
    expect(prompt).toContain(MESH.name);
    expect(prompt).toContain(ACTION.detail);
    expect(prompt).toMatch(/mesh root/i);
    expect(prompt).toMatch(/conflict/i);
    expect(prompt).toMatch(/upstream/i);
    expect(prompt).toMatch(/preserve/i);
    expect(prompt).toMatch(/force-push/i);
  });
});

describe('spawnSyncRecoveryAgent', () => {
  it('spawns the mesh default provider at the repo root with the recovery prompt', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_default_provider') return 'codex';
      if (cmd === 'list_providers') return [PROMPT_PROVIDER];
      if (cmd === 'create_agent_node') return NODE;
      if (cmd === 'spawn_agent') return undefined;
      if (cmd === 'list_agent_nodes') return [{ ...NODE, status: 'running' }];
      return [];
    });

    const node = await spawnSyncRecoveryAgent(ACTION);

    expect(node.id).toBe(NODE.id);
    expect(invoke).toHaveBeenCalledWith('get_default_provider', { meshId: MESH.id });
    expect(invoke).toHaveBeenCalledWith('create_agent_node', expect.objectContaining({
      meshId: MESH.id,
      provider: 'codex',
      useWorktree: false,
      initialPrompt: expect.stringContaining(ACTION.detail),
    }));
    expect(invoke).toHaveBeenCalledWith('spawn_agent', {
      request: expect.objectContaining({
        sessionId: NODE.id,
        provider: 'codex',
        intent: { type: 'loop', initial_prompt: expect.stringContaining(ACTION.detail) },
      }),
    });
    expect(useAgentNodeStore.getState().activeNodeId).toBe(NODE.id);
  });

  it('refuses when the mesh no longer exists', async () => {
    useMeshStore.setState({ meshes: [], meshesById: new Map() });
    await expect(spawnSyncRecoveryAgent(ACTION)).rejects.toThrow(/no longer available/i);
    expect(invoke).not.toHaveBeenCalledWith('create_agent_node', expect.anything());
  });

  it('refuses a default provider that cannot take an initial prompt', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_default_provider') return 'terminal';
      if (cmd === 'list_providers') return [{
        id: 'terminal', label: 'Terminal', color: '', icon: '', resumable: false,
        harness_id: 'terminal', provider_id: null, is_proxied: false, group_key: 'terminal',
        capabilities: { accepts_initial_prompt: false },
      }];
      return [];
    });
    await expect(spawnSyncRecoveryAgent(ACTION)).rejects.toThrow(/cannot take a prompt/i);
    expect(invoke).not.toHaveBeenCalledWith('create_agent_node', expect.anything());
  });

  it('refuses a provider whose capabilities do not declare initial-prompt support', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_default_provider') return 'freebuff';
      if (cmd === 'list_providers') return [{
        id: 'freebuff', label: 'Freebuff', color: '', icon: '', resumable: false,
        harness_id: 'freebuff', provider_id: null, is_proxied: false, group_key: 'freebuff',
      }];
      return [];
    });
    await expect(spawnSyncRecoveryAgent(ACTION)).rejects.toThrow(/cannot take a prompt/i);
    expect(invoke).not.toHaveBeenCalledWith('create_agent_node', expect.anything());
  });

  it('refuses a default provider that is missing from the spawn menu', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_default_provider') return 'codex';
      if (cmd === 'list_providers') return [];
      return [];
    });
    await expect(spawnSyncRecoveryAgent(ACTION)).rejects.toThrow(/not available/i);
    expect(invoke).not.toHaveBeenCalledWith('create_agent_node', expect.anything());
  });

  it('fails closed when the provider list cannot be read', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_default_provider') return 'codex';
      if (cmd === 'list_providers') throw new Error('provider list unavailable');
      return [];
    });
    await expect(spawnSyncRecoveryAgent(ACTION)).rejects.toThrow('provider list unavailable');
    expect(invoke).not.toHaveBeenCalledWith('create_agent_node', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('spawn_agent', expect.anything());
  });
});
