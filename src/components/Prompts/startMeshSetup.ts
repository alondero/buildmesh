import type { Mesh } from '../../types/generated/Mesh';
import type { AgentNode } from '../../types/generated/AgentNode';
import { BUILT_IN_PROMPTS, MESH_SETUP_PROMPT_ID } from '../../lib/promptLibrary';
import { armMeshSetupNode } from '../../lib/tauri/mesh';
import { getDefaultProvider } from '../../lib/tauri/provider';
import { focusNode } from '../../lib/navigation';
import { useAgentNodeStore } from '../../stores/agentNodeStore';

export interface MeshSetupLaunch {
  providerId?: string;
  configurationId?: string;
  loginId?: string;
}

export function meshSetupPromptBody(): string {
  const prompt = BUILT_IN_PROMPTS.find(item => item.id === MESH_SETUP_PROMPT_ID);
  if (!prompt) throw new Error('The Mesh setup prompt is missing from the built-in library.');
  return prompt.body;
}

export async function startMeshSetup(mesh: Mesh, launch: MeshSetupLaunch = {}): Promise<AgentNode> {
  const body = meshSetupPromptBody();
  const providerId = launch.providerId ?? await getDefaultProvider(mesh.id);
  const store = useAgentNodeStore.getState();
  const node = await store.createAgentNode(mesh.id, mesh.name, mesh.path, 'main', providerId,
    mesh.use_worktree, launch.configurationId, body, launch.loginId);
  try {
    await armMeshSetupNode(node.id);
  } catch (cause) {
    await store.deleteAgentNode(node.id).catch(() => undefined);
    throw cause;
  }
  await store.spawnAgent(node.id, node.provider, { prefill: body });
  focusNode(node.id, { view: 'mesh', scope: 'node' });
  return node;
}
