import type { CircuitStepObservationCoverage } from '../../types/generated/CircuitStepObservationCoverage';
import { useEffect, useRef, useState } from 'react';
import { circuitRunHistory, recordCircuitOutcome } from '../../lib/tauri/circuitEvidence';
import { useCircuitRunUpdates } from '../../lib/streams/circuitRunStream';
import type { CircuitHistoryEntry } from '../../types/generated/CircuitHistoryEntry';
import type { CircuitCheckpoint } from '../../types/generated/CircuitCheckpoint';
import type { CheckpointAction } from '../../types/generated/CheckpointAction';
import type { RecordedObservation } from '../../types/generated/RecordedCircuitObservation';
import type { RecordedClassification } from '../../types/generated/RecordedClassification';
import type { VerificationReport } from '../../types/generated/VerificationReport';
import type { ObservedWorkFact } from '../../types/generated/ObservedWorkFact';
import { ledgerTimestampMs } from './circuitGraphModel';
import { historyTitle, splitHistory, stepReference } from './historyPresentation';
import { END_REVIEW_LABEL, LAST_ROUND_GUIDANCE, LAST_ROUND_MANUAL_RECOVERY, START_NEXT_REVIEW_LABEL, checkpointActionNeedsEvidence } from './runNextSteps';
import { formatWallClock } from './runIdentity';
import { CopyPromptPayload } from './CopyPromptPayload';

function historyActionLabel(action: CheckpointAction, startsNextReview: boolean, endsReview: boolean): string {
  if (action === 'completed' && startsNextReview) return START_NEXT_REVIEW_LABEL;
  if (action === 'completed' && endsReview) return END_REVIEW_LABEL;
  return {
    manual_delivered: 'Sent manually',
    completed: 'Record completed',
    not_performed: 'Record not performed',
    retry: 'Retry as new attempt',
    recheck: 'Recheck evidence',
    review_pass: 'Review passed',
    review_fail: 'Request changes',
  }[action];
}

/** Wall-clock time of one entry; the raw stamp stays on the element's `title`. */
function entryTime(observedAt: string, now: Date): string {
  const ms = ledgerTimestampMs(observedAt);
  return Number.isFinite(ms) ? formatWallClock(ms, now) : observedAt;
}

/** The worker saying it applied something: true of almost every key event. */
function isRoutineProvenance(entry: CircuitHistoryEntry): boolean {
  return entry.source === 'circuit_worker' && (entry.disposition === 'applied' || entry.disposition === null);
}

/** Parse a history `detail` payload, or `null` when it is not JSON. */
function parseDetail<T>(detail: string): T | null {
  try { return JSON.parse(detail) as T; } catch { return null; }
}

/** Humanise a persisted `queue_wait` reason without dropping its capacity inputs. */
export function queueWaitText(detail: string): string {
  const reason = parseDetail<{ reason?: string; capacity?: number; required?: number; available?: number | null }>(detail);
  switch (reason?.reason) {
    case 'circuit_disabled':
      return 'Circuit is disabled — waiting for admission.';
    case 'mesh_capacity':
      return `Waiting for admission — all ${reason.capacity ?? 0} circuit-run slot(s) busy.`;
    case 'agent_capacity':
      return `Global agent limit — needs ${reason.required ?? 0} agent slot(s); ${reason.available ?? 'unknown'} free.`;
    case 'reservation_unavailable':
      return "Waiting for admission — the run's agent-slot reservation was unavailable.";
    default:
      return 'Waiting for admission.';
  }
}

/** `circuit_limit` appears only on rows recorded before ADR 0042 retired the
 *  per-circuit step budget; nothing writes it now, but the ledger keeps them. */
interface CapacityWindow { circuit_limit?: boolean; agent_limit?: boolean }

/** Humanise the `{before,after}` diff of a step's `capacity_wait` window. */
function stepCapacityWaitText(detail: string): string {
  const change = parseDetail<{ before?: string | null; after?: string | null }>(detail);
  const after = change?.after ? parseDetail<CapacityWindow>(change.after) : null;
  // A freed window (blank, or every budget free) is a resolution, not a wait;
  // it must not render under "Step capacity wait ..." as if still parked.
  if (!after || (!after.circuit_limit && !after.agent_limit)) {
    return 'Step capacity wait cleared — the step is no longer parked on a slot.';
  }
  const binding = [
    ...(after.circuit_limit === undefined
      ? []
      : [after.circuit_limit ? 'step slots busy' : 'step slots free']),
    after.agent_limit ? 'agent slot busy' : 'agent slot free',
  ];
  return `Step capacity wait — ${binding.join(' · ')}.`;
}

