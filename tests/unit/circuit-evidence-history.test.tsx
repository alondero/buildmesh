import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { emit } from '@tauri-apps/api/event';
import { CircuitEvidenceHistory } from '../../src/components/Circuits/CircuitEvidenceHistory';
import { circuitRunHistory, circuitPromptPayload, recordCircuitOutcome } from '../../src/lib/tauri/circuitEvidence';
import type { CircuitHistoryEntry } from '../../src/types/generated/CircuitHistoryEntry';
import type { ObservationCoverage } from '../../src/types/generated/ObservationCoverage';
import type { CircuitEvidenceView } from '../../src/types/generated/CircuitEvidenceView';

vi.mock('../../src/lib/tauri/circuitEvidence', () => ({
  circuitRunHistory: vi.fn(), circuitPromptPayload: vi.fn(), recordCircuitOutcome: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(circuitRunHistory).mockReset();
  vi.mocked(recordCircuitOutcome).mockReset();
});

it('offers exact payload copy and explicit manual confirmation in history details', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [entry], coverage: [], checkpoints: [{
    node_id: 'comment', attempt: 1, actions: ['manual_delivered'], starts_next_review: false, ends_review: false, review_again: false,
  }] });
  vi.mocked(circuitPromptPayload).mockResolvedValue('Full prepared payload');
  vi.mocked(recordCircuitOutcome).mockResolvedValue(undefined);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  fireEvent.click(await screen.findByRole('button', { name: 'Copy payload' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('Full prepared payload'));
  fireEvent.click(screen.getByRole('button', { name: 'Sent manually', exact: true }));
  expect(recordCircuitOutcome).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm: Sent manually' }));
  await waitFor(() => expect(recordCircuitOutcome).toHaveBeenCalledWith({ run_id: 3, node_id: 'comment', attempt: 1, expected_revision: 7, action: 'manual_delivered', reason: '' }));
});

const nativeCoverage: ObservationCoverage = { push: 'hooks', pull: 'native_turn_completion', turn_identity: 'native_token',
  owned_work: 'unavailable', final_report: 'pull_message', passive_watcher: null };
const entry: CircuitHistoryEntry = { id: 7, node_id: 'comment', attempt: 1,
  kind: 'checkpoint_reason', detail: 'github', source: 'circuit_worker', disposition: 'waiting',
  observed_at: '2026-09-24T12:00:00Z' };

/** The default view leaves bookkeeping out; reveal it. */
async function showTechnical() {
  fireEvent.click(await screen.findByTestId('history-technical-toggle'));
}

const historyEntry = (overrides: Partial<CircuitHistoryEntry>): CircuitHistoryEntry => ({
  id: 1, node_id: null, attempt: null, kind: 'run_transition', detail: 'running',
  source: 'circuit_worker', disposition: 'applied', observed_at: '2026-09-24T12:00:00Z', ...overrides,
});

