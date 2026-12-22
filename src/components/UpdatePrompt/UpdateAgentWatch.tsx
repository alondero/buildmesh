import { useEffect } from 'react';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useUpdaterStore } from '../../stores/updaterStore';
import { getActiveExitNodes, getMidTurnNodes } from '../../lib/exitGuard';
import type { AgentNode } from '../../types/generated/AgentNode';

function sessionsKey(nodes: readonly AgentNode[]): string {
  return JSON.stringify(
    [...getActiveExitNodes(nodes), ...getMidTurnNodes(nodes)].map((n) => [
      n.id,
      n.name,
      n.status,
      n.provider,
      n.cli_session_id,
    ]),
  );
}

export function UpdateAgentWatch() {
  const key = useAgentNodeStore((s) => sessionsKey(s.getAgentNodes()));
  useEffect(() => {
    void useUpdaterStore.getState().agentsChanged();
  }, [key]);
  return null;
}
