import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useMeshStore } from '../../stores/meshStore';
import { openChannel, openNode, openRun } from './relayActions';

const link = 'relative flex min-h-6 min-w-0 items-center before:absolute before:-inset-x-1 before:inset-y-0 hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan';

interface RelaySourceProps {
  meshId?: number;
  meshName?: string;
  nodeId?: number;
  runId?: number;
  name?: string;
}

export function useMeshName(meshId: number | undefined, fallback?: string): string | undefined {
  const known = useMeshStore(state => meshId === undefined ? undefined : state.meshesById.get(meshId)?.name);
  return known ?? fallback ?? (meshId === undefined ? undefined : `Mesh ${meshId}`);
}

export function RelaySource({ meshId, meshName, nodeId, runId, name }: RelaySourceProps) {
  const mesh = useMeshName(meshId, meshName);
  const reachable = useAgentNodeStore(state => {
    const node = nodeId === undefined ? undefined : state.nodesById[nodeId];
    return node !== undefined && node.status !== 'archived';
  });
  const open = nodeId !== undefined && reachable ? () => { openNode(nodeId); }
    : meshId !== undefined && runId !== undefined ? () => { openRun(meshId, runId); }
      : undefined;
  return <span className="flex min-w-0 items-center gap-1 text-meta">
    {meshId !== undefined && mesh && <button type="button" title={`Open the Channel for ${mesh}`} onClick={() => openChannel(meshId)}
      className={`${link} ${name ? 'max-w-[10rem] shrink-0' : ''} text-text-secondary hover:text-text-primary`}><span className="truncate">{mesh}</span></button>}
    {name && mesh && <span aria-hidden className="shrink-0 text-text-muted">/</span>}
    {name && (open
      ? <button type="button" title={`Open ${name}`} onClick={open} className={`${link} font-medium text-text-primary`}><span className="truncate">{name}</span></button>
      : <span title={nodeId === undefined ? name : `${name} is no longer active`} className="min-w-0 truncate font-medium text-text-secondary">{name}</span>)}
  </span>;
}