it('renders wait, capacity, configuration and recovery history with source, disposition and identity', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [
    historyEntry({ id: 1, kind: 'queue_wait', source: 'circuit_worker.admission', disposition: 'waiting',
      detail: JSON.stringify({ reason: 'mesh_capacity', capacity: 3 }) }),
    historyEntry({ id: 2, kind: 'step_capacity_wait', node_id: 'spawn', attempt: 2,
      source: 'circuit_worker.capacity', disposition: 'waiting',
      detail: JSON.stringify({ before: null, after: JSON.stringify({ agent_limit: true }) }) }),
    historyEntry({ id: 3, kind: 'configuration_pinned', source: 'run.configuration', disposition: 'applied',
      detail: JSON.stringify({ behavior_revision: 1, graph_sha256: 'abcdef0123456789', reviewers: [{ node_id: 'reviewer' }] }) }),
    historyEntry({ id: 4, kind: 'operator_attestation', node_id: 'open_pr', attempt: 1, source: 'operator', disposition: 'not_performed',
      detail: 'Operator-recorded outcome (NotPerformed): Confirmed request was rejected before dispatch' }),
    historyEntry({ id: 5, kind: 'review_continuation', source: 'operator', disposition: 'applied',
      detail: JSON.stringify({ from_run_id: 88 }) }),
  ], coverage: [], checkpoints: [] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  expect(await screen.findByText(/all 3 circuit-run slot/)).toBeTruthy();
  // Capacity and configuration are bookkeeping: hidden until asked for.
  expect(screen.queryByText(/Step capacity wait/)).toBeNull();
  await showTechnical();
  expect(screen.getByText(/Step capacity wait — agent slot busy\./)).toBeTruthy();
  expect(screen.getByText(/behavior revision 1/)).toBeTruthy();
  expect(screen.getByText(/graph abcdef012345…/)).toBeTruthy();
  expect(screen.getByText(/Continued a failed review — this run follows run #88/)).toBeTruthy();
  expect(screen.getByText(/does not grant permission or review approval/)).toBeTruthy();
  // Uniform provenance line for non-observation entries.
  expect(screen.getByText('Source: circuit_worker.admission · waiting')).toBeTruthy();
  expect(screen.getByText('Source: operator · applied')).toBeTruthy();
  // Machine-readable disposition + wrap-first (no truncation) at 240px.
  const continuation = screen.getByTestId('history-entry-5');
  expect(continuation.dataset.historyKind).toBe('review_continuation');
  expect(continuation.dataset.disposition).toBe('applied');
  expect(continuation.className).toContain('break-words');
  expect(continuation.querySelector('.truncate')).toBeNull();
  const capacity = screen.getByTestId('history-entry-2');
  expect(capacity.textContent).toContain('spawn');
  expect(capacity.textContent).toContain('pass 2');
});

it('keeps capacity rows recorded before ADR 0042 truthful about the retired step slots', async () => {
  // Rows written while the per-circuit step budget existed still carry
  // `circuit_limit`; the ledger is history, so they must keep saying so.
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [
    historyEntry({ id: 1, kind: 'step_capacity_wait', node_id: 'spawn', attempt: 1,
      source: 'circuit_worker.capacity', disposition: 'waiting',
      detail: JSON.stringify({ before: null, after: JSON.stringify({ circuit_limit: true, agent_limit: false }) }) }),
  ], coverage: [], checkpoints: [] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  await showTechnical();
  expect(await screen.findByText(/Step capacity wait — step slots busy · agent slot free/)).toBeTruthy();
});

it('renders a freed capacity window as cleared with a resolved disposition, not an active wait', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [
    historyEntry({ id: 1, node_id: 'spawn', attempt: 1, kind: 'step_capacity_wait',
      source: 'circuit_worker.capacity', disposition: 'resolved',
      detail: JSON.stringify({ before: JSON.stringify({ circuit_limit: true, agent_limit: true }),
        after: JSON.stringify({ circuit_limit: false, agent_limit: false }) }) }),
  ], coverage: [], checkpoints: [] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  await showTechnical();
  expect(await screen.findByText(/Step capacity wait cleared/)).toBeTruthy();
  expect(screen.queryByText(/step slots busy/)).toBeNull();
  const entry = screen.getByTestId('history-entry-1');
  expect(entry.dataset.disposition).toBe('resolved');
  expect(entry.textContent).toContain('Source: circuit_worker.capacity');
});

it('renders a resolved evidence wait as cleared, keeping its attempt identity', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [
    historyEntry({ id: 1, node_id: 'reviewer', attempt: 2, kind: 'evidence_window_changed',
      source: 'circuit_worker.reconciliation', disposition: 'resolved',
      // The real clear writes an empty attempt string, not a removed key.
      detail: JSON.stringify({
        before: { attempt: '1', timeout_ms: '60000', since_ms: '1000', observed: '0', explicit_budget: '0' },
        after: { attempt: '', timeout_ms: null, since_ms: null, observed: null, explicit_budget: null },
      }) }),
  ], coverage: [], checkpoints: [] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  await showTechnical();
  expect(await screen.findByText(/Evidence wait cleared/)).toBeTruthy();
  expect(screen.queryByText(/Evidence wait — attempt/)).toBeNull();
  const entry = screen.getByTestId('history-entry-1');
  expect(entry.dataset.disposition).toBe('resolved');
  // Identity survives the resolution: the entry still names its step and pass.
  expect(entry.textContent).toContain('reviewer');
  expect(entry.textContent).toContain('pass 2');
});

