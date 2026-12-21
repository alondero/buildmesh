import type { Mesh } from '../types/generated/Mesh';
import type { MeshCommand } from '../types/generated/MeshCommand';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useBrowserStore } from '../stores/browserStore';
import { openBrowserTab } from './browserTabs';
import { resolveBrowserUrl } from './tauri/browser';

export type MeshRootCommandAction =
  | { kind: 'terminal' }
  | { kind: 'build' }
  | { kind: 'run' }
  | { kind: 'custom'; command: MeshCommand };

const nonEmpty = (value: string | null | undefined) => {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? undefined : trimmed;
};

export const effectiveRootBuildCommand = (mesh: Pick<Mesh, 'root_build_command' | 'build_command'>) =>
  nonEmpty(mesh.root_build_command) ?? nonEmpty(mesh.build_command);

export const effectiveRootRunCommand = (mesh: Pick<Mesh, 'root_run_command' | 'run_command'>) =>
  nonEmpty(mesh.root_run_command) ?? nonEmpty(mesh.run_command);

export const meshRootActionLabel = (action: MeshRootCommandAction): string => {
  switch (action.kind) {
    case 'terminal': return 'Terminal';
    case 'build': return 'Build';
    case 'run': return 'Run';
    case 'custom': return action.command.name;
  }
};

export const meshRootActionCommand = (
  mesh: Pick<Mesh, 'root_build_command' | 'build_command' | 'root_run_command' | 'run_command'>,
  action: MeshRootCommandAction,
): string | undefined => {
  switch (action.kind) {
    case 'terminal': return undefined;
    case 'build': return effectiveRootBuildCommand(mesh);
    case 'run': return effectiveRootRunCommand(mesh);
    case 'custom': return nonEmpty(action.command.command);
  }
};

export const isBrowserTarget = (command: string): boolean =>
  /^(?:(?:https?|file):\/\/\S+|\S+\.html?(?:[?#]\S*)?)$/i.test(command.trim());

async function openBrowserNode(mesh: Mesh, name: string, target: string) {
  const url = await resolveBrowserUrl(mesh.id, null, target);
  const store = useAgentNodeStore.getState();
  const { tabs } = useBrowserStore.getState();
  const existing = Object.values(store.nodesById).find(node => node.mesh_id === mesh.id
    && node.provider === 'terminal' && node.name === name && node.status !== 'archived' && tabs[node.id]);
  if (existing) {
    openBrowserTab(existing.id, url);
    return existing;
  }
  const node = await store.selectProviderForMesh(mesh.id, mesh.name, mesh.path, 'terminal', false,
    undefined, undefined, undefined, undefined, { nameOverride: name });
  openBrowserTab(node.id, url);
  await store.spawnAgent(node.id, 'terminal', { fresh: true });
  return node;
}

export async function launchMeshRootAction(mesh: Mesh, action: MeshRootCommandAction) {
  const command = meshRootActionCommand(mesh, action);
  const label = meshRootActionLabel(action);
  if (action.kind === 'custom' && command && isBrowserTarget(command)) return openBrowserNode(mesh, label, command);
  const node = await useAgentNodeStore.getState().selectProviderForMesh(
    mesh.id,
    mesh.name,
    mesh.path,
    'terminal',
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    { nameOverride: label, startupCommand: command },
  );
  if (!command) {
    await useAgentNodeStore.getState().spawnAgent(node.id, 'terminal', { fresh: true });
  }
  return node;
}
