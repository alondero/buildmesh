import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { addToast } from '../stores/toastStore';
import type { Mesh } from '../types/generated/Mesh';
import { formatError } from './errorUtils';
import { deleteMeshWithCleanup } from './meshLifecycle';
import { focusNode } from './navigation';

const TOAST = 'Temporary mesh';

let starting: Promise<void> | null = null;

export function startTemporaryMesh(): Promise<void> {
  starting ??= start().finally(() => { starting = null; });
  return starting;
}

async function start(): Promise<void> {
  const meshStore = useMeshStore.getState();
  let mesh: Mesh;
  try {
    mesh = await meshStore.createTemporaryMesh();
  } catch (e) {
    addToast(TOAST, formatError(e), 'error');
    return;
  }
  try {
    const provider = await meshStore.getDefaultProvider(mesh.id);
    await useAgentNodeStore.getState().selectProviderForMesh(mesh.id, mesh.name, mesh.path, provider, false);
  } catch (e) {
    addToast(TOAST, `Could not start an agent. ${formatError(e)}`, 'error');
    await deleteMeshWithCleanup(mesh.id).catch((cleanup: unknown) => {
      addToast(TOAST, formatError(cleanup), 'error');
    });
  }
}

export async function startTemporaryCloneAgent(mesh: Mesh): Promise<void> {
  try {
    const provider = await useMeshStore.getState().getDefaultProvider(mesh.id);
    const node = await useAgentNodeStore.getState()
      .createAgentNode(mesh.id, mesh.name, mesh.path, 'main', provider, false);
    if (useMeshStore.getState().selectedMeshId === mesh.id) focusNode(node.id, { view: 'mesh', scope: 'node' });
    else await useAgentNodeStore.getState().spawnAgent(node.id, provider);
  } catch (e) {
    addToast(TOAST, `Cloned ${mesh.name}, but could not start an agent. ${formatError(e)}`, 'error');
  }
}

export async function discardTemporaryMesh(meshId: number): Promise<boolean> {
  try {
    await deleteMeshWithCleanup(meshId);
    return true;
  } catch (e) {
    addToast(TOAST, formatError(e), 'error');
    await useAgentNodeStore.getState().fetchAgentNodes();
    return false;
  }
}

export async function keepTemporaryMesh(mesh: Mesh): Promise<void> {
  try {
    await useMeshStore.getState().keepMesh(mesh.id);
    addToast(TOAST, `Kept ${mesh.name}. Its files are in ${mesh.path}.`, 'success');
  } catch (e) {
    addToast(TOAST, formatError(e), 'error');
  }
}

export function temporaryMeshDeleteMessage(mesh: Mesh, nodeCount: number): string {
  const agents = nodeCount === 0
    ? ''
    : ` and stops its ${nodeCount} agent${nodeCount === 1 ? '' : 's'}`;
  return `This deletes the folder ${mesh.path} and every file in it${agents}. This cannot be undone.`;
}