it('renders provenance and the entire final response without a JSON wrapper or clipping', async () => {
  const report = `${'A complete review finding.\n'.repeat(1500)}FINAL FINDING PRESERVED`;
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [{ ...entry,kind:'observation',detail:JSON.stringify({
    disposition:'accepted',observation:{identity:{run_id:3,step_id:'comment',attempt:1,agent_node_id:9,
      session_incarnation:'1000',session_id:'session',turn_id:'turn',report_revision:null},
    source:'codex_rollout_task_complete',source_id:'event-1',observed_at_ms:1790251200000,authoritative:true,
    fact:{kind:'assistant_report',text:report,revision:'report-1'}},
  }) }],coverage: [], checkpoints:[] });
  const {container}=render(<CircuitEvidenceHistory runId={3} updatedAt="one"/>);
  fireEvent.click(container.querySelector('summary')!);
  await showTechnical();
  expect(await screen.findByText('Complete final assistant response')).toBeTruthy();
  expect(screen.getByText(/Authoritative source/)).toBeTruthy();
  expect(screen.getByText(/Source: codex_rollout_task_complete/)).toBeTruthy();
  expect(container.querySelector('pre')?.textContent).toBe(report);
  expect(container.querySelector('pre')?.className).not.toMatch(/line-clamp|truncate|max-h/);
  fireEvent.click(screen.getByText('Evidence identity'));
  expect(screen.getByText('Report revision: report-1')).toBeTruthy();
});

it('refreshes external operator updates even when the run timestamp is unchanged', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({entries:[entry], coverage: [], checkpoints:[]});
  const {container} = render(<CircuitEvidenceHistory runId={3} updatedAt="unchanged" />);
  fireEvent.click(container.querySelector('summary')!);
  await screen.findByText('Checkpoint explanation');
  vi.mocked(circuitRunHistory).mockResolvedValue({entries:[entry, {...entry,id:8,kind:'operator_attestation',detail:'Recorded in another window'}],coverage: [], checkpoints:[]});
  await act(async () => { await emit('circuit-run-updated',{run_id:4,state:'running'}); });
  expect(circuitRunHistory).toHaveBeenCalledTimes(1);
  await act(async () => { await emit('circuit-run-updated',{run_id:3,state:'running'}); });
  expect(await screen.findByText('Recorded in another window')).toBeTruthy();
});

it('shows ordered evidence and sends a reasoned outcome against the displayed revision', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [entry], coverage: [], checkpoints: [{ node_id: 'comment', attempt: 1, actions: ['completed', 'not_performed'] }] });
  vi.mocked(recordCircuitOutcome).mockResolvedValue(undefined);
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  expect(await screen.findByText('Checkpoint explanation')).toBeTruthy();
  // Wall-clock time on the row; the exact recorded stamp is its tooltip.
  expect(container.querySelector('time')?.getAttribute('title')).toBe('2026-09-24T12:00:00Z');
  fireEvent.change(screen.getByLabelText('Reason and supporting evidence'), { target: { value: 'The remote comment exists.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Record completed' }));
  await waitFor(() => expect(recordCircuitOutcome).toHaveBeenCalledWith({
    run_id: 3, node_id: 'comment', attempt: 1, expected_revision: 7, action: 'completed', reason: 'The remote comment exists.',
  }));
  expect(screen.getByText(/Completion does not grant review approval/)).toBeTruthy();
});

