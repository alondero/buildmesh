import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { emit } from '@tauri-apps/api/event';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useNodeActivityStore } from '../../src/stores/nodeActivityStore';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { NodeCard } from '../../src/components/AgentNodeView/NodeCard';
import { CircuitRunOverview } from '../../src/components/Circuits/CircuitRunOverview';
import { continueCircuitReview, setCircuitReviewRoundLimit, startCircuitRunNow } from '../../src/lib/tauri/circuit';
import { reviewContinuation } from './helpers/reviewContinuation';
import { circuitRunOverview, pushCircuitStep, recordCircuitOutcome } from '../../src/lib/tauri/circuitEvidence';
import { approveCircuitStep, cancelCircuitRun, pauseCircuitRun, resumeCircuitRun } from '../../src/lib/tauri';
import { nodeIdentity } from '../../src/lib/nodeIdentity';
import type { CircuitRunOverview as Overview } from '../../src/types/generated/CircuitRunOverview';
import type { AutopilotCircuitRunStep } from '../../src/types/generated/AutopilotCircuitRunStep';
import type { CircuitGraph } from '../../src/types/generated/CircuitGraph';
import type { AgentNode } from '../../src/types/generated/AgentNode';

vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, attributes: {}, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn() }),
}));
vi.mock('../../src/components/AgentNodeView/nodeDrag', () => ({ NodeDropCue: () => null }));
const { disposeUtility } = vi.hoisted(() => ({ disposeUtility: vi.fn() }));
vi.mock('../../src/components/Terminal/Terminal', () => ({
  AgentTerminal: ({ nodeId }: { nodeId: number }) => <textarea aria-label={`Agent ${nodeId}`} />,
  terminalManager: { getInstance: () => null },
}));
vi.mock('../../src/components/Terminal/BuildRunTerminalRegistry', () => ({
  buildRunTerminalManager: { dispose: disposeUtility, getInstance: () => null },
}));
vi.mock('../../src/components/AgentNodeView/GridNodeHeader', () => ({
  GridNodeHeader: ({ titleNodeId }: { titleNodeId: number }) => <div>Title {titleNodeId}</div>,
}));
vi.mock('../../src/components/Circuits/CircuitEvidenceHistory', () => ({
  CircuitEvidenceHistory: () => <div>History</div>,
}));
vi.mock('../../src/lib/tauri/circuitEvidence', () => ({
  circuitRunOverview: vi.fn(),
  pushCircuitStep: vi.fn(),
  circuitRunAttention: vi.fn(() => new Promise(() => {})),
  recordCircuitOutcome: vi.fn(),
  recoverFailedCircuitRun: vi.fn(),
  circuitRunHistory: vi.fn(),
}));

vi.mock('../../src/lib/tauri', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/lib/tauri')>(),
  approveCircuitStep: vi.fn(() => Promise.resolve()),
  pauseCircuitRun: vi.fn(() => Promise.resolve()),
  resumeCircuitRun: vi.fn(() => Promise.resolve()),
  cancelCircuitRun: vi.fn(() => Promise.resolve()),
}));

vi.mock('../../src/lib/tauri/circuit', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/lib/tauri/circuit')>(),
  setCircuitReviewRoundLimit: vi.fn(),
  continueCircuitReview: vi.fn(),
  startCircuitRunNow: vi.fn(() => Promise.resolve()),
}));

const node = (id: number, overrides: Partial<AgentNode> = {}): AgentNode => ({
  id, mesh_id: 1, name: `Agent ${id}`, status: 'running', provider: 'terminal',
  path: '/repo', branch: 'main', env: 'windows', use_worktree: false, position: id,
  created_at: '', cli_session_id: null, worktree_name: null, is_pinned: false,
  source_issue: null, source_pr: null, head_repo_owner: null, head_repo_clone_url: null,
  source_pr_pinned_sha: null, signal_health: null, worktree_path: null, ...overrides,
});

const graph: CircuitGraph = {
  version: 3,
  nodes: [
    { id: 'trigger', type: { type: 'manual' } },
    { id: 'implement', type: { type: 'spawn_agent_node', prompt: 'do it', name: 'Implement', provider: null, model: null, effort: null, extra_args: null, timeout_seconds: null } },
    { id: 'await', type: { type: 'await_agent_turn', target_node_id: 'implement' } },
    { id: 'done', type: { type: 'notify', message: 'done' } },
    { id: 'nudge', type: { type: 'notify', message: 'nudge' } },
  ],
  edges: [
    { from: 'trigger', to: 'implement', condition: 'always' },
    { from: 'implement', to: 'await', condition: 'always' },
    { from: 'await', to: 'done', condition: { on_outcome: 'completed' } },
    { from: 'await', to: 'nudge', condition: { on_outcome: 'working' } },
  ],
};

