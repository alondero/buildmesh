import type { AgentNode } from '../types/generated/AgentNode';
import type { Mesh } from '../types/generated/Mesh';
import type { MeshHealth } from '../types/generated/MeshHealth';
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

export function repositoryRecoveryPrompt(meshName: string, health: MeshHealth): string {
  const base = health.local_base_branch;
  const baseName = base ? `\`${base}\`` : 'the local branch for the Base Ref';
  const holder = health.base_branch_holder;
  return [
    `You are running at the Mesh root of "${meshName}" (not a worktree).`,
    'Buildmesh reported this state for the root checkout:',
    `- Base Ref: \`${health.base_ref}\`; local base branch: ${base ? baseName : 'unknown'}.`,
    health.current_branch && !health.is_detached
      ? `- Checked out: \`${health.current_branch}\`${health.is_drifted ? ' (not the base branch)' : ''}.`
      : `- Checked out: detached HEAD at \`${health.current_short_sha}\`.`,
    `- Uncommitted changes: ${health.is_dirty ? 'yes' : 'no'}.`,
    health.has_upstream
      ? `- Unpushed commits: ${health.unpushed_ahead}.`
      : `- No upstream; commits not on the base branch: ${health.unpushed_ahead}.`,
    ...(holder ? [`- ${baseName} is held by the worktree "${holder.name}" at \`${holder.path}\`${holder.is_active ? ', which an agent is using' : ''}.`] : []),
    '',
    `Return the root checkout to ${baseName}, up to date with \`${health.base_ref}\`:`,
    '- Check the state above with `git status`, `git worktree list` and recent commits first; it may have changed. Finish or abort any merge or rebase in progress without losing work.',
    `- Fetch the latest. If \`${health.base_ref}\` still does not exist, do not create it or switch branches: keep the current branch, preserve its work, and report that this project's Base Ref needs correcting in Project settings.`,
    '- Check whether another agent or process is still working in this checkout. If so, stop and report it before you commit, stash or switch anything.',
    '- Preserve all local work. Commit uncommitted changes to the branch they belong to, or stash them. Keep every existing branch, and put commits from a detached HEAD on a new branch.',
    ...(holder ? [`- Release ${baseName} with \`git checkout --detach\` in the worktree that holds it. Change nothing else there.`] : []),
    `- Switch the root to ${baseName}, then fast-forward, merge or rebase as appropriate and resolve any conflicts cleanly.`,
    '- Leave work from other branches on those branches; do not merge it into the base branch.',
    '- Do not push, force-push, delete branches, or run destructive resets or cleans.',
    `- When finished, verify the root is on ${baseName}, the working tree is clean and it contains the latest commits. Then summarise what you changed and where each piece of local work now lives, including anything still to push.`,
    '- If the remote cannot be reached, report why instead of rewriting history.',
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

export interface RecoveryAgentChoice {
  providerId: string;
  configurationId?: string;
  loginId?: string;
}

async function resolveDefaultAgent(meshId: number): Promise<RecoveryAgentChoice> {
  const providerId = await getDefaultProvider(meshId);
  await assertDefaultProviderAcceptsPrompt(providerId);
  return { providerId };
}

async function spawnRootAgent(
  mesh: Mesh | undefined,
  buildPrompt: (mesh: Mesh) => string,
  choice?: RecoveryAgentChoice,
): Promise<AgentNode> {
  if (!mesh) throw new Error('This Mesh is no longer available.');
  const agent = choice ?? await resolveDefaultAgent(mesh.id);
  return useAgentNodeStore.getState().selectProviderForMesh(
    mesh.id,
    mesh.name,
    mesh.path,
    agent.providerId,
    false,
    buildPrompt(mesh),
    agent.configurationId,
    agent.loginId,
  );
}

export async function spawnSyncRecoveryAgent(action: MeshSyncNotificationAction): Promise<AgentNode> {
  const mesh = useMeshStore.getState().meshes.find(item => item.path === action.path);
  return spawnRootAgent(mesh, () => meshSyncRecoveryPrompt(action));
}

export async function spawnRepositoryRecoveryAgent(
  meshId: number,
  health: MeshHealth,
  choice?: RecoveryAgentChoice,
): Promise<AgentNode> {
  const mesh = useMeshStore.getState().meshes.find(item => item.id === meshId);
  return spawnRootAgent(mesh, found => repositoryRecoveryPrompt(found.name, health), choice);
}
