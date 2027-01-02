import { useEffect } from 'react';
import { hasUplink } from '../lib/status';
import { useNodeActivityStore } from '../stores/nodeActivityStore';
import { useUplinkStore, type NodeView } from '../stores/uplinkStore';
import { useProviderList } from './useProviderList';
import type { AgentNode } from '../types/generated/AgentNode';

export function useNodeView(node: AgentNode | undefined): { available: boolean; view: NodeView; show: (view: NodeView) => void } {
  const providers = useProviderList();
  const available = !!node && hasUplink(node, providers);
  const nodeId = node?.id ?? 0;
  const view = useUplinkStore(s => s.views[nodeId] ?? s.preferred);
  const showView = useUplinkStore(s => s.showView);
  const adoptView = useUplinkStore(s => s.adoptView);
  useEffect(() => { if (available) adoptView(nodeId); }, [available, nodeId, adoptView]);
  return {
    available,
    view: available ? view : 'terminal',
    show: next => {
      showView(nodeId, next);
      useNodeActivityStore.getState().activateNode(nodeId, false, undefined, true);
    },
  };
}