/** Humanise the `{before,after}` diff of a step's evidence wait window. */
function evidenceWindowText(detail: string): string {
  const change = parseDetail<{ after?: Record<string, string | null> | null }>(detail);
  const after = change?.after;
  const attempt = after?.attempt;
  // The backend writes an empty attempt string when a window clears; blank is a
  // resolution, not an active window — never render "attempt …" for it.
  if (!after || !attempt) return 'Evidence wait cleared — the step is no longer waiting on a fresh report.';
  const timeout = after.timeout_ms ? `${Math.round(Number(after.timeout_ms) / 1000)}s` : 'no explicit budget';
  const since = after.since_ms ? new Date(Number(after.since_ms)).toISOString() : null;
  return `Evidence wait — attempt ${attempt} · timeout ${timeout}${since ? ` · since ${since}` : ''}.`;
}

/** Humanise the pinned configuration snapshot (never its prompts/endpoints). */
function configurationText(detail: string): string {
  const configuration = parseDetail<{ behavior_revision?: number; graph_sha256?: string; reviewers?: unknown[] }>(detail);
  const graph = configuration?.graph_sha256 ? `${configuration.graph_sha256.slice(0, 12)}…` : 'unknown';
  return `Pinned run configuration — behavior revision ${configuration?.behavior_revision ?? 'unknown'} · graph ${graph} · ${configuration?.reviewers?.length ?? 0} reviewer(s).`;
}

/** Humanise the lineage record a review successor keeps about its source. */
function reviewContinuationText(detail: string): string {
  const continuation = parseDetail<{ from_run_id?: number }>(detail);
  return `Continued a failed review — this run follows run #${continuation?.from_run_id ?? 'unknown'}; the failed run's history stays intact.`;
}

function observationDetail(detail: string): RecordedObservation | null {
  try {
    const record = JSON.parse(detail) as RecordedObservation;
    const fact = record?.observation?.fact;
    if (fact?.kind === 'ownership_snapshot' && !Array.isArray(fact.active_work)) return null;
    if (fact?.kind === 'assistant_report' && typeof fact.text !== 'string') return null;
    return record?.observation?.identity && typeof record.observation.fact?.kind === 'string'
      && Number.isFinite(new Date(record.observation.observed_at_ms).getTime())
      && typeof record.observation.source === 'string' && typeof record.disposition === 'string' ? record : null;
  } catch { return null; }
}

function factLabel(fact: ObservedWorkFact): string {
  switch (fact.kind) {
    case 'working': return 'Working';
    case 'yielded': return 'Turn yielded';
    case 'needs_input': return 'Needs input';
    case 'permission_requested': return 'Permission requested';
    case 'question_requested': return 'Question awaiting an answer';
    case 'human_wait_requested': return `Awaiting ${fact.wait_kind.replace(/_/g, ' ')}: ${fact.request_id}`;
    case 'tool_failed': return `Tool request failed or was cancelled: ${fact.request_id}`;
    case 'tool_response': return `Tool request resolved: ${fact.request_id}`;
    case 'human_response': return `Response to ${fact.wait_kind.replace(/_/g, ' ')}: ${fact.request_id}`;
    case 'foreground_terminated': return 'Foreground turn ended';
    case 'foreground_reconciled': return 'Foreground conflict resolved by validated recheck';
    case 'owned_started': return `Owned work started: ${fact.work_id}`;
    case 'owned_terminated': return `Owned work ended: ${fact.work_id}`;
    case 'ownership_covered': return 'Owned-work coverage verified';
    case 'ownership_snapshot': return `Owned work still active: ${fact.active_work.join(', ') || 'none reported'}`;
    case 'ownership_unavailable': return fact.reason;
    case 'assistant_report': return 'Complete final assistant response';
    case 'assigned_work_completed': return 'Assigned work completed';
    case 'unavailable': return 'Evidence unavailable';
  }
}

