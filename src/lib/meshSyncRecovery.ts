import type { AgentNode } from '../types/generated/AgentNode';
import type { MeshSyncNotificationAction } from './notifications';
import { getDefaultProvider, listProviders } from './tauri/provider';
import { useMeshStore } from '../stores/meshStore';
import { useAgentNodeStore } from '../stores/agentNodeStore';

export function meshSyncRecoveryPrompt(
  action: Pick<MeshSyncNotificationAction, 'meshName' | 'detail'>,
): string {
  return [
    `You are running at the Mesh root of "${action.meshName}" (not a worktree).`,
    'A Buildmesh force sync from upstream did not finish:',
    action.detail,
    '',
    'Resolve the sync so this Mesh is cleanly up to date with upstream:',
    '- Inspect `git status`, the current branch, its upstream, and recent local and upstream commits.',
    '- Fetch the latest from upstream if needed, then merge or rebase upstream into the current branch as appropriate and resolve any conflicts cleanly.',
    '- Preserve local work: commit, stash, or integrate local changes rather than discarding them. Do not run destructive resets or force-push.',
    "- When finished, verify the working tree is clean and the branch contains upstream's latest commits, then summarise what you changed.",
    '- If upstream cannot be reached, report why instead of rewriting history.',
  ].join('\n');
}

async function assertDefaultProviderAcceptsPrompt(providerId: string): Promise<void> {
  const providers = await listProviders();
  const option = providers.find(item => item.id === providerId);
  if (!option) {
    throw new Error('The default agent for this Mesh is not available. Choose an agent under Project settings, Agent setup.');
  }
  if (!option.capabilities?.accepts_initial_prompt) {
    throw new Error('The default agent for this Mesh cannot take a prompt. Choose an agent under Project settings, Agent setup.');
  }
}

export async function spawnSyncRecoveryAgent(action: MeshSyncNotificationAction): Promise<AgentNode> {
  const mesh = useMeshStore.getState().meshes.find(item => item.path === action.path);
  if (!mesh) throw new Error('This Mesh is no longer available.');
  const providerId = await getDefaultProvider(mesh.id);
  await assertDefaultProviderAcceptsPrompt(providerId);
  return useAgentNodeStore.getState().selectProviderForMesh(
    mesh.id,
    mesh.name,
    mesh.path,
    providerId,
    false,
    meshSyncRecoveryPrompt(action),
  );
}