it('offers read-only evidence recheck for a recorded OpenPr target', async () => {
  const targetEntry = { ...entry, id: 8, node_id: 'open_pr', kind: 'effect_target', detail: '{"owner":"example","repo":"buildmesh","head":"feature/circuit"}' };
  vi.mocked(circuitRunHistory).mockResolvedValue({
    entries: [entry, targetEntry], coverage: [],
    checkpoints: [{ node_id: 'open_pr', attempt: 1, actions: ['recheck', 'not_performed'] }],
  });
  vi.mocked(recordCircuitOutcome).mockResolvedValue(undefined);
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  await showTechnical();
  expect(await screen.findByText('Action target recorded')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Reason and supporting evidence'), {
    target: { value: 'Check only the saved repository branch; do not create a pull request.' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Recheck evidence' }));
  await waitFor(() => expect(recordCircuitOutcome).toHaveBeenCalledWith({
    run_id: 3,
    node_id: 'open_pr',
    attempt: 1,
    expected_revision: 8,
    action: 'recheck',
    reason: 'Check only the saved repository branch; do not create a pull request.',
  }));
});

it('calls a review re-entry Start the next review', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [entry], coverage: [],
    checkpoints: [{ node_id: 'await_fixes', attempt: 2, actions: ['recheck', 'completed'], starts_next_review: true }] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  expect(await screen.findByRole('button', { name: 'Start the next review' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Recheck evidence' })).toBeTruthy();
  expect(screen.getByText(/sends the work back to the reviewer/)).toBeTruthy();
});

it('names the last allowed round as recording the round, and points at Review again', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [entry], coverage: [],
    checkpoints: [{ node_id: 'await_fixes', attempt: 2, actions: ['recheck', 'completed'], starts_next_review: false, ends_review: true, review_again: true }] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  expect(await screen.findByRole('button', { name: 'End the review' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Recheck evidence' })).toBeTruthy();
  expect(screen.getByText('No review rounds are left, so this ends the review. Review again can then add another round.')).toBeTruthy();
});

it('points a custom last round at manual recovery instead of Review again', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [entry], coverage: [],
    checkpoints: [{ node_id: 'await_fixes', attempt: 2, actions: ['recheck', 'completed'], starts_next_review: false, ends_review: true, review_again: false }] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  expect(await screen.findByRole('button', { name: 'End the review' })).toBeTruthy();
  expect(screen.getByText('No review rounds are left, so this ends the review. Buildmesh cannot extend this custom circuit; carry on in its implementation agent.')).toBeTruthy();
  expect(screen.queryByText('No review rounds are left, so this ends the review. Review again can then add another round.')).toBeNull();
});

it('offers agent handoff recovery before history and retains a rejected reason for retry', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [entry], coverage: [],
    checkpoints: [{ node_id: 'await_fixes', attempt: 2, actions: ['recheck', 'completed'] }] });
  vi.mocked(recordCircuitOutcome).mockRejectedValue(new Error('The run changed. Refresh its evidence before acting.'));
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  const button = await screen.findByRole('button', { name: 'Record completed' });
  // A note annotates the history when given; it no longer gates the record.
  expect(button.matches(':disabled')).toBe(false);
  const reason = screen.getByLabelText('Reason and supporting evidence');
  expect(reason.compareDocumentPosition(screen.getByTestId('history-entry-7')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.change(reason, { target: { value: 'Inspected the finished fixes; continue to the independent review.' } });
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toContain('The run changed');
  expect((reason as HTMLTextAreaElement).value).toContain('Inspected the finished fixes');
  expect(recordCircuitOutcome).toHaveBeenCalledWith({ run_id:3, node_id:'await_fixes', attempt:2,
    expected_revision:7, action:'completed', reason:'Inspected the finished fixes; continue to the independent review.' });
});

it('ignores an older run history arriving after the selected run changes', async () => {
  let resolveOld!: (value: CircuitEvidenceView) => void;
  vi.mocked(circuitRunHistory).mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
    .mockResolvedValueOnce({ entries: [{ ...entry, id: 8, detail: 'Current evidence' }], coverage: [], checkpoints: [] });
  const { container, rerender } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  await waitFor(() => expect(circuitRunHistory).toHaveBeenCalledWith(3));
  rerender(<CircuitEvidenceHistory runId={4} updatedAt="two" />);
  expect(await screen.findByText('Current evidence')).toBeTruthy();
  await act(async () => resolveOld({ entries: [{ ...entry, detail: 'Obsolete evidence' }], coverage: [], checkpoints: [] }));
  expect(screen.queryByText('Obsolete evidence')).toBeNull();
});

it('keeps an interpretation separate from lifecycle proof and shows its exact report revision', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [{ ...entry, kind: 'classification', detail: JSON.stringify({
    step_id: 'verdict', attempt: 1, interpretation: 'completed', lifecycle_verified: false,
    report_text: 'Bounded terminal tail', report_completeness: 'partial',
    report_revision: 'report-exact', evidence_owner: {run_id:3,step_id:'reviewer',attempt:1,agent_node_id:9,session_id:'session',session_incarnation:'1000',turn_id:'turn',report_revision:'report-exact'},
  }) }], coverage: [], checkpoints: [] });
  const {container}=render(<CircuitEvidenceHistory runId={3} updatedAt="one"/>);
  fireEvent.click(container.querySelector('summary')!);
  expect(await screen.findByText('Report interpretation')).toBeTruthy();
  expect(screen.getByText('Interpretation: completed')).toBeTruthy();
  expect(screen.getByText('Lifecycle remains unverified; interpretation cannot advance this step')).toBeTruthy();
  expect(screen.getByText('Report revision: report-exact')).toBeTruthy();
  expect(screen.getByText('Partial report; completeness is unverified')).toBeTruthy();
  expect(screen.getByText('Bounded terminal tail')).toBeTruthy();
  expect(screen.getByText('Evidence owner: reviewer \u00b7 Attempt 1')).toBeTruthy();
});


it('names the run a continued review follows even after the run context is compacted away', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [{ ...entry, id: 1, node_id: null,
    attempt: null, kind: 'review_continuation', detail: '{"from_run_id":11}' }], coverage: [], checkpoints: [] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  expect(await screen.findByText('Continued a failed review')).toBeTruthy();
  // Rendered from the entry's own detail (issue #1909), so it survives context
  // compaction without a raw JSON fallback.
  expect(screen.getByText(/this run follows run #11/)).toBeTruthy();
  expect(container.querySelector('pre')).toBeNull();
});

it('shows unsupported ownership and the evidence deadline without promising live delivery', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [], checkpoints: [], coverage: [{
    node_id: 'reviewer', attempt: 2, platform: 'windows host / windows launch', deadline_ms: 1790251200000, waits_active: true, human_waits: [],
    capabilities: { harness: 'codex', foreground: 'Identity-bound rollout task_complete pull',
      owned_work: 'Unavailable: rollouts do not expose a complete child/background registry',
      final_report: 'Scrubbed task_complete response', reconciliation: 'Bounded native rollout pull',
      yielded_budget_ms: 60000, active_budget_ms: 7200000, coverage: nativeCoverage },
  }] });
  const {container} = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  fireEvent.click(await screen.findByText('Current harness observation capabilities'));
  expect(screen.getByText('Owned work: Unavailable: rollouts do not expose a complete child/background registry')).toBeTruthy();
  expect(screen.getByText('windows host / windows launch')).toBeTruthy();
  expect(screen.getByText('Evidence deadline: 2026-09-24T12:00:00.000Z')).toBeTruthy();
  expect(screen.getByText(/do not establish live delivery/)).toBeTruthy();
});

