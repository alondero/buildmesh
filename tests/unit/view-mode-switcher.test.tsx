import { describe, it, expect, beforeEach } from 'vitest';
import { VIEW_MODE_SEGMENTS, selectViewMode } from '../../src/components/ViewModeSwitcher/ViewModeSwitcher';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const MESH_1: Mesh = {
  id: 1, name: 'demo-1', path: '/repo/1', branch: 'main', position: 0,
  color: null, layout: 'grid', use_worktree: false, created_at: '2026-01-01',
  github_owner: null, github_repo: null, github_last_synced: null, pre_spawn_pool_size: 0,
};
const MESH_2: Mesh = { ...MESH_1, id: 2, name: 'demo-2', path: '/repo/2', position: 1 };

const NODE_A: AgentNode = {
  id: 1, mesh_id: 1, name: 'agent-a', path: '/repo/1', branch: 'main',
  env: 'wsl', provider: 'claude', status: 'running', cli_session_id: null,
  use_worktree: false, source_issue: null, worktree_name: null,
  created_at: '2026-01-01', position: 0, scratchpad: '', sandbox: false,
  source_pr: null, head_repo_owner: null, head_repo_clone_url: null,
  source_pr_pinned_sha: null, is_pinned: false, archived: false,
};
const NODE_B: AgentNode = { ...NODE_A, id: 2, mesh_id: 2, name: 'agent-b' };

beforeEach(() => {
  // meshStore FIRST: the uiStore mesh-subscription fires synchronously
  // and would otherwise clobber the viewMode set below.
  useMeshStore.setState({
    meshes: [],
    meshesById: new Map(),
    selectedMeshId: null,
    loading: false,
    error: null,
  });
  useUIStore.setState({
    viewMode: 'all',
    lastNonSingleMode: 'all',
    focusGridSearchRequest: 0,
    openScopePickerRequest: 0,
  });
  useToastStore.setState({ toasts: [] });
});

describe('View Mode segments (wayfinder #982 / #983 / #986)', () => {
  it('lists the five View Modes in the order the View selector shows them', () => {
    expect(VIEW_MODE_SEGMENTS.map((segment) => segment.label)).toEqual([
      'Single',
      'Mesh Grid',
      'Channel',
      'Pinned',
      'All Nodes',
    ]);
    expect(VIEW_MODE_SEGMENTS.map((segment) => segment.mode)).toEqual([
      'single',
      'mesh',
      'chat',
      'pinned',
      'all',
    ]);
  });
});

describe('selectViewMode', () => {
  it('selecting Pinned switches the canvas to Pinned mode', () => {
    selectViewMode('pinned');
    expect(useUIStore.getState().viewMode).toBe('pinned');
    expect(useUIStore.getState().lastNonSingleMode).toBe('pinned');
  });

  it('selecting Single switches the canvas to Single mode', () => {
    selectViewMode('single');
    expect(useUIStore.getState().viewMode).toBe('single');
  });

  it('selecting All Nodes clears the mesh selection (re-click-deselect semantics)', () => {
    // The All segment follows the one-filter-two-controls invariant:
    // selecting All via the switcher is the same gesture as clearing
    // the sidebar selection (both route through selectMesh(null)).
    useMeshStore.setState({
      meshes: [MESH_1, MESH_2],
      meshesById: new Map([[1, MESH_1], [2, MESH_2]]),
      selectedMeshId: 2,
    });
    useUIStore.setState({ viewMode: 'mesh' });
    selectViewMode('all');
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
    expect(useUIStore.getState().viewMode).toBe('all');
  });

  it('selecting All Nodes with no selection flips mode directly (sidebar already cleared)', () => {
    // With nothing selected, selectMesh(null) is a no-op that would
    // miss the subscription — the switcher therefore calls
    // setViewMode('all') directly to keep the mode in sync.
    selectViewMode('all');
    expect(useUIStore.getState().viewMode).toBe('all');
  });

  it('selecting Mesh Grid with no selection sets the mode and selects nothing (#2071)', () => {
    // #2071 deleted the fallback chain: the segment only sets the View
    // Mode. Picking the focused node's Mesh (or the first loaded Mesh)
    // here silently chose a scope for the user — the Mesh Grid now
    // renders its own "no Mesh selected" empty state instead.
    seedAgentNodes([NODE_A, NODE_B], NODE_B.id);
    useMeshStore.setState({
      meshes: [MESH_1, MESH_2],
      meshesById: new Map([[1, MESH_1], [2, MESH_2]]),
      selectedMeshId: null,
    });
    selectViewMode('mesh');
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  it('selecting Mesh Grid while a mesh is already selected doesn\'t re-select (no churn)', () => {
    // The "selection already present" branch — write-on-change is the
    // contract; we leave the mesh alone and let the existing sync
    // keep the mode in step.
    useMeshStore.setState({
      meshes: [MESH_1, MESH_2],
      meshesById: new Map([[1, MESH_1], [2, MESH_2]]),
      selectedMeshId: 1,
    });
    useUIStore.setState({ viewMode: 'all' });
    selectViewMode('mesh');
    expect(useMeshStore.getState().selectedMeshId).toBe(1);
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });
});

describe('Mesh Grid asks for a Mesh (#2076)', () => {
  beforeEach(() => {
    seedAgentNodes([NODE_A, NODE_B]);
    useMeshStore.setState({
      meshes: [MESH_1, MESH_2],
      meshesById: new Map([[1, MESH_1], [2, MESH_2]]),
      selectedMeshId: null,
    });
  });

  it('asks for a Mesh by requesting the picker instead of picking one', () => {
    selectViewMode('mesh');

    expect(useUIStore.getState().openScopePickerRequest).toBe(1);
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  it('does not ask for a Mesh when one is already the scope', () => {
    useMeshStore.getState().selectMesh(1);

    selectViewMode('mesh');

    expect(useUIStore.getState().openScopePickerRequest).toBe(0);
    expect(useMeshStore.getState().selectedMeshId).toBe(1);
  });

  it('asks again when Mesh Grid is selected again, so a dismissed picker can come back', () => {
    selectViewMode('mesh');
    selectViewMode('mesh');

    expect(useUIStore.getState().openScopePickerRequest).toBe(2);
  });
});
