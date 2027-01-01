import type { CircuitGraph } from '../../types/generated/CircuitGraph';
import type { CircuitNodeKind } from '../../types/generated/CircuitNodeKind';
import type { CircuitObservationBlocker } from '../../types/generated/CircuitObservationBlocker';
import type { CircuitStepPush } from '../../types/generated/CircuitStepPush';
import type { StepPushOutcome } from '../../types/generated/StepPushOutcome';
import { categoryOf } from './circuitGraphModel';
import { END_REVIEW_LABEL, START_NEXT_REVIEW_LABEL } from './runNextSteps';

type Graph = Pick<CircuitGraph, 'nodes' | 'edges'>;

function isWiring(kind: CircuitNodeKind): boolean {
  return categoryOf(kind) === 'join' || kind.type === 'retry_limit';
}

export interface Destination {
  nodeIds: string[];
  certain: boolean;
}

export function nextNodes(graph: Graph, nodeId: string, outcome: StepPushOutcome): Destination {
  const kinds = new Map(graph.nodes.map((node) => [node.id, node.type] as const));
  const found = new Set<string>();
  const seen = new Set<string>();
  let certain = true;
  const follow = (from: string, result: StepPushOutcome) => {
    for (const edge of graph.edges) {
      if (edge.from !== from) continue;
      if (edge.condition !== 'always' && edge.condition.on_outcome !== result) continue;
      const kind = kinds.get(edge.to);
      if (kind === undefined || seen.has(edge.to)) continue;
      seen.add(edge.to);
      const needsOthers = kind.type !== 'any_completed' && graph.edges.filter((other) => other.to === edge.to).length > 1;
      if (needsOthers || (kind.type === 'retry_limit' && result !== 'completed')) certain = false;
      if (isWiring(kind)) follow(edge.to, 'completed');
      else found.add(edge.to);
    }
  };
  follow(nodeId, outcome);
  return { nodeIds: [...found], certain };
}

export function describeNext(graph: Graph, nodeIds: readonly string[], nameOf: (nodeId: string) => string): string {
  const kinds = new Map(graph.nodes.map((node) => [node.id, node.type] as const));
  const target = (kind: CircuitNodeKind) =>
    'target_node_id' in kind && kind.target_node_id != null ? nameOf(kind.target_node_id) : 'the agent';
  const phrases = nodeIds.map((id) => {
    const kind = kinds.get(id)!;
    switch (kind.type) {
      case 'spawn_agent_node': return `${nameOf(id)} starts`;
      case 'review_verdict': return `Buildmesh reads ${target(kind)}'s review`;
      case 'inject_pty': return `${target(kind)} gets its next instructions`;
      case 'await_agent_turn':
      case 'llm_turn_classifier': return `Buildmesh checks ${target(kind)}'s report`;
      case 'close_agent_node': return `${target(kind)} is closed`;
      case 'collaborator_check': return 'your approval';
      case 'deterministic_verification': return 'verification checks run';
      case 'github_action': return 'a GitHub action runs';
      case 'notify': return 'you get a notification';
      default: return 'the next step runs';
    }
  });
  return phrases.length === 0 ? 'the run finishes' : [...new Set(phrases)].join(', and ');
}

export interface MoveOnChoice {
  outcome: StepPushOutcome;
  label: string;
}

export interface MoveOnPlan {
  primary: MoveOnChoice;
  next: string | null;
  alternatives: MoveOnChoice[];
}

const ALTERNATIVE_LABEL: Record<StepPushOutcome, string> = {
  completed: 'Finished',
  working: 'Not finished',
  blocked: 'Stuck',
};

export function moveOnPlan(push: CircuitStepPush, graph: Graph, nameOf: (nodeId: string) => string, othersActive = false): MoveOnPlan | null {
  const outcome = push.outcomes.includes('completed') ? 'completed' : push.outcomes[0];
  if (outcome === undefined) return null;
  const kinds = new Map(graph.nodes.map((node) => [node.id, node.type] as const));
  const leadsTo = (result: StepPushOutcome) => nextNodes(graph, push.node_id, result);
  const key = (ids: readonly string[]) => [...ids].sort().join('\n');
  const destination = leadsTo(outcome);
  const describe = ({ nodeIds, certain }: Destination) =>
    certain && (nodeIds.length > 0 || !othersActive) ? describeNext(graph, nodeIds, nameOf) : null;
  const named = (result: StepPushOutcome, to: Destination) => {
    const then = describe(to);
    return { outcome: result, label: then === null ? ALTERNATIVE_LABEL[result] : `${ALTERNATIVE_LABEL[result]}: ${then}` };
  };
  const alternatives = push.outcomes.filter((result) => result !== outcome)
    .map((result) => ({ result, to: leadsTo(result) }))
    .filter(({ to: { nodeIds } }) => nodeIds.length > 0 && key(nodeIds) !== key(destination.nodeIds)
      && !nodeIds.every((id) => kinds.get(id)?.type === 'collaborator_check'))
    .map(({ result, to }) => named(result, to));
  if (outcome !== 'completed') return { primary: named(outcome, destination), next: null, alternatives };
  if (push.starts_next_review) return { primary: { outcome, label: START_NEXT_REVIEW_LABEL }, next: null, alternatives };
  if (push.ends_review) return { primary: { outcome, label: END_REVIEW_LABEL }, next: null, alternatives };
  return { primary: { outcome, label: 'Move on' }, next: describe(destination), alternatives };
}

export interface WaitReason {
  text: string;
  inTerminal: boolean;
}

export function waitReason(blocker: CircuitObservationBlocker, agent: string): WaitReason {
  const wait = (text: string, inTerminal = false): WaitReason => ({ text, inTerminal });
  switch (blocker.kind) {
    case 'human_response_required':
      return wait(`${agent} asked a question or needs a permission. Answer it in the terminal and the run carries on.`, true);
    case 'input_draft':
      return wait(`There is an unsent message in ${agent}'s terminal. Send or clear it and the run carries on.`, true);
    case 'input_uncertain':
    case 'input_paste':
      return wait(`There may be unsent text in ${agent}'s terminal. Send or clear it and the run carries on.`, true);
    case 'process_unavailable':
      return wait(`${agent} has stopped. Open it to start it again.`, true);
    case 'known_work_outstanding':
      return wait(`${agent} still reports work running in the background. Moving on now starts the next step without it.`);
    case 'report_unavailable':
    case 'report_superseded':
      return wait(`${agent} has not reported back on this step yet.`);
    case 'result_file_unavailable':
      return wait(`Buildmesh can't read ${agent}'s result file.`);
    case 'session_identity_unavailable':
      return wait(`Buildmesh hasn't connected to ${agent}'s session yet.`);
    case 'pr_review_checkout_unverified':
      return wait(`Buildmesh couldn't check that ${agent} reviewed the latest pushed commit.`);
    case 'lifecycle_evidence_unavailable':
    case 'evidence_conflict':
      return wait(`Buildmesh is getting mixed signals about whether ${agent} has finished.`);
    case 'turn_completion_unobservable':
      return wait(`Buildmesh can't tell when ${agent} finishes. Move on once you can see it has.`);
  }
}