it('explains when lifecycle evidence is unavailable', async () => {
  const message = "The agent's lifecycle evidence is unavailable or inconsistent, so Buildmesh cannot verify this step. Inspect or repair the agent record and lifecycle report; if the record was removed, pause or cancel the Circuit before recording completion.";
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [], checkpoints: [], coverage: [{
    node_id: 'verdict', attempt: 1, platform: 'windows host / windows launch', deadline_ms: null,
    waits_active: true, human_waits: [], observation_blocker: { kind: 'lifecycle_evidence_unavailable' },
    capabilities: { harness: 'claude_code', foreground: 'Lifecycle callback', owned_work: 'Unavailable',
      final_report: 'Transcript', reconciliation: 'Bounded report read', yielded_budget_ms: 60000,
      active_budget_ms: 7200000, coverage: nativeCoverage },
  }] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  fireEvent.click(await screen.findByText('Current harness observation capabilities'));
  expect(screen.getByText(message)).toBeTruthy();
});

it('gives session observation conflicts evidence-focused guidance', async () => {
  const message = 'Session observations conflict or cannot be read. Inspect the evidence and recheck; interpretation cannot resolve an identity conflict.';
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [], checkpoints: [], coverage: [{
    node_id: 'verdict', attempt: 1, platform: 'windows host / windows launch', deadline_ms: null,
    waits_active: true, human_waits: [], observation_blocker: { kind: 'evidence_conflict' },
    capabilities: { harness: 'claude_code', foreground: 'Lifecycle callback', owned_work: 'Unavailable',
      final_report: 'Transcript', reconciliation: 'Bounded report read', yielded_budget_ms: 60000,
      active_budget_ms: 7200000, coverage: nativeCoverage },
  }] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  fireEvent.click(await screen.findByText('Current harness observation capabilities'));
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.queryByText(/agent was removed/)).toBeNull();
});


