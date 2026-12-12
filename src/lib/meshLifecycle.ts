import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { useUIStore } from '../stores/uiStore';
import { addToast } from '../stores/toastStore';
import { SCOPE_NOTICE_PROVIDER, meshDeletedScopeNotice } from './scopeNotices';
import { disposeTerminal } from '../components/Terminal/Terminal';

/**
 * What else has to happen when a Mesh is deleted (issue #3050).
 *
 * `meshStore` owns the Mesh collection and the `delete_mesh` write. The
 * cleanup that spans other stores — the Agent Nodes the Mesh owned, their
 * terminals, the selection and the scope notice — lives here instead, so
 * `meshStore` does not have to import one store from inside another (and
 * therefore does not have to lazy-import them to break the cycle
 * meshStore -> agentNodeStore -> Terminal -> uiStore -> meshStore).
 *
 * Order matters: the doomed node ids and the Mesh name are captured before
 * the write, because after it the rows are gone. Nothing is disposed or
 * announced when the backend refuses the delete.
 */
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