const step = (node_id: string, status: string, over: Partial<AutopilotCircuitRunStep> = {}): AutopilotCircuitRunStep => ({
  id: 1, run_id: 10, node_id, agent_node_id: null, status, attempt: 1,
  outcome: status === 'completed' ? 'completed' : null, error_message: null,
  started_at: '2026-10-15 10:00:00', completed_at: status === 'completed' ? '2026-10-15 10:04:00' : null, ...over,
});

const overview = (over: Partial<Overview> = {}): Overview => ({
  run: {
    id: 10, circuit_id: 3, mesh_id: 1, source_agent_node_id: null, trigger_identity: 'manual:1',
    state: 'running', context_json: '{}', created_at: '2026-10-15 10:00:00',
    updated_at: '2026-10-15 10:05:00', attention_dismissed_at: null,
  },
  steps: [
    step('trigger', 'completed'),
    step('implement', 'completed', { agent_node_id: 1 }),
    step('await', 'running'),
  ],
  circuit_name: 'Fix loop',
  graph,
  attention: {
    revision: 41,
    checkpoints: [],
    pushes: [{
      node_id: 'await', attempt: 1, outcomes: ['completed', 'working'],
      overrides: 'The harness reports unfinished child or background work. Waiting for its completion evidence.',
      held_by: { kind: 'known_work_outstanding' },
      starts_next_review: false, ends_review: false, review_again: false,
    }],
  },
  ...over,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function card() {
  return <NodeCard nodeId={1} isActive
    onActivate={(id, utility, mode) => useNodeActivityStore.getState().activateNode(id, utility, mode)} />;
}

beforeEach(() => {
  useUIStore.setState({ pendingCircuitRunFocus: null });
  useMeshStore.setState({ selectedMeshId: 1 });
  vi.mocked(continueCircuitReview).mockReset();
  vi.mocked(setCircuitReviewRoundLimit).mockReset();
  vi.mocked(startCircuitRunNow).mockClear();
  vi.mocked(circuitRunOverview).mockReset();
  vi.mocked(pushCircuitStep).mockReset();
  disposeUtility.mockClear();
  useAgentNodeStore.setState({
    nodeIds: [1], nodesById: { 1: node(1) }, activeNodeId: 1, closingNodeIds: new Set(), semanticTurns: {},
    circuitOwnerships: { 1: { node_id: 1, run_id: 10, circuit_id: 3, circuit_name: 'Fix loop', state: 'running', parent_node_id: null } },
  });
  useNodeActivityStore.setState({ selections: {}, utilities: {}, groups: [] });
});

describe('Overview tab on a circuit card', () => {
  it.each([1, 3, 10])('extends an exhausted review by %i rounds directly from Overview', async (additionalRounds) => {
    const failed = overview({ review_continuation: reviewContinuation() });
    failed.run.state = 'failed';
    const pending = deferred<number>();
    vi.mocked(continueCircuitReview).mockReturnValue(pending.promise);
    const onChanged = vi.fn();
    const onRefresh = vi.fn();
    const view = render(<CircuitRunOverview overview={failed} error={null} onChanged={onChanged}
      onRefresh={onRefresh} onOpenAgent={vi.fn()} agentName={() => null} />);
    const select = screen.getByRole('combobox', { name: 'Additional review rounds' });
    fireEvent.change(select, { target: { value: String(additionalRounds) } });
    const button = screen.getByRole('button', { name: `Review again · +${additionalRounds} ${additionalRounds === 1 ? 'round' : 'rounds'}` });
    fireEvent.click(button);
    expect(continueCircuitReview).toHaveBeenCalledWith(10, additionalRounds);
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(select.hasAttribute('disabled')).toBe(true);
    fireEvent.click(button);
    expect(continueCircuitReview).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(10));
    expect(useUIStore.getState().pendingCircuitRunFocus).toBeNull();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(onRefresh).toHaveBeenCalledOnce();
    view.rerender(<CircuitRunOverview overview={{ ...failed, run: { ...failed.run, state: 'running' },
      review_continuation: reviewContinuation({ available: false, refusal_reason: 'run_not_failed' }) }}
      error={null} onChanged={onChanged} onRefresh={onRefresh} onOpenAgent={vi.fn()} agentName={() => null} />);
    expect(screen.queryByRole('combobox', { name: 'Additional review rounds' })).toBeNull();
  });

  it('reveals the live run returned when continuation reuses another review', async () => {
    const failed = overview({ review_continuation: reviewContinuation({ target_run_id: 20 }) });
    failed.run.state = 'failed';
    vi.mocked(continueCircuitReview).mockResolvedValue(20);
    render(<CircuitRunOverview overview={failed} error={null} onChanged={vi.fn()}
      onRefresh={vi.fn()} onOpenAgent={vi.fn()} agentName={() => null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review again · +1 round' }));
    await waitFor(() => expect(useUIStore.getState().pendingCircuitRunFocus).toBe(20));
  });

  it.each(['unmounted', 'different run', 'different mesh'])(
    'does not reveal a delayed continuation after switching to %s', async (destination) => {
      const failed = overview({ review_continuation: reviewContinuation({ target_run_id: 20 }) });
      failed.run.state = 'failed';
      const pending = deferred<number>();
      vi.mocked(continueCircuitReview).mockReturnValue(pending.promise);
      const props = { error: null, onChanged: vi.fn(), onRefresh: vi.fn(), onOpenAgent: vi.fn(), agentName: () => null };
      const view = render(<CircuitRunOverview overview={failed} {...props} />);
      fireEvent.click(screen.getByRole('button', { name: 'Review again · +1 round' }));
      if (destination === 'unmounted') view.unmount();
      else if (destination === 'different run') view.rerender(<CircuitRunOverview overview={{ ...failed, run: { ...failed.run, id: 30 } }} {...props} />);
      else useMeshStore.setState({ selectedMeshId: 2 });
      await act(async () => pending.resolve(20));
      expect(useUIStore.getState().pendingCircuitRunFocus).toBeNull();
    },
  );

  it('keeps the failed review and a retryable error when continuation fails', async () => {
    const failed = overview({ review_continuation: reviewContinuation() });
    failed.run.state = 'failed';
    vi.mocked(continueCircuitReview).mockRejectedValue('The retained reviewer is unavailable.');
    const onChanged = vi.fn();
    render(<CircuitRunOverview overview={failed} error={null} onChanged={onChanged}
      onRefresh={vi.fn()} onOpenAgent={vi.fn()} agentName={() => null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review again · +1 round' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'The retained reviewer is unavailable.');
    expect(screen.getByTestId('run-overview-10').getAttribute('data-run-state')).toBe('failed');
    expect(screen.getByRole('button', { name: 'Review again · +1 round' }).hasAttribute('disabled')).toBe(false);
    expect(onChanged).not.toHaveBeenCalled();
    expect(useUIStore.getState().pendingCircuitRunFocus).toBeNull();
  });

  it.each([undefined, reviewContinuation({ available: false, refusal_reason: 'source_missing' })])(
    'does not infer permission to extend a failed review', (review_continuation) => {
      const failed = overview({ review_continuation });
      failed.run.state = 'failed';
      render(<CircuitRunOverview overview={failed} error={null} onChanged={vi.fn()}
        onRefresh={vi.fn()} onOpenAgent={vi.fn()} agentName={() => null} />);
      expect(screen.queryByRole('combobox', { name: 'Additional review rounds' })).toBeNull();
    },
  );

  it('changes review rounds on a paused run, shows pending and errors, and refreshes saved values', async () => {
    const review = overview();
    review.review_round_limit = 5;
    review.review_round_budget = 5;
    review.run.state = 'paused';
    review.run.context_json = '{"retry.attempt":"4","retry.max_retries":"5"}';
    review.graph = { version: 3, nodes: [
      { id: 'verdict', type: { type: 'review_verdict', target_node_id: 'reviewer' } },
      { id: 'retry', type: { type: 'retry_limit', max_retries: 5 } },
    ], edges: [{ from: 'verdict', to: 'retry', condition: 'always' }, { from: 'retry', to: 'verdict', condition: 'always' }] };
    const pending = deferred<void>();
    vi.mocked(setCircuitReviewRoundLimit).mockReturnValueOnce(pending.promise);
    const onRefresh = vi.fn();
    const onChanged = vi.fn();
    const props = { error: null, onRefresh, onChanged, onOpenAgent: vi.fn(), agentName: () => null };
    const view = render(<CircuitRunOverview {...props} overview={review} />);
    const select = screen.getByRole('combobox', { name: 'Round limit' }) as HTMLSelectElement;
    expect(select.value).toBe('5');
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Unlimited']);
    fireEvent.change(select, { target: { value: '1' } });
    expect(setCircuitReviewRoundLimit).toHaveBeenCalledWith(10, 1);
    expect(select.disabled).toBe(true);
    await act(async () => pending.resolve());
    expect(onChanged).toHaveBeenCalledOnce();
    expect(onRefresh).toHaveBeenCalledOnce();
    review.run.context_json = '{"retry.attempt":"4","review.round_limit":"1"}';
    review.review_round_limit = 1;
    review.review_round_budget = 1;
    view.rerender(<CircuitRunOverview {...props} overview={{ ...review }} />);
    expect(select.value).toBe('1');
    vi.mocked(setCircuitReviewRoundLimit).mockRejectedValueOnce(new Error('Could not save rounds'));
    fireEvent.change(select, { target: { value: '0' } });
    expect((await screen.findByRole('alert')).textContent).toContain('Could not save rounds');
    expect(select.value).toBe('1');
    expect(select.disabled).toBe(false);
    review.run.context_json = '{"retry.attempt":"12","retry.max_retries":"unlimited","review.round_limit":"0"}';
    review.review_round_limit = 0;
    review.review_round_budget = 0;
    review.steps = [step('verdict', 'running', { attempt: 12 })];
    view.rerender(<CircuitRunOverview {...props} overview={{ ...review }} />);
    expect(select.value).toBe('0');
    expect(screen.getByTestId('run-review-rounds-caption').textContent).toBe('Round 12 of unlimited · Reviewing now');
    view.rerender(<CircuitRunOverview {...props} overview={{ ...review, run: { ...review.run, state: 'completed' } }} />);
    expect(screen.queryByRole('combobox', { name: 'Round limit' })).toBeNull();
  });
  it('leads the tab strip, never steals the terminal, and switches back without disposing anything', async () => {
    vi.mocked(circuitRunOverview).mockResolvedValue(overview());
    render(card());
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0].getAttribute('aria-label')).toContain('Circuit run overview');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();

    fireEvent.click(tabs[0]);
    expect(await screen.findByTestId('run-overview-10')).toBeTruthy();
    expect(screen.queryByLabelText('Agent 1')).toBeNull();
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('activity-1-overview');

    fireEvent.click(screen.getByRole('tab', { name: /^Agent/ }));
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();
    expect(disposeUtility).not.toHaveBeenCalled();
  });

  it('carries circuit status on the Overview tab instead of a strip above the terminal', async () => {
    vi.mocked(circuitRunOverview).mockResolvedValue(overview({
      review_round_limit: 5, review_round_budget: 5,
      run: { ...overview().run, context_json: '{"retry.attempt":"2"}' },
    }));
    render(card());
    const tab = screen.getAllByRole('tab')[0];
    await waitFor(() => expect(tab.textContent).toContain('Running · 2/5'));
    expect(tab.getAttribute('title')).toContain('Fix loop');
    expect(tab.getAttribute('title')).toContain('Round 2 of 5');
    // Let the card's lazy chunks settle before asserting the strip is absent.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
    expect(screen.queryByRole('region', { name: 'Node review circuit' })).toBeNull();
    expect(screen.queryByText('View circuit')).toBeNull();
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();
    fireEvent.click(tab);
    expect(await screen.findByTestId('run-overview-10')).toBeTruthy();
    expect(circuitRunOverview).toHaveBeenCalledTimes(1);
  });

  it('puts the terminal directly under the title bar when no circuit is attached', async () => {
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    render(card());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByText('No circuit attached')).toBeNull();
    const panel = document.getElementById('activity-panel-1');
    expect(panel?.previousElementSibling?.textContent).toBe('Title 1');
  });

  it('keeps showing the Overview when a click inside it activates the card', async () => {
    vi.mocked(circuitRunOverview).mockResolvedValue(overview());
    render(<NodeCard nodeId={1} isActive={false}
      onActivate={(id, utility, mode) => useNodeActivityStore.getState().activateNode(id, utility, mode)} />);
    fireEvent.click(screen.getAllByRole('tab')[0]);
    act(() => useAgentNodeStore.getState().setActiveNode(null));
    fireEvent.click(await screen.findByText('Fix loop'));
    expect(screen.getByTestId('run-overview-10')).toBeTruthy();
    expect(useAgentNodeStore.getState().activeNodeId).toBe(1);
  });

  it('badges the tab only when the run needs a person', async () => {
    vi.mocked(circuitRunOverview).mockResolvedValue(overview());
    const view = render(card());
    await waitFor(() => expect(circuitRunOverview).toHaveBeenCalledWith(10));
    expect(screen.queryByTestId('activity-overview-badge-1')).toBeNull();
    view.unmount();

    vi.mocked(circuitRunOverview).mockResolvedValue(overview({
      steps: [step('trigger', 'completed'), step('implement', 'blocked')],
    }));
    render(card());
    expect(await screen.findByTestId('activity-overview-badge-1')).toBeTruthy();
  });

  it('survives a backend answer that is not an overview', async () => {
    // A mock or a skewed build can answer with anything; the card must not crash.
    vi.mocked(circuitRunOverview).mockResolvedValue({} as Overview);
    render(card());
    fireEvent.click(screen.getAllByRole('tab')[0]);
    expect(await screen.findByText(/did not return a circuit run overview/i)).toBeTruthy();
  });

  it('refreshes for its own run only, and an older read never overwrites a newer one', async () => {
    const first = deferred<Overview>();
    const second = deferred<Overview>();
    vi.mocked(circuitRunOverview).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(card());
    fireEvent.click(screen.getAllByRole('tab')[0]);
    await act(async () => { await emit('circuit-run-updated', { run_id: 99, state: 'running' }); });
    expect(circuitRunOverview).toHaveBeenCalledTimes(1);
    await act(async () => { await emit('circuit-run-updated', { run_id: 10, state: 'paused' }); });
    expect(circuitRunOverview).toHaveBeenCalledTimes(2);

    const paused = overview();
    paused.run = { ...paused.run, state: 'paused' };
    await act(async () => { second.resolve(paused); });
    await act(async () => { first.resolve(overview()); });
    expect(screen.getByTestId('run-overview-state').textContent).toBe('Paused');
  });
});

describe('Overview panel', () => {
  const props = {
    error: null, onRefresh: vi.fn(), onChanged: vi.fn(), onOpenAgent: vi.fn(),
    agentName: (id: number) => `Agent ${id}`,
  };

  const reviewGraph: CircuitGraph = {
    version: 3,
    nodes: [
      { id: 'trigger', type: { type: 'manual' } },
      { id: 'source', type: { type: 'await_agent_turn', target_node_id: '$source' } },
      { id: 'reviewer', type: { type: 'spawn_agent_node', prompt: 'review', name: 'Code reviewer', provider: null, model: null, effort: null, extra_args: null, timeout_seconds: null } },
      { id: 'verdict', type: { type: 'review_verdict', target_node_id: 'reviewer' } },
      { id: 'feedback', type: { type: 'inject_pty', prompt: 'fix', target_node_id: '$source' } },
      { id: 'fixes', type: { type: 'await_agent_turn', target_node_id: '$source' } },
      { id: 'retry', type: { type: 'retry_limit', max_retries: 3 } },
      { id: 'again', type: { type: 'inject_pty', prompt: 'again', target_node_id: 'reviewer' } },
      { id: 'merge', type: { type: 'inject_pty', prompt: 'merge', target_node_id: '$source' } },
    ],
    edges: [
      { from: 'trigger', to: 'source', condition: 'always' },
      { from: 'source', to: 'reviewer', condition: { on_outcome: 'completed' } },
      { from: 'reviewer', to: 'verdict', condition: 'always' },
      { from: 'verdict', to: 'feedback', condition: { on_outcome: 'working' } },
      { from: 'feedback', to: 'fixes', condition: 'always' },
      { from: 'fixes', to: 'retry', condition: { on_outcome: 'completed' } },
      { from: 'retry', to: 'again', condition: { on_outcome: 'completed' } },
      { from: 'again', to: 'verdict', condition: 'always' },
      { from: 'verdict', to: 'merge', condition: { on_outcome: 'completed' } },
    ],
  };

  const reviewingRoundTwo = (): Overview => overview({
    circuit_name: 'Review',
    review_round_limit: 3, review_round_budget: 3,
    run: {
      ...overview().run, source_agent_node_id: 1,
      context_json: JSON.stringify({
        'retry.attempt': '2', 'node.verdict.review_verdict': 'changes_requested', 'node.verdict.review_verdict_attempt': '1',
        'node.verdict.evaluated_output': '## Round 1\n\n1. Retain the terminal on unmount.\n2. Test switching away and back.',
      }),
    },
    graph: reviewGraph,
    steps: [
      step('trigger', 'completed'), step('source', 'completed', { agent_node_id: 1 }), step('reviewer', 'completed', { agent_node_id: 2 }),
      step('verdict', 'running', { attempt: 2 }), step('feedback', 'completed', { agent_node_id: 1 }),
      step('fixes', 'completed', { agent_node_id: 1 }), step('retry', 'completed'), step('again', 'completed', { agent_node_id: 2 }),
    ],
    attention: { revision: 5, checkpoints: [], pushes: [] },
  });

  it('leads with what is happening, which stage the run is in and where the review rounds stand', () => {
    render(<CircuitRunOverview {...props} overview={reviewingRoundTwo()} />);
    expect(screen.getByTestId('run-overview-state').textContent).toBe('Running');
    expect(screen.getByTestId('run-overview-headline').textContent).toBe('Code reviewer is reviewing round 2');

    const stages = within(screen.getByRole('list', { name: 'Run stages' })).getAllByRole('listitem');
    expect(stages.map((stage) => [...stage.querySelectorAll('p')].map((line) => line.textContent)))
      .toEqual([['Prepare: done'], ['Review: in progress', 'Round 2 of 3'], ['Finish: not started']]);
    expect(stages.map((stage) => stage.getAttribute('aria-current'))).toEqual([null, 'step', null]);

    const rounds = within(screen.getByRole('list', { name: 'Review round results' })).getAllByRole('listitem');
    expect(rounds.map((round) => round.getAttribute('title'))).toEqual(['Round 1: Changes requested', 'Round 2: Reviewing now', 'Round 3: Not started']);
    expect(screen.getByTestId('run-review-rounds-caption').textContent).toBe('Round 2 of 3 · Reviewing now');
  });

  it('keeps the previous round’s findings in view while the next round runs, with the full report on request', () => {
    render(<CircuitRunOverview {...props} overview={reviewingRoundTwo()} />);
    const latest = screen.getByTestId('run-latest-review');
    expect(latest.textContent).toContain('Latest review · Round 1');
    expect(latest.textContent).toContain('Changes requested');
    expect(latest.textContent).toContain('1. Retain the terminal on unmount.');
    expect(latest.textContent).not.toContain('## Round 1');
    const toggle = within(latest).getByRole('button', { name: 'Read the full review' });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(latest.querySelector('pre')?.textContent).toContain('## Round 1');
  });

  it('lists the agents the run uses, who is working now, and opens one', () => {
    const onOpenAgent = vi.fn();
    render(<CircuitRunOverview {...props} onOpenAgent={onOpenAgent} overview={reviewingRoundTwo()} />);
    expect(screen.getByTestId('run-overview-agent-1').textContent).toContain('Implementation agent');
    expect(screen.getByTestId('run-overview-agent-1').textContent).not.toContain('working now');
    expect(screen.getByTestId('run-overview-agent-2').textContent).toContain('Code reviewer · working now');
    fireEvent.click(screen.getByRole('button', { name: 'Open Agent 2' }));
    expect(onOpenAgent).toHaveBeenCalledWith(2);
  });

  it('shows the immutable worktree branch beside an agent renamed in the overview list', () => {
    render(
      <CircuitRunOverview
        {...props}
        agentName={(id) => id === 2 ? 'lanky-knotty-bank' : `Agent ${id}`}
        agentIdentity={(id) => id === 2 ? nodeIdentity({
          name: 'lanky-knotty-bank',
          path: '/repos/demo',
          branch: 'origin/main',
          use_worktree: true,
          worktree_name: 'upgraded-nipping-buzzard',
        }) : null}
        overview={reviewingRoundTwo()}
      />,
    );

    const agent = screen.getByTestId('run-overview-agent-2');
    expect(agent.textContent).toContain('lanky-knotty-bank');
    expect(screen.getByTestId('run-overview-agent-branch-2').textContent).toBe(' · branch: upgraded-nipping-buzzard');
  });

  it('offers a quiet nudge in plain sight when nothing is holding the step', () => {
    const quiet = overview();
    quiet.attention.pushes[0].overrides = null;
    quiet.attention.pushes[0].held_by = null;
    render(<CircuitRunOverview {...props} overview={quiet} />);
    const push = screen.getByTestId('run-overview-push-await');
    expect(push.dataset.held).toBe('false');
    expect(push.textContent).toContain("If Implement has already finished, you don't have to wait.");
    expect(within(push).getByRole('button', { name: 'Move on' })).toBeTruthy();
  });

  it('offers Retry for a failed first read and for a failed refresh', () => {
    const onRefresh = vi.fn();
    const view = render(<CircuitRunOverview {...props} onRefresh={onRefresh} overview={null} error="Connection lost" />);
    expect(screen.getByRole('alert').textContent).toContain('Connection lost');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRefresh).toHaveBeenCalledOnce();
    view.rerender(<CircuitRunOverview {...props} onRefresh={onRefresh} overview={overview()} error="Connection lost" />);
    expect(screen.getByRole('alert').textContent).toContain('Could not refresh: Connection lost');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('keeps every step behind a disclosure and lays them out as a rail: done, current, then what is still ahead', () => {
    render(<CircuitRunOverview {...props} overview={overview()} />);
    const toggle = screen.getByRole('button', { name: /All steps/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('1 of 4 done');
    expect(screen.queryByRole('list', { name: 'Circuit steps' })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const rail = screen.getByRole('list', { name: 'Circuit steps' });
    const rows = within(rail).getAllByRole('listitem');
    expect(rows.map((row) => [row.getAttribute('data-testid'), row.getAttribute('data-rail-state')])).toEqual([
      ['rail-row-implement', 'done'],
      ['rail-row-await', 'current'],
      ['rail-row-done', 'remaining'],
      ['rail-row-nudge', 'remaining'],
    ]);
  });

  it('says why a step is held and what comes next, and moves it on in one click', async () => {
    vi.mocked(pushCircuitStep).mockResolvedValue(undefined);
    const onChanged = vi.fn();
    render(<CircuitRunOverview {...props} onChanged={onChanged} overview={overview()} />);
    const push = screen.getByTestId('run-overview-push-await');
    expect(push.textContent).toContain('Implement still reports work running in the background.');
    expect(push.textContent).toContain('Next: you get a notification.');
    expect(within(push).queryByRole('textbox')).toBeNull();

    fireEvent.click(within(push).getByRole('button', { name: 'Move on' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(pushCircuitStep).toHaveBeenCalledWith({
      run_id: 10, node_id: 'await', attempt: 1, expected_revision: 41, outcome: 'completed', reason: '',
    });
  });

  it('sends the person to the terminal first when the agent asked something', () => {
    const asked = overview({ steps: [step('trigger', 'completed'), step('implement', 'completed', { agent_node_id: 1 }), step('await', 'unverified')] });
    asked.attention.pushes[0].held_by = { kind: 'human_response_required' };
    const onOpenAgent = vi.fn();
    render(<CircuitRunOverview {...props} onOpenAgent={onOpenAgent} overview={asked} />);
    const [first] = within(screen.getByTestId('run-overview-push-await')).getAllByRole('button');
    expect(first.textContent).toBe('Open Implement');
    fireEvent.click(first);
    expect(onOpenAgent).toHaveBeenCalledWith(1);
  });

  it('names a completed push that re-enters review as the next review', () => {
    const review = overview();
    review.attention.pushes[0].starts_next_review = true;
    render(<CircuitRunOverview {...props} overview={review} />);
    expect(screen.getByTestId('run-overview-push-await-completed').textContent).toBe('Start the next review');
  });

  it('names the last allowed round as recording the round, and points at Review again', () => {
    const review = overview();
    review.attention.pushes[0].starts_next_review = false;
    review.attention.pushes[0].ends_review = true;
    review.attention.pushes[0].review_again = true;
    render(<CircuitRunOverview {...props} overview={review} />);
    expect(screen.getByTestId('run-overview-push-await-completed').textContent).toBe('End the review');
    expect(screen.getByText('No review rounds are left, so this ends the review. Review again can then add another round.')).toBeTruthy();
  });

  it('points a custom last round at manual recovery instead of Review again', () => {
    const review = overview();
    review.attention.pushes[0].starts_next_review = false;
    review.attention.pushes[0].ends_review = true;
    review.attention.pushes[0].review_again = false;
    render(<CircuitRunOverview {...props} overview={review} />);
    expect(screen.getByTestId('run-overview-push-await-completed').textContent).toBe('End the review');
    expect(screen.getByText('No review rounds are left, so this ends the review. Buildmesh cannot extend this custom circuit; carry on in its implementation agent.')).toBeTruthy();
    expect(screen.queryByText('No review rounds are left, so this ends the review. Review again can then add another round.')).toBeNull();
  });

  it('shows a refused push, keeps the action and rereads the run so a retry uses its new revision', async () => {
    vi.mocked(pushCircuitStep).mockRejectedValue('The run changed. Refresh it before acting.');
    props.onRefresh.mockClear();
    props.onChanged.mockClear();
    render(<CircuitRunOverview {...props} overview={overview()} />);
    fireEvent.click(screen.getByTestId('run-overview-push-await-completed'));
    expect((await screen.findByRole('alert')).textContent).toContain('The run changed.');
    expect((screen.getByTestId('run-overview-push-await-completed') as HTMLButtonElement).disabled).toBe(false);
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    expect(props.onChanged).not.toHaveBeenCalled();
  });

  it('runs the live controls against this run and tells the card it changed', async () => {
    const run = overview().run;
    props.onChanged.mockClear();
    const { rerender } = render(<CircuitRunOverview {...props} overview={overview()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(pauseCircuitRun).toHaveBeenCalledWith(10));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalledTimes(1));

    rerender(<CircuitRunOverview {...props} overview={overview({ run: { ...run, state: 'paused' } })} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(resumeCircuitRun).toHaveBeenCalledWith(10));

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel…' }));
    expect(cancelCircuitRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('run-overview-cancel-confirm'));
    await waitFor(() => expect(cancelCircuitRun).toHaveBeenCalledWith(10));
  });

  it('offers Start now on a queued run instead of Pause or Cancel', async () => {
    const queued = overview();
    queued.run.state = 'pending';
    queued.steps = [];
    const onChanged = vi.fn();
    render(<CircuitRunOverview overview={queued} error={null} onChanged={onChanged}
      onRefresh={vi.fn()} onOpenAgent={vi.fn()} agentName={() => null} />);
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start now' }));
    await waitFor(() => expect(startCircuitRunNow).toHaveBeenCalledWith(10));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('asks for approval on a blocked step and approves that step', async () => {
    const steps = [...overview().steps, step('gate', 'blocked', { error_message: 'The agent asked whether to keep the legacy path.' })];
    render(<CircuitRunOverview {...props} overview={overview({ steps })} />);
    expect(screen.getByTestId('run-overview-headline').textContent).toBe('Waiting for your approval');
    const approval = screen.getByTestId('run-overview-approval-gate');
    expect(approval.textContent).toContain('The agent asked whether to keep the legacy path.');
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approveCircuitStep).toHaveBeenCalledWith(10, 'gate'));
  });

  it('asks about an unverified step once, and rechecks it from the same card', async () => {
    const unverified = overview({ steps: [step('trigger', 'completed'), step('await', 'unverified')] });
    unverified.attention.checkpoints = [{ node_id: 'await', attempt: 1, actions: ['recheck', 'completed'], starts_next_review: false, ends_review: false, review_again: false }];
    render(<CircuitRunOverview {...props} overview={unverified} />);
    expect(screen.queryByTestId('run-next-10')).toBeNull();
    fireEvent.click(within(screen.getByTestId('run-overview-push-await')).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(recordCircuitOutcome).toHaveBeenCalledWith(expect.objectContaining({ node_id: 'await', action: 'recheck', expected_revision: 41 })));
  });

  it('keeps recording completion available when the push cannot offer it', () => {
    const only = overview({ steps: [step('trigger', 'completed'), step('await', 'unverified')] });
    only.attention.pushes[0].outcomes = ['working'];
    only.attention.checkpoints = [{ node_id: 'await', attempt: 1, actions: ['recheck', 'completed'], starts_next_review: false, ends_review: false, review_again: false }];
    render(<CircuitRunOverview {...props} overview={only} />);
    expect(screen.getByTestId('run-next-10')).toBeTruthy();
    const push = screen.getByTestId('run-overview-push-await');
    expect(within(push).getByRole('button', { name: /^Not finished/ })).toBeTruthy();
    expect(within(push).queryByRole('button', { name: 'Check again' })).toBeNull();
  });

  it('hands other checkpoints and failed-run recovery to the shared next-steps panel', () => {
    const unverified = overview({ steps: [step('trigger', 'completed'), step('await', 'unverified')] });
    unverified.attention.checkpoints = [{ node_id: 'await', attempt: 1, actions: ['manual_delivered', 'recheck'], starts_next_review: false, ends_review: false, review_again: false }];
    const { rerender } = render(<CircuitRunOverview {...props} overview={unverified} />);
    expect(screen.getByTestId('run-next-10')).toBeTruthy();
    expect(screen.queryByTestId('run-overview-push-await')).toBeNull();

    const run = overview().run;
    const failed = overview({
      run: { ...run, state: 'failed' },
      steps: [step('trigger', 'completed'), step('await', 'failed', { outcome: 'failed', error_message: 'Agent exited' })],
    });
    rerender(<CircuitRunOverview {...props} overview={failed} />);
    expect(screen.getByTestId('run-next-10')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel…' })).toBeNull();
  });
});
