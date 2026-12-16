import type { AgentNode } from '../../types/generated/AgentNode';
import type { CircuitAgentOwnership } from '../../types/generated/CircuitAgentOwnership';
import { structuralEqual } from '../../lib/structuralEqual';

type ReconciledKey = keyof Omit<AgentNode, 'id'>;
const AGENT_NODE_RECONCILE_SCHEMA: Record<ReconciledKey, true> = {
  mesh_id: true,
  name: true,
  path: true,
  branch: true,
  worktree_name: true,
  env: true,
  provider: true,
  status: true,
  cli_session_id: true,
  use_worktree: true,
  is_pinned: true,
  position: true,
  created_at: true,
  status_changed_at: true,
  source_issue: true,
  source_pr: true,
  head_repo_owner: true,
  head_repo_clone_url: true,
  source_pr_pinned_sha: true,
  signal_health: true,
  lifecycle: true,
  worktree_path: true,
  project_scope: true,
  launch_configuration: true,
};
const AGENT_NODE_RECONCILE_FIELDS = Object.keys(
  AGENT_NODE_RECONCILE_SCHEMA,
) as ReadonlyArray<ReconciledKey>;

export function shallowEqualAgentNode(a: AgentNode, b: AgentNode): boolean {
  for (const k of AGENT_NODE_RECONCILE_FIELDS) {
    if (k === 'launch_configuration' || k === 'lifecycle') {
      if (!structuralEqual(a[k], b[k])) return false;
      continue;
    }
    if (a[k] !== b[k]) return false;
  }
  return true;
}

type OwnershipReconciledKey = keyof CircuitAgentOwnership;
const CIRCUIT_OWNERSHIP_RECONCILE_SCHEMA: Record<OwnershipReconciledKey, true> = {
  node_id: true,
  run_id: true,
  circuit_id: true,
  circuit_name: true,
  state: true,
  parent_node_id: true,
};
const CIRCUIT_OWNERSHIP_RECONCILE_FIELDS = Object.keys(
  CIRCUIT_OWNERSHIP_RECONCILE_SCHEMA,
) as ReadonlyArray<OwnershipReconciledKey>;

function shallowEqualOwnership(a: CircuitAgentOwnership, b: CircuitAgentOwnership): boolean {
  for (const k of CIRCUIT_OWNERSHIP_RECONCILE_FIELDS) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

export function reconcileOwnerships(
  current: Readonly<Record<number, CircuitAgentOwnership>>,
  rows: readonly CircuitAgentOwnership[],
): { ownerships: Record<number, CircuitAgentOwnership>; changed: boolean } {
  const ownerships: Record<number, CircuitAgentOwnership> = {};
  let changed = Object.keys(current).length !== rows.length;
  for (const ownership of rows) {
    const prior = current[ownership.node_id];
    const unchanged = prior !== undefined && shallowEqualOwnership(prior, ownership);
    ownerships[ownership.node_id] = unchanged ? prior : ownership;
    if (!unchanged) changed = true;
  }
  return { ownerships, changed };
}