function classificationDetail(detail: string): RecordedClassification | null {
  try {
    const record = JSON.parse(detail) as RecordedClassification;
    const owner = record?.evidence_owner;
    return typeof record?.interpretation === 'string' && typeof record.lifecycle_verified === 'boolean'
      && (record.report_revision === null || typeof record.report_revision === 'string')
      && (owner === null || (owner && typeof owner.step_id === 'string' && Number.isFinite(owner.attempt))) ? record : null;
  } catch { return null; }
}

function verificationDetail(detail: string): VerificationReport | null {
  const report = parseDetail<VerificationReport>(detail);
  return report !== null && typeof report.command === 'string' && typeof report.output_tail === 'string'
    && ['passed', 'failed', 'could_not_run'].includes(report.verdict) ? report : null;
}

function VerificationDetail({ report }: { report: VerificationReport }) {
  const verdict = { passed: 'Passed', failed: 'Failed', could_not_run: 'Could not run' }[report.verdict];
  return <div className="space-y-1 text-text-secondary">
    <p>{verdict}{report.reason ? ` \u2014 ${report.reason}` : ''}</p>
    <p>Command: <code className="font-mono">{report.command}</code></p>
    {report.directory !== null && <p>Folder: <code className="font-mono">{report.directory}</code></p>}
    {report.commit !== null && <p>Commit: <code className="font-mono" title={report.commit}>{report.commit.slice(0, 12)}</code>
      {report.uncommitted_changes ? ' with uncommitted changes' : ''}</p>}
    {report.output_tail !== '' && <details>
      <summary className="cursor-pointer">{report.output_truncated ? 'Output (last part)' : 'Output'}</summary>
      <pre className="whitespace-pre-wrap break-words font-mono">{report.output_tail}</pre>
    </details>}
  </div>;
}

function HistoryDetail({ entry }: { entry: CircuitHistoryEntry }) {
  const classification = entry.kind === 'classification' ? classificationDetail(entry.detail) : null;
  if (classification) return <div className="space-y-1 text-text-secondary">
    <p>Interpretation: {classification.interpretation.replace(/_/g, ' ')}</p>
    <p>{classification.lifecycle_verified ? 'Bound to verified lifecycle evidence' : 'Lifecycle remains unverified; interpretation cannot advance this step'}</p>
    <p>Report revision: {classification.report_revision ?? 'unavailable'}</p>
    <p>{classification.report_completeness === 'complete' ? 'Complete final assistant response'
      : classification.report_completeness === 'partial' ? 'Partial report; completeness is unverified'
        : 'Report unavailable'}</p>
    {classification.report_text && <pre className="whitespace-pre-wrap break-words font-mono">{classification.report_text}</pre>}
    {classification.evidence_owner && <p>Evidence owner: {classification.evidence_owner.step_id} · Attempt {classification.evidence_owner.attempt}</p>}
  </div>;
  const verification = entry.kind === 'verification_result' ? verificationDetail(entry.detail) : null;
  if (verification) return <VerificationDetail report={verification} />;
  const record = entry.kind === 'observation' ? observationDetail(entry.detail) : null;
  if (!record) {
    // Structured renderers for the wait / capacity / configuration / recovery
    // kinds (issue #1909). Raw `<pre>` stays the fallback for everything else
    // (transitions, effects) whose detail is already short and labelled.
    switch (entry.kind) {
      case 'queue_wait': return <p className="text-text-secondary break-words">{queueWaitText(entry.detail)}</p>;
      case 'step_capacity_wait': return <p className="text-text-secondary break-words">{stepCapacityWaitText(entry.detail)}</p>;
      case 'observation_readiness': {
        const detail = parseDetail<Record<string, unknown>>(entry.detail);
        return <p className="text-text-secondary break-words">{typeof detail?.message === 'string'
          ? detail.message : entry.disposition === 'resolved' ? 'Observation blocker cleared; the current report can be checked.' : 'Observation is waiting for fresh evidence.'}</p>;
      }
      case 'evidence_window_changed': return <p className="text-text-secondary break-words">{evidenceWindowText(entry.detail)}</p>;
      case 'configuration_pinned': return <p className="text-text-secondary break-words">{configurationText(entry.detail)}</p>;
      case 'review_continuation': return <p className="text-text-secondary break-words">{reviewContinuationText(entry.detail)}</p>;
      case 'review_extension': {
        const extension = parseDetail<{ additional_rounds?: number; round_limit?: number; attempt?: number }>(entry.detail);
        return <p className="text-text-secondary break-words">Added {extension?.additional_rounds ?? 1} review {(extension?.additional_rounds ?? 1) === 1 ? 'round' : 'rounds'}; queued attempt {extension?.attempt ?? 'unknown'} of {extension?.round_limit ?? 'unknown'} on this run. Earlier findings remain in Run History.</p>;
      }
      case 'review_round_limit': {
        const change = parseDetail<{ max_rounds: number }>(entry.detail);
        return <p className="text-text-secondary break-words">Review rounds set to {change?.max_rounds === 0 ? 'unlimited' : change?.max_rounds ?? 'unknown'}. The current round can finish.</p>;
      }
      case 'operator_attestation': return <div className="space-y-1 text-text-secondary">
        <p className="break-words">{entry.detail}</p>
        <p>Attestation — does not grant permission or review approval.</p>
      </div>;
      case 'evidence_recheck': return <p className="text-text-secondary break-words">Evidence recheck requested: {entry.detail} — same attempt re-read; no effect replayed.</p>;
      default: return <pre className="whitespace-pre-wrap break-words font-mono text-text-secondary">{entry.detail}</pre>;
    }
  }
  const { observation, disposition } = record;
  const { identity, fact } = observation;
  return <div className="space-y-1 text-text-secondary">
    <p>{factLabel(fact)}</p>
    <p>{disposition.replace(/_/g, ' ')} · {observation.authoritative ? 'Authoritative source' : 'Reduced confidence'}</p>
    <p>Source: {observation.source} · Observed: {observation.observed_at_ms > 0 ? new Date(observation.observed_at_ms).toISOString() : 'unavailable'}</p>
    {fact.kind === 'assistant_report' && <pre className="whitespace-pre-wrap break-words font-mono">{fact.text}</pre>}
    <details>
      <summary className="cursor-pointer">Evidence identity</summary>
      <p>Agent {identity.agent_node_id} · Session {identity.session_id ?? 'unavailable'} · Turn {identity.turn_id ?? 'unavailable'}</p>
      <p>Source event: {observation.source_id ?? 'unavailable'}</p>
      {fact.kind === 'assistant_report' && <p>Report revision: {fact.revision}</p>}
    </details>
  </div>;
}

