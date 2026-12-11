import type { AgentNode } from '../types/generated/AgentNode';

export function nodeProviderHoverTitle(node: Pick<AgentNode, 'provider' | 'launch_configuration'>): string {
  const configuration = node.launch_configuration;
  const configurationName = configuration?.name.trim();
  if (!configuration || !configurationName) return node.provider;

  const bareSnapshotId = `launch/${configuration.spawn_option_id || node.provider}`;
  if (configuration.id === bareSnapshotId && configuration.generated?.user_owned !== true) {
    return node.provider;
  }

  return `${node.provider} | ${configurationName}`;
}
