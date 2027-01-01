import { describe, expect, it } from 'vitest';
import { moveOnPlan, nextNodes, waitReason } from '../../src/components/Circuits/runMoveOn';
import type { CircuitGraph } from '../../src/types/generated/CircuitGraph';
import type { CircuitStepPush } from '../../src/types/generated/CircuitStepPush';

const graph: CircuitGraph = {
  version: 3,
  nodes: [
    { id: 'wait', type: { type: 'await_agent_turn', target_node_id: '$source' } },
    { id: 'gate', type: { type: 'collaborator_check', require_approval: true } },
    { id: 'join', type: { type: 'any_completed' } },
    { id: 'reviewer', type: { type: 'spawn_agent_node', prompt: '', name: 'Code reviewer', provider: null, model: null, effort: null, extra_args: null, timeout_seconds: null } },
    { id: 'nudge', type: { type: 'inject_pty', prompt: 'go on', target_node_id: '$source' } },
  ],
  edges: [
    { from: 'wait', to: 'join', condition: { on_outcome: 'completed' } },
    { from: 'wait', to: 'gate', condition: { on_outcome: 'blocked' } },
    { from: 'gate', to: 'join', condition: 'always' },
    { from: 'join', to: 'reviewer', condition: 'always' },
  ],
};
const nameOf = (id: string) => (id === '$source' ? 'fix-login' : id === 'reviewer' ? 'Code reviewer' : id);
const push = (over: Partial<CircuitStepPush> = {}): CircuitStepPush => ({
  node_id: 'wait', attempt: 1, outcomes: ['completed', 'blocked'], overrides: null, held_by: null,
  starts_next_review: false, ends_review: false, review_again: false, ...over,
});
const withEdges = (...edges: CircuitGraph['edges']): CircuitGraph => ({ ...graph, edges });

describe('moveOnPlan', () => {
  it('names the next visible step and drops "blocked" when it only asks the person to approve', () => {
    expect(nextNodes(graph, 'wait', 'completed')).toEqual({ nodeIds: ['reviewer'], certain: true });
    expect(moveOnPlan(push(), graph, nameOf)).toEqual({
      primary: { outcome: 'completed', label: 'Move on' }, next: 'Code reviewer starts', alternatives: [],
    });
  });

  it('offers one button when every outcome leads to the same step', () => {
    const always = withEdges({ from: 'wait', to: 'reviewer', condition: 'always' });
    expect(moveOnPlan(push({ outcomes: ['completed', 'working', 'blocked'] }), always, nameOf)!.alternatives).toEqual([]);
  });

  it('keeps an outcome that goes somewhere else, and says where', () => {
    const forked = withEdges(
      { from: 'wait', to: 'reviewer', condition: { on_outcome: 'completed' } },
      { from: 'wait', to: 'nudge', condition: { on_outcome: 'working' } },
    );
    expect(moveOnPlan(push({ outcomes: ['completed', 'working'] }), forked, nameOf)!.alternatives)
      .toEqual([{ outcome: 'working', label: 'Not finished: fix-login gets its next instructions' }]);
  });

  it('still moves a step on when finishing is not one of its routes', () => {
    const only = withEdges({ from: 'wait', to: 'nudge', condition: { on_outcome: 'working' } });
    expect(moveOnPlan(push({ outcomes: ['working'] }), only, nameOf)!.primary)
      .toEqual({ outcome: 'working', label: 'Not finished: fix-login gets its next instructions' });
  });

  it('says Buildmesh reads a finished turn rather than promising a new one', () => {
    const spawn = { ...graph, nodes: [...graph.nodes,
      { id: 'verdict', type: { type: 'review_verdict' as const, target_node_id: 'reviewer' } },
      { id: 'classifier', type: { type: 'llm_turn_classifier' as const, target_node_id: 'reviewer' } }] };
    const next = (to: string) => moveOnPlan(push({ node_id: 'reviewer', outcomes: ['completed'] }),
      { ...spawn, edges: [{ from: 'reviewer', to, condition: 'always' as const }] }, nameOf)!.next;
    expect(next('verdict')).toBe("Buildmesh reads Code reviewer's review");
    expect(next('classifier')).toBe("Buildmesh checks Code reviewer's report");
  });

  it('promises nothing when other work decides what happens next', () => {
    const joined: CircuitGraph = { ...graph, nodes: [...graph.nodes, { id: 'all', type: { type: 'all_completed' } }], edges: [
      { from: 'wait', to: 'all', condition: 'always' }, { from: 'nudge', to: 'all', condition: 'always' },
      { from: 'all', to: 'reviewer', condition: 'always' },
    ] };
    expect(moveOnPlan(push(), joined, nameOf)!.next).toBeNull();
    expect(moveOnPlan(push(), withEdges(), nameOf, true)!.next).toBeNull();
    expect(moveOnPlan(push(), withEdges(), nameOf)!.next).toBe('the run finishes');
    const retry: CircuitGraph = { ...graph, nodes: [...graph.nodes, { id: 'retry', type: { type: 'retry_limit', max_retries: 2 } }], edges: [
      { from: 'wait', to: 'reviewer', condition: { on_outcome: 'completed' } },
      { from: 'wait', to: 'retry', condition: { on_outcome: 'working' } },
      { from: 'retry', to: 'nudge', condition: { on_outcome: 'completed' } },
    ] };
    expect(moveOnPlan(push({ outcomes: ['completed', 'working'] }), retry, nameOf)!.alternatives).toEqual([{ outcome: 'working', label: 'Not finished' }]);
  });

  it('says what a review push does, with a remaining round taking precedence', () => {
    expect(moveOnPlan(push({ starts_next_review: true, ends_review: true }), graph, nameOf)!.primary.label).toBe('Start the next review');
    expect(moveOnPlan(push({ ends_review: true }), graph, nameOf)!.primary.label).toBe('End the review');
  });
});

describe('waitReason', () => {
  it('points at the terminal only when acting there is what clears the wait', () => {
    expect(waitReason({ kind: 'human_response_required' }, 'fix-login').inTerminal).toBe(true);
    expect(waitReason({ kind: 'input_draft' }, 'fix-login').inTerminal).toBe(true);
    expect(waitReason({ kind: 'known_work_outstanding' }, 'fix-login'))
      .toEqual({ text: 'fix-login still reports work running in the background. Moving on now starts the next step without it.', inTerminal: false });
  });
});