export function CircuitEvidenceHistory({ runId, updatedAt, nodeLabel, embedded = false, decisions = true }: {
  runId: number; updatedAt: string;
  /** A circuit node id in the card's own words (`Review`), when the blueprint is known. */
  nodeLabel?: (nodeId: string) => string;
  embedded?: boolean;
  decisions?: boolean;
}) {
  const [disclosed, setOpen] = useState(false);
  const open = embedded || disclosed;
  const [showTechnical, setShowTechnical] = useState(false);
  const [rows, setRows] = useState<CircuitHistoryEntry[] | null>(null);
  const [checkpoints, setCheckpoints] = useState<CircuitCheckpoint[]>([]);
  const [manual, setManual] = useState<{ step: CircuitCheckpoint; revision: number } | null>(null);
  const [coverage, setCoverage] = useState<CircuitStepObservationCoverage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [recording, setPending] = useState(false);
  const [reading, setReading] = useState(false);
  const shownRun = useRef<number | null>(null);
  const pending = recording || reading;
  // Live transitions of THIS run, but only while the panel is open.
  // `circuit-run-updated` is owned by `lib/streams/circuitRunStream`
  // (issue #2531) — the owner filters the event down to the run in
  // scope, so this panel never matches a raw payload itself.
  const runUpdates = useCircuitRunUpdates(open ? runId : null);
  // Manual refresh counter — the panel's own actions re-read the history
  // after the backend accepted the outcome.
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    if (shownRun.current !== runId) {
      shownRun.current = runId;
      setRows(null);
      setCheckpoints([]);
      setCoverage([]);
    }
    setReading(true);
    setError(null);
    circuitRunHistory(runId).then(
      (next) => { if (current) { setRows(next.entries); setCheckpoints(next.checkpoints); setCoverage(next.coverage); setReading(false); } },
      (cause: unknown) => { if (current) { setError(String(cause)); setReading(false); } },
    );
    return () => { current = false; };
  }, [runId, updatedAt, open, refresh, runUpdates]);

  async function record(step: CircuitCheckpoint, action: CheckpointAction, revision = rows?.[rows.length - 1]?.id ?? 0) {
    if (rows === null || pending) return;
    setPending(true);
    setError(null);
    try {
      await recordCircuitOutcome({ run_id: runId, node_id: step.node_id, attempt: step.attempt,
        expected_revision: revision, action, reason });
      setReason('');
      setRefresh((value) => value + 1);
    } catch (cause) { setError(String(cause)); }
    finally { setPending(false); }
  }

  const now = new Date();
  const { shown, hiddenCount } = splitHistory(rows ?? [], showTechnical);

  const content = open && <div className="mt-1 space-y-2">
      {error && <p role="alert" className="text-status-error break-words">{error}</p>}
      {rows === null && !error && <p>Loading history…</p>}
      {rows?.length === 0 && <p className="text-text-muted">No evidence history was retained for this run.</p>}
      {decisions && checkpoints.length > 0 && <div className="space-y-2">
        <p>Inspect the agent or external result, then choose how to continue. Record completed advances this step without replaying its action.</p>
        {checkpoints.some((step) => step.starts_next_review) && <p>Start the next review records that this step finished and sends the work back to the reviewer. It does not approve the work.</p>}
        {checkpoints.some((step) => step.ends_review && !step.starts_next_review && step.review_again) && <p>{LAST_ROUND_GUIDANCE}</p>}
        {checkpoints.some((step) => step.ends_review && !step.starts_next_review && !step.review_again) && <p>{LAST_ROUND_MANUAL_RECOVERY}</p>}
        <p>For a staged prompt, copy the payload, paste and submit it in the agent terminal, then choose Sent manually.</p>
<p>Completion does not grant review approval. Explicit review decisions are recorded as human verdicts.</p>
        <label htmlFor="evidence-reason" className="block">Reason and supporting evidence</label>
        <p className="text-text-muted">Optional, and recorded in the run history when given — except for a review verdict, which needs evidence. The backend stores an unattributed action in its own words rather than refusing it.</p>
        <textarea id="evidence-reason" value={reason} onChange={(event) => setReason(event.target.value)} disabled={pending}
          className="block w-full min-w-0 rounded-sm border border-border-subtle bg-bg-card p-1" />
        {checkpoints.map((step) => <fieldset key={step.node_id} disabled={pending || rows === null} className="flex flex-wrap gap-2">
          <legend>{step.node_id}</legend>
          {step.actions.includes('manual_delivered') && <CopyPromptPayload
            key={`${step.node_id}:${step.attempt}:${rows?.[rows.length - 1]?.id ?? 0}`}
            request={{ run_id: runId, node_id: step.node_id, attempt: step.attempt, expected_revision: rows?.[rows.length - 1]?.id ?? 0 }}
            disabled={pending || rows === null}
          />}
          {step.actions.map((action) => <button key={action} type="button" disabled={pending || (checkpointActionNeedsEvidence(action) && reason.trim() === '')} className="min-h-6 text-accent-cyan disabled:opacity-50" onClick={() => action === 'manual_delivered' ? setManual({ step, revision: rows?.[rows.length - 1]?.id ?? 0 }) : void record(step, action)}>
            {historyActionLabel(action, step.starts_next_review, step.ends_review)}
          </button>)}
        </fieldset>)}
        {manual !== null && <div>
          <p>Confirm you pasted the payload into the agent terminal and submitted it.</p>
          <button type="button" disabled={pending} className="min-h-6 text-accent-cyan disabled:opacity-50"
            onClick={() => { void record(manual.step, 'manual_delivered', manual.revision); setManual(null); }}>Confirm: Sent manually</button>
        </div>}
      </div>}
      {coverage.length > 0 && <details>
        <summary className="cursor-pointer">Current harness observation capabilities</summary>
        <ul className="space-y-2 break-words">
          {coverage.map((item) => <li key={`${item.node_id}:${item.attempt}`}>
            <p>{item.node_id} · Attempt {item.attempt} · {item.capabilities.harness}</p>
            <p>{item.platform}</p>
            <p>Foreground: {item.capabilities.foreground}</p>
            <p>Owned work: {item.capabilities.owned_work}</p>
            <p>Final report: {item.capabilities.final_report}</p>
            <p>Reconciliation: {item.capabilities.reconciliation}</p>
            {item.deadline_ms !== null && <p>Evidence deadline: {new Date(item.deadline_ms).toISOString()}</p>}
            {item.observation_blocker?.kind === 'known_work_outstanding' && <p>
              Waiting for background work. The step stays running until the harness reports a fresh lifecycle transition. If the task finished without a callback, inspect the session and trigger a fresh harness status report; otherwise pause or cancel the Circuit and resolve the agent before starting a new attempt.
            </p>}
            {item.observation_blocker?.kind === 'human_response_required' && <p>
              The harness has a pending question or permission request. Respond in that session; completion attestation remains unavailable until a fresh lifecycle report clears the request.
            </p>}
            {item.observation_blocker?.kind === 'lifecycle_evidence_unavailable' && <p>
              The agent's lifecycle evidence is unavailable or inconsistent, so Buildmesh cannot verify this step. Inspect or repair the agent record and lifecycle report; if the record was removed, pause or cancel the Circuit before recording completion.
            </p>}
            {item.observation_blocker?.kind === 'evidence_conflict' && <p>
              Session observations conflict or cannot be read. Inspect the evidence and recheck; interpretation cannot resolve an identity conflict.
            </p>}
            {item.human_waits.filter((wait) => wait.resolved_at_ms === null).map((wait, index) => <div key={index}>
              <p>{item.waits_active ? 'Awaiting' : 'Retained wait:'} {wait.wait_kind.replace(/_/g, ' ')}{item.waits_active ? ' \u00b7 No automatic timeout' : ' \u00b7 Run is not waiting'}</p>
              <p>Source: {wait.source} · Observed: {new Date(wait.observed_at_ms).toISOString()}</p>
              <p>{wait.request_id ? `Request: ${wait.request_id}` : 'Request correlation unavailable; activity alone cannot resolve this wait.'}</p>
              <p>{wait.authoritative ? 'Authoritative request' : 'Reduced confidence; request is not verified'}</p>
              {item.waits_active && <p>Inspect the agent request. Matching response support depends on the harness; pause or cancel the Circuit to stop waiting.</p>}
            </div>)}
            <p>These are adapter capabilities; they do not establish live delivery for this installation.</p>
          </li>)}
        </ul>
      </details>}
      {rows !== null && rows.length > 0 && (hiddenCount > 0 || showTechnical) && <button type="button"
        aria-pressed={showTechnical} data-testid="history-technical-toggle" className="min-h-[24px] text-accent-cyan"
        onClick={() => setShowTechnical((value) => !value)}>
        {showTechnical ? 'Hide technical detail' : `Show technical detail (${hiddenCount} more)`}
      </button>}
      <ol className="space-y-1.5">
        {shown.map((entry) => {
          const reference = stepReference(entry, nodeLabel);
          // A transition's detail is just its state, which the title already says.
          const showBody = entry.kind !== 'run_transition' && entry.kind !== 'step_transition';
          return <li key={entry.id} className="break-words" data-testid={`history-entry-${entry.id}`}
            data-history-kind={entry.kind} data-disposition={entry.disposition ?? undefined}>
            <div className="flex items-baseline gap-1.5 flex-wrap">
              <time dateTime={entry.observed_at} title={entry.observed_at} className="font-mono text-text-muted shrink-0">
                {entryTime(entry.observed_at, now)}
              </time>
              <span className="text-text-primary">{historyTitle(entry)}</span>
              {reference !== null && <span className="text-text-muted">· {reference}</span>}
            </div>
            {/* Uniform provenance (issue #1909). Observations already render a
                richer source/disposition line inside their own block, and the
                routine "the worker applied it" is not worth a line per entry. */}
            {entry.source && entry.kind !== 'observation' && !isRoutineProvenance(entry) && <div className="text-text-muted break-words" data-testid={`history-provenance-${entry.id}`}>
              Source: {entry.source}{entry.disposition ? ` · ${entry.disposition.replace(/_/g, ' ')}` : ''}
            </div>}
            {showBody && <HistoryDetail entry={entry} />}
          </li>;
        })}
      </ol>
    </div>;
  if (embedded) return <div className="min-w-0 text-micro">{content}</div>;
  return <details className="mt-2 text-micro min-w-0" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-accent-cyan">Circuit Run History</summary>
    {content}
  </details>;
}