it.each([true, false])('keeps wait provenance distinct when active=%s', async (active) => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [], checkpoints: [], coverage: [{
    node_id: 'reviewer', attempt: 2, platform: 'windows host / windows launch', deadline_ms: null, waits_active: active,
    capabilities: { harness: 'codex', foreground: 'Native pull', owned_work: 'Unavailable',
      final_report: 'Native report', reconciliation: 'Bounded pull', yielded_budget_ms: 60000, active_budget_ms: 7200000, coverage: nativeCoverage },
    human_waits: ['permission', 'question'].map((kind) => ({ wait_kind: kind as 'permission' | 'question',
      request_id: kind === 'permission' ? 'tool-1' : null, source: 'native', source_id: 'source-1',
      observed_at_ms: 1790251200000, authoritative: false, resolved_at_ms: null,
      identity: { run_id: 3, step_id: 'reviewer', attempt: 2, agent_node_id: 7,
        session_incarnation: 'incarnation', session_id: 'session', turn_id: 'turn', report_revision: null },
    })),
  }] });
  const {container} = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  fireEvent.click(await screen.findByText('Current harness observation capabilities'));
  if (active) {
    expect(screen.getByText(/Awaiting permission.*No automatic timeout/)).toBeTruthy();
    expect(screen.getByText(/Awaiting question.*No automatic timeout/)).toBeTruthy();
  } else {
    expect(screen.getByText(/Retained wait: permission.*Run is not waiting/)).toBeTruthy();
    expect(screen.getByText(/Retained wait: question.*Run is not waiting/)).toBeTruthy();
    expect(screen.queryByText(/pause or cancel the Circuit/)).toBeNull();
  }
  expect(screen.getAllByText('Reduced confidence; request is not verified')).toHaveLength(2);
  expect(screen.getByText('Request: tool-1')).toBeTruthy();
  expect(screen.getByText(/Request correlation unavailable/)).toBeTruthy();
  expect(screen.queryByText(/Evidence deadline:/)).toBeNull();
});


it('explains an observation blocker and its resolution without showing raw JSON', async () => {
  const message = 'Terminal input tracking is uncertain. Submit or clear the prompt; Buildmesh will recheck automatically.';
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [
    historyEntry({ id: 101, node_id: 'await_source', attempt: 1, kind: 'observation_readiness',
      source: 'circuit_worker.reconciliation', disposition: 'waiting',
      detail: JSON.stringify({ blocker: { kind: 'input_uncertain' }, message }) }),
    historyEntry({ id: 102, node_id: 'await_source', attempt: 1, kind: 'observation_readiness',
      source: 'circuit_worker.reconciliation', disposition: 'resolved',
      detail: JSON.stringify({ blocker: null, message: null }) }),
  ], coverage: [], checkpoints: [] });
  const { container } = render(<CircuitEvidenceHistory runId={239} updatedAt="ready" />);
  fireEvent.click(container.querySelector('summary')!);
  await showTechnical();
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.getByText('Observation blocker cleared; the current report can be checked.')).toBeTruthy();
  expect(screen.getByTestId('history-entry-101').querySelector('pre')).toBeNull();
});


it('leads with the events that matter and says how much bookkeeping is behind the toggle', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [
    historyEntry({ id: 1, kind: 'run_transition', detail: 'running', observed_at: '2026-10-05T14:48:45.032Z' }),
    historyEntry({ id: 2, kind: 'observation_readiness', node_id: 'reviewer', attempt: 1,
      detail: JSON.stringify({ blocker: null, message: null }), disposition: 'resolved' }),
    historyEntry({ id: 3, kind: 'step_transition', node_id: 'reviewer', attempt: 1, detail: 'completed' }),
    historyEntry({ id: 4, kind: 'step_transition', node_id: 'review_classifier', attempt: 2, detail: 'failed',
      observed_at: '2026-10-05T19:30:52.975Z' }),
    historyEntry({ id: 5, kind: 'run_transition', detail: 'failed', observed_at: '2026-10-05T19:30:52.975Z' }),
  ], coverage: [], checkpoints: [] });
  const { container } = render(
    <CircuitEvidenceHistory runId={3} updatedAt="one" nodeLabel={(id) => (id === 'review_classifier' ? 'Review' : id)} />,
  );
  fireEvent.click(container.querySelector('summary')!);

  const toggle = await screen.findByTestId('history-technical-toggle');
  expect(toggle.textContent).toBe('Show technical detail (2 more)');
  expect(screen.getByTestId('history-entry-1').textContent).toContain('Run: Running');
  // A routine completed step and a resolved observation are not shown.
  expect(screen.queryByTestId('history-entry-2')).toBeNull();
  expect(screen.queryByTestId('history-entry-3')).toBeNull();
  // A failed step names its role and pass, not the raw node id.
  const failed = screen.getByTestId('history-entry-4');
  expect(failed.textContent).toContain('Failed');
  expect(failed.textContent).toContain('Review · pass 2');
  expect(failed.textContent).not.toContain('review_classifier');
  // No raw `failed` payload is repeated under a transition's title.
  expect(failed.querySelector('pre')).toBeNull();

  fireEvent.click(toggle);
  expect(screen.getByTestId('history-technical-toggle').textContent).toBe('Hide technical detail');
  expect(screen.getByTestId('history-entry-2')).toBeTruthy();
  expect(screen.getByTestId('history-entry-3')).toBeTruthy();
});

