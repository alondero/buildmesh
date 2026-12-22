import { describe, expect, it, vi } from 'vitest';
import { overviewTabStatus } from '../../src/components/AgentNodeView/overviewTabStatus';
import { reviewRoundLabel } from '../../src/components/Circuits/ReviewRoundLimit';
import type { CircuitAgentOwnership } from '../../src/types/generated/CircuitAgentOwnership';
import type { CircuitRunOverview } from '../../src/types/generated/CircuitRunOverview';
import type { RunOverviewState } from '../../src/components/Circuits/useCircuitRunOverview';

const ownership: CircuitAgentOwnership = {
  node_id: 42, run_id: 91, circuit_id: 3, circuit_name: 'Parser review', state: 'running', parent_node_id: null,
};
const overview: CircuitRunOverview = {
  circuit_name: 'Parser review', review_round_limit: 5, review_round_budget: 5,
  run: { id: 91, circuit_id: 3, mesh_id: 7, source_agent_node_id: 42, trigger_identity: 'manual:42',
    state: 'running', context_json: '{"retry.attempt":"2"}', created_at: '', updated_at: '', attention_dismissed_at: null },
  graph: { version: 3, nodes: [{ id: 'await_source', type: { type: 'await_agent_turn', target_node_id: 'source' } }], edges: [] },
  steps: [{ id: 1, run_id: 91, node_id: 'await_source', status: 'running', attempt: 1, agent_node_id: 42,
    outcome: null, error_message: null, started_at: '', completed_at: null }],
  attention: { revision: 1, checkpoints: [], pushes: [] },
};
const resource = (overrides: Partial<RunOverviewState> = {}): RunOverviewState => ({ overview, error: null, refresh: vi.fn(), ...overrides });

describe('Overview tab circuit status', () => {
  it('has nothing to say for a card without a circuit run', () => {
    expect(overviewTabStatus(undefined, resource({ overview: null }))).toBeNull();
  });

  it('labels the tab with run state and round, and keeps the detail for the tooltip', () => {
    const status = overviewTabStatus(ownership, resource());
    expect(status?.label).toBe('Running · 2/5');
    expect(status?.detail).toContain('Parser review');
    expect(status?.detail).toContain('Round 2 of 5');
    expect(status?.detail).toContain('Await task');
  });

  it('omits the round when the run has none', () => {
    const status = overviewTabStatus(ownership, resource({
      overview: { ...overview, review_round_limit: undefined, review_round_budget: undefined, run: { ...overview.run, context_json: '{}' } },
    }));
    expect(status?.label).toBe('Running');
  });

  it('identifies the source of a built-in review instead of repeating the shared preset name', () => {
    const status = overviewTabStatus(ownership, resource({
      overview: { ...overview, circuit_name: 'Agent review', run: { ...overview.run,
        context_json: '{"source.review_preset":"1","source.name":"Fix parser"}',
      } },
    }));
    expect(status?.detail).toContain('Review: Fix parser');
  });

  it('shortens an unlimited round limit', () => {
    const status = overviewTabStatus(ownership, resource({
      overview: { ...overview, review_round_limit: 0, review_round_budget: 0, run: { ...overview.run, context_json: '{"retry.attempt":"7"}' } },
    }));
    expect(status?.label).toBe('Running · 7/∞');
    expect(status?.detail).toContain('Round 7 of unlimited');
  });

  it('takes a finished run\'s limit from the backend, not from the last retry gate', () => {
    const status = overviewTabStatus(ownership, resource({
      overview: { ...overview, review_round_limit: undefined, review_round_budget: 4, run: { ...overview.run,
        state: 'failed', context_json: '{"retry.attempt":"2","retry.max_retries":"9"}' } },
    }));
    expect(status?.detail).toContain('Round 2 of 4');
  });

  describe('a finished review whose context has no round', () => {
    const finished = (steps: CircuitRunOverview['steps']) => overviewTabStatus(ownership, resource({
      overview: { ...overview, review_round_limit: undefined, review_round_budget: 3, steps,
        graph: { version: 3, nodes: [{ id: 'verdict', type: { type: 'review_verdict', target_node_id: 'reviewer' } }], edges: [] },
        run: { ...overview.run, state: 'completed', context_json: '{}' } },
    }));
    const verdict = { ...overview.steps[0], node_id: 'verdict', status: 'completed' as const };

    it('shows the first round when it was approved on the first pass', () => {
      const status = finished([verdict]);
      expect(status?.label).toMatch(/ · 1\/3$/);
      expect(status?.detail).toContain('Round 1 of 3');
    });

    it('takes the round from the review step once the context was pruned', () => {
      expect(finished([{ ...verdict, attempt: 3 }])?.label).toMatch(/ · 3\/3$/);
    });

    it('shows no round when the run ended before any review', () => {
      expect(finished([])?.label).not.toContain('/');
    });
  });

  it('reads a zero the worker recorded as the one round it allowed', () => {
    expect(reviewRoundLabel({ 'retry.attempt': '1', 'retry.max_retries': '0' })).toBe('Round 1 of 1');
    expect(reviewRoundLabel({ 'retry.attempt': '1', 'retry.max_retries': '0' }, 1)).toBe('Round 1 of 1');
    expect(reviewRoundLabel({ 'retry.attempt': '1', 'review.round_limit': '0' })).toBe('Round 1 of unlimited');
  });

  it('keeps the known ownership state while details load, and reports a failed refresh', () => {
    const loading = overviewTabStatus(ownership, resource({ overview: null }));
    expect(loading?.label).toBe('Running');
    expect(loading?.detail).toContain('Loading circuit details');
    const failed = overviewTabStatus(ownership, resource({ overview: null, error: 'Connection lost' }));
    expect(failed?.label).toBe('Running');
    expect(failed?.detail).toContain('Could not refresh circuit: Connection lost');
    expect(failed?.detail).not.toContain('Loading');
  });

  it('follows the live run state over the ownership snapshot', () => {
    const status = overviewTabStatus(ownership, resource({ overview: { ...overview, run: { ...overview.run, state: 'paused' } } }));
    expect(status?.label).toBe('Paused · 2/5');
  });
});
