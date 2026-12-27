import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useMeshStore } from '../../stores/meshStore';
import { openChannel, openNode, openRun } from './relayActions';

const link = 'relative flex min-h-6 min-w-0 before:absolute before:-inset-x-1 before:inset-y-0 hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan';

interface RelaySourceProps {
  meshId?: number;
  meshName?: string;
  nodeId?: number;
  runId?: number;
  name?: string;
  stacked?: boolean;
  onOpenNode?: (nodeId: number) => void;
}

export function useMeshName(meshId: number | undefined, fallback?: string): string | undefined {
  const known = useMeshStore(state => meshId === undefined ? undefined : state.meshesById.get(meshId)?.name);
  return known ?? fallback ?? (meshId === undefined ? undefined : `Mesh ${meshId}`);
}

export function RelaySource({ meshId, meshName, nodeId, runId, name, stacked, onOpenNode }: RelaySourceProps) {
  const mesh = useMeshName(meshId, meshName);
  const reachable = useAgentNodeStore(state => {
    const node = nodeId === undefined ? undefined : state.nodesById[nodeId];
    return node !== undefined && node.status !== 'archived';
  });
  const open = nodeId !== undefined && reachable ? () => { if (openNode(nodeId)) onOpenNode?.(nodeId); }
    : meshId !== undefined && runId !== undefined ? () => { openRun(meshId, runId); }
      : undefined;
  const place = meshId !== undefined && mesh && <button type="button" title={`Open the Channel for ${mesh}`} onClick={() => openChannel(meshId)}
    className={`${link} ${stacked ? 'items-center @4xl/relay:items-start' : 'items-center'} ${name && !stacked ? 'max-w-[10rem] shrink-0' : ''} text-text-secondary hover:text-text-primary`}><span className="truncate">{mesh}</span></button>;
  if (stacked && name) {
    return <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-meta @4xl/relay:flex-col @4xl/relay:flex-nowrap @4xl/relay:items-start">
      {open
        ? <button type="button" title={`Open ${name}`} onClick={open} className={`${link} max-w-full items-center text-label font-semibold text-text-primary`}><span className="truncate">{name}</span></button>
        : <span title={nodeId === undefined ? name : `${name} is no longer active`} className="flex min-h-6 min-w-0 max-w-full items-center text-label font-semibold text-text-secondary"><span className="truncate">{name}</span></span>}
      {place && <span className="flex min-w-0 max-w-full">{place}</span>}
    </span>;
  }
  return <span className="flex min-w-0 items-center gap-1 text-meta">
    {place}
    {name && mesh && <span aria-hidden className="shrink-0 text-text-muted">/</span>}
    {name && (open
      ? <button type="button" title={`Open ${name}`} onClick={open} className={`${link} items-center font-medium text-text-primary`}><span className="truncate">{name}</span></button>
      : <span title={nodeId === undefined ? name : `${name} is no longer active`} className="min-w-0 truncate font-medium text-text-secondary">{name}</span>)}
  </span>;
}
