import { useState } from 'react';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { REGENERATE_DISABLED_STATUSES, type RegenerateSelection } from '../lib/regenerate';
import { revealTaskRequest } from '../lib/navigation';
import { addToast } from '../stores/toastStore';
import { formatError } from '../lib/errorUtils';
import type { SpawnOption } from '../lib/groups';
import type { AgentNode } from '../types/generated/AgentNode';

export interface PendingRegenerate {
  providerId: string;
  providerLabel: string;
  selection?: RegenerateSelection;
}

export function useRegenerateAction(
  node: Pick<AgentNode, 'id' | 'provider' | 'status'> | undefined,
  providerList: SpawnOption[] | undefined,
) {
  const regenerateAgentNode = useAgentNodeStore((s) => s.regenerateAgentNode);
  const [pendingRegenerate, setPendingRegenerate] = useState<PendingRegenerate | null>(null);

  const isRegenerateDisabled = !node || REGENERATE_DISABLED_STATUSES.includes(node.status);
  const hasRegenerateTargets = (providerList ?? []).length > 0;

  const fireRegenerate = (providerId: string, selection?: RegenerateSelection) => {
    if (!node) return;
    const request = selection
      ? regenerateAgentNode(node.id, providerId, selection)
      : regenerateAgentNode(node.id, providerId);
    request.then(() => revealTaskRequest(node.id)).catch((err) => {
      addToast('Regenerate failed', formatError(err), 'error');
    });
  };

  const pickRegenerateProvider = (providerId: string, providerLabel: string, selection?: RegenerateSelection) => {
    if (!node || isRegenerateDisabled || !hasRegenerateTargets) return;
    if (node.status === 'running') {
      setPendingRegenerate({ providerId, providerLabel, selection });
      return;
    }
    fireRegenerate(providerId, selection);
  };

  const cancelRegenerate = () => setPendingRegenerate(null);

  const confirmRegenerate = () => {
    if (!node || !pendingRegenerate) return;
    const { providerId, selection } = pendingRegenerate;
    setPendingRegenerate(null);
    fireRegenerate(providerId, selection);
  };

  return {
    pendingRegenerate,
    isRegenerateDisabled,
    hasRegenerateTargets,
    pickRegenerateProvider,
    confirmRegenerate,
    cancelRegenerate,
  };
}
