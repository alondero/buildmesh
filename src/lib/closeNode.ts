import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { addToast } from '../stores/toastStore';
import { useWorktreeClosePromptStore } from '../stores/worktreeClosePromptStore';
import type { AgentNode } from '../types/generated/AgentNode';
import { formatError } from './errorUtils';
import { isMidTurn } from './exitGuard';
import { nodeIdentity } from './nodeIdentity';
import { closeBuildRun, killAgent } from './tauri/agent';
import { getTemporaryCloneCloseSafety } from './tauri/mesh';
import { discardTemporaryMesh } from './temporaryMesh';
import { hasWorktreeCloseRisk, type WorktreeCloseAction, type WorktreeCloseSafety } from './worktreeClose';

type CloneCloseAction = WorktreeCloseAction | 'not-last-agent';

export async function closeNode(id: number): Promise<void> {
  const nodes = useAgentNodeStore.getState();
  const node = nodes.nodesById[id];
  const mesh = node && useMeshStore.getState().meshesById.get(node.mesh_id);
  if (!mesh?.temporary || !mesh.discard_on_close) {
    await nodes.deleteAgentNode(id);
    return;
  }
  if (nodes.closingNodeIds.has(id)) return;

  setClosing(id, true);
  let action: CloneCloseAction;
  try {
    action = await cloneCloseAction(node);
    if (action === 'remove' && await discardTemporaryMesh(mesh.id)) {
      addToast('Temporary mesh', `Deleted the temporary clone of ${mesh.name}.`, 'success');
    }
  } catch (e) {
    addToast('Temporary mesh', `Could not finish closing the temporary clone, so it was not deleted. ${formatError(e)}`, 'error');
    return;
  } finally {
    setClosing(id, false);
  }
  if (action === 'keep') await nodes.deleteAgentNode(id, { activeSessionConfirmed: true });
  if (action === 'not-last-agent') await nodes.deleteAgentNode(id);
}

async function cloneCloseAction(node: AgentNode): Promise<CloneCloseAction> {
  const safety = await getTemporaryCloneCloseSafety(node.id);
  if (!safety) return 'not-last-agent';
  const status = useAgentNodeStore.getState().nodesById[node.id]?.status ?? node.status;
  if (isMidTurn(status) || hasWorktreeCloseRisk(safety)) return askBeforeDelete(node, safety);

  await Promise.all([killAgent(node.id), closeBuildRun(node.id)]);
  try {
    const settled = await getTemporaryCloneCloseSafety(node.id);
    if (!settled) return 'not-last-agent';
    if (!hasWorktreeCloseRisk(settled)) return 'remove';
    const action = await askBeforeDelete(node, settled);
    if (action === 'cancel') reportStopped(node);
    return action;
  } catch (e) {
    reportStopped(node);
    throw e;
  }
}

async function askBeforeDelete(node: AgentNode, safety: WorktreeCloseSafety): Promise<CloneCloseAction> {
  const action = await useWorktreeClosePromptStore.getState()
    .request(node.name, safety, 'temporary-clone', nodeIdentity(node));
  if (action === 'remove' && !await getTemporaryCloneCloseSafety(node.id)) return 'not-last-agent';
  return action;
}

function reportStopped(node: AgentNode): void {
  addToast('Temporary mesh', `${node.name} was stopped, and its clone was kept.`, 'info');
  void useAgentNodeStore.getState().fetchAgentNodes();
}

function setClosing(id: number, closing: boolean): void {
  useAgentNodeStore.setState((state) => {
    const closingNodeIds = new Set(state.closingNodeIds);
    if (closing) closingNodeIds.add(id);
    else closingNodeIds.delete(id);
    return { closingNodeIds };
  });
}
