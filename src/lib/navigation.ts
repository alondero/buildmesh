import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { useNodeActivityStore, type UtilityMode } from '../stores/nodeActivityStore';
import { useUIStore, type ProjectSettingsView } from '../stores/uiStore';
import type { ProbeTab } from './probeContext';

interface NodeFocusOptions {
  /** Current keeps the grid scope; mesh follows a node without leaving Single. */
  view?: 'current' | 'mesh' | 'single';
  /** Current retains the grid behind a solo card; node follows a newly created node. */
  scope?: 'current' | 'node';
  probeTab?: ProbeTab;
  projectSettingsView?: ProjectSettingsView;
  utility?: boolean;
  utilityMode?: UtilityMode;
  focusTerminal?: boolean;
}

export function nodeOnScreen(): number | null {
  const { shellMode, viewMode } = useUIStore.getState();
  return shellMode === 'workspace' && viewMode !== 'chat' ? useAgentNodeStore.getState().activeNodeId : null;
}

export function meshOnScreen(): number | null {
  const { shellMode, viewMode } = useUIStore.getState();
  if (shellMode !== 'workspace' || viewMode === 'all' || viewMode === 'pinned') return null;
  if (viewMode === 'single' && nodeOnScreen() !== null) return null;
  return useMeshStore.getState().selectedMeshId;
}

/** Returns false when a stale target can no longer be displayed. */
export function focusNode(nodeId: number, options: NodeFocusOptions = {}): boolean {
  const node = useAgentNodeStore.getState().nodesById[nodeId];
  if (!node || node.status === 'archived') return false;

  const ui = useUIStore.getState();
  if (options.view === 'mesh' && (ui.viewMode !== 'single' || options.scope === 'node')
    && (ui.viewMode === 'chat' || useMeshStore.getState().selectedMeshId !== node.mesh_id)) {
    enterMesh(node.mesh_id, { view: 'mesh' });
  } else if (options.view === 'single') {
    if (options.scope !== 'current' && useMeshStore.getState().selectedMeshId !== node.mesh_id) {
      enterMesh(node.mesh_id);
    }
    ui.setViewMode('single');
  }
  useNodeActivityStore.getState().activateNode(nodeId, options.utility, options.utilityMode, options.focusTerminal);
  if (options.projectSettingsView) ui.openProjectSettings(options.projectSettingsView);
  else if (options.probeTab) ui.openProbeTab(options.probeTab);
  ui.diveFromRelay();
  return true;
}

export function revealTaskRequest(nodeId: number): void {
  if (useAgentNodeStore.getState().taskRequests[nodeId]) focusNode(nodeId, { view: 'mesh', utility: false });
}

export function enterMesh(meshId: number, options: { probeTab?: ProbeTab; projectSettingsView?: ProjectSettingsView; nodeId?: number; view?: 'mesh' | 'chat' } = {}): boolean {
  if (options.nodeId !== undefined) {
    const node = useAgentNodeStore.getState().nodesById[options.nodeId];
    if (!node || node.status === 'archived' || node.mesh_id !== meshId) return false;
    focusNode(options.nodeId);
  }
  if (useMeshStore.getState().selectedMeshId !== meshId) {
    useMeshStore.getState().selectMesh(meshId);
  }
  const ui = useUIStore.getState();
  ui.setViewMode(options.view ?? (ui.viewMode === 'chat' && options.nodeId === undefined ? 'chat' : 'mesh'));
  if (options.projectSettingsView) ui.openProjectSettings(options.projectSettingsView);
  else if (options.probeTab) ui.openProbeTab(options.probeTab);
  ui.diveFromRelay();
  return true;
}

export function enterMeshChat(): void {
  const ui = useUIStore.getState();
  ui.setViewMode('chat');
  ui.diveFromRelay();
  if (useMeshStore.getState().selectedMeshId === null) ui.requestOpenScopePicker();
}

/** Scope the Circuits snapshot before requesting a run within it. */
export function revealRun(meshId: number, runId: number): void {
  enterMesh(meshId);
  useUIStore.getState().focusCircuitRun(runId);
}