it('shows each entry as a wall-clock time and keeps the exact stamp as its tooltip', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [
    historyEntry({ id: 1, kind: 'run_transition', detail: 'failed', observed_at: '2026-10-05T19:30:52.975Z' }),
  ], coverage: [], checkpoints: [] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  await screen.findByTestId('history-entry-1');
  const time = container.querySelector('time')!;
  expect(time.getAttribute('title')).toBe('2026-10-05T19:30:52.975Z');
  expect(time.getAttribute('datetime')).toBe('2026-10-05T19:30:52.975Z');
  // `HH:MM:SS` (today) or `D Mon HH:MM:SS` — never the raw ISO string.
  expect(time.textContent).toMatch(/^(\d{1,2} [A-Z][a-z]{2} )?\d{2}:\d{2}:\d{2}$/);
});

const verification = {
  step_id: 'verify', attempt: 1, verdict: 'failed', command: 'cargo test', reason: 'the command exited with code 101',
  directory: '/work/agent-tree', commit: '0123456789abcdef0123456789abcdef01234567', uncommitted_changes: true,
  exit_code: 101, output_tail: 'test marker ... FAILED', output_truncated: true,
};

it('shows a verification result by default, with its output one disclosure away', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [
    historyEntry({ id: 1, node_id: 'verify', attempt: 1, kind: 'verification_result', detail: JSON.stringify(verification) }),
    historyEntry({ id: 2, node_id: 'verify', attempt: 1, kind: 'verification_result', detail: JSON.stringify({
      ...verification, verdict: 'could_not_run', reason: 'it did not finish within 120 seconds', commit: null, output_tail: '',
    }) }),
  ], coverage: [], checkpoints: [] });
  const { container } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  const failed = await screen.findByTestId('history-entry-1');
  expect(failed.textContent).toContain('Verification result');
  expect(failed.textContent).toContain('Failed \u2014 the command exited with code 101');
  expect(failed.textContent).toContain('/work/agent-tree');
  expect(failed.textContent).toContain('0123456789ab with uncommitted changes');
  const output = failed.querySelector('details')!;
  expect(output.open).toBe(false);
  expect(output.querySelector('summary')!.textContent).toBe('Output (last part)');
  expect(output.querySelector('pre')!.textContent).toBe('test marker ... FAILED');
  const unrun = screen.getByTestId('history-entry-2');
  expect(unrun.textContent).toContain('Could not run \u2014 it did not finish within 120 seconds');
  expect(unrun.querySelector('details')).toBeNull();
});

it('keeps its rows while a run update is read, and drops them for another run', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValueOnce({ entries: [entry], coverage: [], checkpoints: [] });
  const { container, rerender } = render(<CircuitEvidenceHistory runId={3} updatedAt="one" />);
  fireEvent.click(container.querySelector('summary')!);
  await waitFor(() => expect(container.textContent).toContain('github'));
  vi.mocked(circuitRunHistory).mockReturnValue(new Promise(() => {}));
  rerender(<CircuitEvidenceHistory runId={3} updatedAt="two" />);
  expect(circuitRunHistory).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain('github');
  rerender(<CircuitEvidenceHistory runId={4} updatedAt="one" />);
  await waitFor(() => expect(container.textContent).not.toContain('github'));
});

it('opens at once without decisions inside a surface that has both', async () => {
  vi.mocked(circuitRunHistory).mockResolvedValue({ entries: [entry], coverage: [], checkpoints: [
    { node_id: 'comment', attempt: 1, actions: ['recheck', 'completed'], starts_next_review: false, ends_review: false, review_again: false }] });
  render(<CircuitEvidenceHistory embedded decisions={false} runId={3} updatedAt="one" />);
  await screen.findByTestId('history-entry-7');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Record completed' })).toBeNull();
});
