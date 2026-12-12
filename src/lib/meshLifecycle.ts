import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { useUIStore } from '../stores/uiStore';
import { addToast } from '../stores/toastStore';
import { SCOPE_NOTICE_PROVIDER, meshDeletedScopeNotice } from './scopeNotices';
import { disposeTerminal } from '../components/Terminal/Terminal';

export async function deleteMeshWithCleanup(meshId: number): Promise<boolean> {
  const agentsBefore = useAgentNodeStore.getState();
  const doomedNodeIds: number[] = [];
  for (const nodeId of agentsBefore.nodeIds) {
    const node = agentsBefore.nodesById[nodeId];
    if (node && node.mesh_id === meshId) doomedNodeIds.push(nodeId);
  }
  const doomedMeshName = useMeshStore.getState().meshesById.get(meshId)?.name ?? `Mesh #${meshId}`;

  const deleted = await useMeshStore.getState().deleteMesh(meshId);
  if (!deleted) return false;

  await useAgentNodeStore.getState().fetchAgentNodes();

  for (const nodeId of doomedNodeIds) {
    disposeTerminal(nodeId);
  }

  const meshAfter = useMeshStore.getState();
  if (meshAfter.selectedMeshId === meshId) {
    useUIStore.getState().setViewMode('all');
    addToast(SCOPE_NOTICE_PROVIDER, meshDeletedScopeNotice(doomedMeshName), 'info');
  }

  const agentsAfter = useAgentNodeStore.getState();
  if (agentsAfter.activeNodeId !== null && doomedNodeIds.includes(agentsAfter.activeNodeId)) {
    agentsAfter.setActiveNode(null);
  }

  return true;
}
