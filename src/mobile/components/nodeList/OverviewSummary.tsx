import type { AgentNode, Mesh, NodeCircuitRun, Provider } from '../../api';

import { nodeInputContext } from '../../../lib/status';
import { SectionHeading } from './SectionHeading';
import { NodeRow } from './NodeRow';

export type AgentFilter = 'all' | 'attention' | 'running';

/**
 * The strip at the top of the Agents screen: three counts that are also the
 * list's filter. Tapping a count narrows the list to it; tapping the selected
 * one goes back to everything. It replaces a separate Overview screen whose
 * tiles only navigated to a filtered Work screen.
 */
export function SummaryStrip({ attentionCount, runningCount, totalCount, filter, setFilter }: {
  attentionCount: number; runningCount: number; totalCount: number;
  filter: AgentFilter; setFilter: (filter: AgentFilter) => void;
}) {
  const segments: Array<[AgentFilter, number, string]> = [
    ['attention', attentionCount, 'Need you'],
    ['running', runningCount, 'Running'],
    ['all', totalCount, 'All'],
  ];
  return (
    <div className="summary-strip" role="group" aria-label="Filter agents" data-testid="summary-strip">
      {segments.map(([value, count, label]) => (
        <button
          key={value}
          type="button"
          aria-pressed={filter === value}
          data-testid={`summary-${value}`}
          onClick={() => setFilter(filter === value ? 'all' : value)}
        >
          <strong className={value === 'attention' && count > 0 ? 'needs-you' : undefined}>{count}</strong>
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}

/** Nodes that failed or stopped reporting, listed before anything else. */
export function ProblemSection({ problemNodes, meshes, providers, circuitRuns, onOpenNode }: {
  problemNodes: AgentNode[]; meshes: Mesh[]; providers: Provider[]; circuitRuns: Map<number, NodeCircuitRun>;
  onOpenNode: (node: AgentNode, prompt?: string) => void;
}) {
  if (problemNodes.length === 0) return null;
  return (
    <section aria-label="Problems" className="problem-section">
      <SectionHeading color="var(--red)">Check these first</SectionHeading>
      {problemNodes.map((node) => (
        <div key={node.id} className="problem-item">
          <NodeRow
            node={node}
            meshName={meshes.find((mesh) => mesh.id === node.mesh_id)?.name}
            providers={providers}
            circuitRun={circuitRuns.get(node.id)}
            onClick={() => onOpenNode(node, nodeInputContext(node))}
          />
          <p>
            {node.status === "error"
              ? "Agent reported an error. Open details to investigate."
              : "Status reporting needs checking. Activity may be out of date."}
          </p>
        </div>
      ))}
    </section>
  );
}
