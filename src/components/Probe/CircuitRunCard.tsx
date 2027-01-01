/**
 * CircuitRunCard — one circuit run rendered as a readable diagnostic
 * (issue #1468), reorganised for at-a-glance scanning and review clarity.
 *
 * The card answers three questions, in order:
 *
 *   1. **What happened?** Run id, the review verdict or run state, and the
 *      duration — the headline. For a review circuit this says
 *      "Review approved" / "Review limit reached" outright, so a user never
 *      has to infer whether the run ended well or merely stopped.
 *   2. **Why?** The activity line names the step the run is on and, when it
 *      is parked, which budget holds it.
 *   3. **Which agent node?** The linked-agent line names the Agent Node the
 *      run drives and links straight to it.
 *
 * Everything else — the dedupe trigger identity, step progress, per-step
 * durations and raw circuit node ids — is provenance, and lives behind the
 * disclosure. The expanded timeline reads as
 * `Review · pass 2 · CHANGES REQUESTED` rather than
 * `review_classifier:completed · attempt 2`, and a review step with a
 * retained report offers it behind its own toggle.
 *
 * Runs start collapsed; attention remains visible with a Resolve action and a
 * clamped error excerpt. An opened card leads with the run's stage tracker
 * and review rounds — the summary the agent node card's Overview tab shows —
 * then the full report and evidence.
 * `expanded` is lifted to the parent so a `circuit-run-updated` refetch
 * can't reset a card the user deliberately opened or closed.
 *
 * Every layout choice here is wrap-first, never truncate-first — the card
 * has to stay readable at `PROBE_PANEL_BOUNDS.MIN_WIDTH` (240px).
 */

import { useEffect, useMemo, useState } from 'react';
import { ReviewExtension } from '../Circuits/ReviewExtension';
import { openLink } from '../../lib/openLink';
import { CircuitEvidenceHistory } from '../Circuits/CircuitEvidenceHistory';
import { ReviewRoundLimit, reviewRoundLabel } from '../Circuits/ReviewRoundLimit';
import { RunNextSteps, runNeedsNextSteps } from '../Circuits/RunNextStepsPanel';
import { RunProgressSummary } from '../Circuits/RunProgressSummary';
import { useCircuitRunOverview } from '../Circuits/useCircuitRunOverview';
import { describeProblem } from '../Circuits/runNextSteps';
import { isTerminalStepStatus } from '../Circuits/circuitVocabulary';
import type { CircuitRunDetail } from '../../lib/tauri';
import {
  formatDurationMs,
  isTerminalRunState,
  ledgerTimestampMs,
  statusTextClass,
  stepDurationMs,
} from '../Circuits/circuitGraphModel';
import {
  activityStatusToken,
  canContinueReview,
  isRunStale,
  runActivity,
  reviewResult,
  runStateLabel,
  runStaleMs,
  runStepProgress,
  runStuckReason,
  stepStatusLabel,
  type CircuitCapacity,
  type ReviewCircuitMetadata,
} from '../Circuits/runDiagnostics';
import {
  formatWallClock,
  runActiveDurationMs,
  runFinishedMs,
  runStartedMs,
  runSubject,
} from '../Circuits/runIdentity';
import {
  linkedAgentNodeId,
  nodeRoleLabel,
  reviewReport,
  runFailureStep,
  stepPassLabel,
  stepVerdict,
  verdictTextClass,
  type NodeIndex,
} from '../Circuits/runStepPresentation';

/**
 * Pure timing/stale spans for one run at one clock reading. Split out so the
 * ticking wrapper below re-renders only these spans, never the whole card
 * (issue #1751).
 *
 * The times are wall-clock and leave out the admission queue: a run "started"
 * when Autopilot first worked on it, not when its trigger fired.
 */
function RunTimingSpans({
  run,
  steps,
  now,
  compact = false,
}: {
  run: CircuitRunDetail['run'];
  steps: CircuitRunDetail['steps'];
  now: Date;
  compact?: boolean;
}) {
  const started = runStartedMs(steps);
  const finished = runFinishedMs(run);
  const duration = runActiveDurationMs(run, steps, now);
  const stale = run.state === 'running' && isRunStale(run, now);
  const staleMs = runStaleMs(run, now);
  return (
    <>
      {compact && duration !== null ? (
        <span data-testid={`run-times-${run.id}`} title={started === null ? undefined : `Started ${formatWallClock(started, now)}`}>
          {formatDurationMs(duration)} {finished === null ? 'elapsed' : 'total'}
        </span>
      ) : started === null ? (
        <span data-testid={`run-times-${run.id}`}>
          {isTerminalRunState(run.state) ? 'Never started' : 'Starting…'}
        </span>
      ) : (
        <span data-testid={`run-times-${run.id}`}>
          <span title="When Autopilot began work on this run (queue time excluded)">
            Started {formatWallClock(started, now)}
          </span>
          {finished !== null && <span> · finished {formatWallClock(finished, now)}</span>}
          {duration !== null && (
            <span> · {finished !== null ? 'took' : 'running'} {formatDurationMs(duration)}</span>
          )}
        </span>
      )}
      {stale && staleMs !== null && (
        <span
          className="text-status-warning"
          data-testid={`run-stale-${run.id}`}
          title="No state transition for a while — the worker watchdog also watches quiet turns. Cancel if this never moves."
        >
          No update in {formatDurationMs(staleMs)}
        </span>
      )}
    </>
  );
}

/**
 * Self-ticking timing label for one run (issue #1751). Owns its 1s interval so
 * the parent tab never re-renders on the clock: only this span updates.
 * Terminal runs render a static reading with no interval. Cleared on unmount
 * or when the run reaches a terminal state.
 */
export function LiveRunDuration({ run, steps, compact = false }: { run: CircuitRunDetail['run']; steps: CircuitRunDetail['steps']; compact?: boolean }) {
  const terminal = isTerminalRunState(run.state);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (terminal) return;
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, [terminal]);
  return <RunTimingSpans run={run} steps={steps} now={now} compact={compact} />;
}

/**
 * The stage tracker and review rounds an opened card leads with — the same
 * summary as the agent node card's Overview tab. It reads the run's own
 * overview (the graph that run executes) only while the card is open, and
 * stays out of the way while that read is pending or fails: everything below
 * it comes from the Probe snapshot.
 */
function ExpandedRunProgress({ runId, roleLabel }: { runId: number; roleLabel: (nodeId: string) => string }) {
  const { overview } = useCircuitRunOverview(runId);
  if (overview === null) return null;
  return (
    <div className="mb-2 border-b border-border-subtle pb-2">
      <RunProgressSummary overview={overview} roleLabel={roleLabel} />
    </div>
  );
}

interface CircuitRunCardProps {
  detail: CircuitRunDetail;
  context: Record<string, string>;
  capacity: CircuitCapacity;
  expanded: boolean;
  onToggleExpanded: () => void;
  /** Pinned clock for duration/age labels — tests only. When omitted
   *  the card renders a self-ticking `LiveRunDuration` instead, so the
   *  parent tab carries no 1s ticker (issue #1751). */
  now?: Date;
  busy: boolean;
  onPause: () => void;
  onResume: () => void;
  onContinueReview?: (additionalRounds: number) => void;
  onReviewRoundLimitChange?: (limit: number) => void;
  onCancel: () => void;
  onApprove: (nodeId: string) => void;
  reviewCircuit: ReviewCircuitMetadata | null;
  /** Circuit `node_id` → blueprint node, for role/verdict labels. */
  nodeIndex: NodeIndex;
  /** Resolve an Agent Node's display name, or `null` when absent from the workspace. */
  agentName: (nodeId: number) => string | null;
  /** Focus (and solo) an Agent Node — the card's link into the canvas. */
  onFocusAgent: (nodeId: number) => void;
  openingAgentId: number | null;
  /** True for a beat after the user linked here from that agent node. */
  focused?: boolean;
}

function isRunShipped(
  review: ReturnType<typeof reviewResult>,
  steps: CircuitRunDetail['steps'],
): boolean {
  return review !== null && !review.needsAttention &&
    steps.some((step) => step.node_id === 'close_implementer' && step.status === 'completed');
}

export function CircuitRunCard({
  detail,
  context,
  capacity,
  expanded,
  onToggleExpanded,
  now,
  busy,
  onPause,
  onResume,
  onContinueReview,
  onReviewRoundLimitChange,
  onCancel,
  onApprove,
  reviewCircuit,
  nodeIndex,
  agentName,
  onFocusAgent,
  openingAgentId,
  focused = false,
}: CircuitRunCardProps) {
  const { run, steps } = detail;
  const roundLimit = detail.review_round_limit ?? null;
  const review = reviewResult(detail, reviewCircuit, context);
  // A run that has not moved for hours is not "running" in any useful sense
  // (issue #2831). It says so on its card rather than keeping a pulse that
  // means nothing.
  const stuckReason = runStuckReason(run, now ?? new Date());
  const stuck = stuckReason !== null;
  const activity = runActivity(run, steps, capacity, review);
  const progress = runStepProgress(steps);
  const blockedSteps = steps.filter((s) => s.status === 'blocked');
  const retried = steps.filter((s) => s.attempt > 1);
  // The run row carries no error column; the ledger's first errored step
  // is the run's failure reason.
  const firstError = runFailureStep(steps);
  // When the "what to do next" box is shown it explains the problem in plain
  // words, so the raw scheduler reason would only repeat it.
  const showNextSteps = runNeedsNextSteps(run, steps);
  const problemStep = firstError ?? steps.find((step) => step.status === 'unverified');
  // Issue identity stays stable while the agent link follows the current step.
  const subject = useMemo(
    () => runSubject(run, steps, context, nodeIndex, agentName),
    [run, steps, context, nodeIndex, agentName],
  );
  const currentSteps = steps.filter((step) => !isTerminalStepStatus(step.status));
  const currentAgents = [...new Set(currentSteps.flatMap((step) => {
    const kind = nodeIndex.get(step.node_id)?.type;
    const target = kind && 'target_node_id' in kind ? kind.target_node_id : null;
    const agent = step.agent_node_id ?? (target ? steps.find((candidate) => candidate.node_id === target)?.agent_node_id : null);
    return agent == null ? [] : [agent];
  }))];
  const linkedAgent = currentAgents[0] ?? subject.agentNodeId ?? linkedAgentNodeId(run, steps);
  const linkedAgentLabel = linkedAgent === null ? null : agentName(linkedAgent);

  const panelId = `run-detail-${run.id}`;
  const prUrl = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(context['pr.url'] ?? '') ? context['pr.url'] : null;

  return (
    <li
      className={`rounded-md border bg-bg-card/40 ${
        focused ? 'border-accent-cyan ring-1 ring-accent-cyan/50' : 'border-border-subtle'
      }`}
      data-testid={`run-card-${run.id}`}
      data-run-state={run.state}
      data-run-focused={focused ? 'true' : undefined}
    >
      {/* Headline row. The whole row is the disclosure control so the hit
          target stays comfortable at narrow widths; the buttons below sit
          outside it so they don't inherit the toggle. */}
      <button
        type="button"
        onClick={onToggleExpanded}
        aria-expanded={expanded}
        aria-controls={panelId}
        data-testid={`run-toggle-${run.id}`}
        className="w-full text-left px-2 py-1.5 rounded-md hover:bg-bg-card-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-cyan"
      >
        <span className="flex items-baseline gap-1.5 flex-wrap">
          <span
            aria-hidden
            className={`text-text-muted text-micro w-3 shrink-0 text-center transition-transform ${
              expanded ? 'rotate-90' : ''
            }`}
          >
            ▸
          </span>
          <span
            className="text-micro font-semibold text-text-primary break-words min-w-0"
            data-testid={`run-subject-${run.id}`}
          >
            {subject.label ?? `Run #${run.id}`}
          </span>
          {/* A stuck run cannot collide with a review label: a review label
              needs a terminal run, and a stuck run is `running`. */}
          <span
            className={`text-micro ${statusTextClass(review?.needsAttention || stuck ? 'failed' : run.state)} ${
              run.state === 'running' && !stuck ? 'animate-pulse' : ''
            }`}
            data-testid={`run-state-${run.id}`}
          >
            {stuck
              ? 'Stalled'
              : isRunShipped(review, steps) ? 'Shipped' : review?.label ?? runStateLabel(run.state)}
          </span>
          {reviewCircuit && context['retry.attempt'] && context['retry.max_retries'] && (
            <span className="text-micro text-text-muted" data-testid={`run-review-rounds-${run.id}`}>
              {reviewRoundLabel(context, detail.review_round_limit)}
            </span>
          )}
        </span>
        {/* When it ran (queue time excluded) and which run it is. Wraps rather
            than clips so it stays readable at the 240px Probe minimum. */}
        <span className="mt-0.5 flex items-baseline gap-x-1.5 flex-wrap text-micro text-text-muted">
          {now !== undefined ? (
            <RunTimingSpans run={run} steps={steps} now={now} compact={!expanded} />
          ) : (
            <LiveRunDuration run={run} steps={steps} compact={!expanded} />
          )}
          <span hidden={!expanded} className="font-mono shrink-0" data-testid={`run-id-${run.id}`}>
            #{run.id}
          </span>
        </span>
        {/* Activity line — the fact the old one-liner buried. Wraps
            rather than clips: a long node id is the whole point. */}
        {/* Skipped when it would only repeat the headline state ("Failed" twice). */}
        {(activity.nodeId !== null || review?.needsAttention || activity.label !== runStateLabel(run.state)) && (
        <span
          className="mt-0.5 flex items-baseline gap-1 flex-wrap text-micro"
          data-testid={`run-activity-${run.id}`}
        >
          {(review?.needsAttention || activity.label !== runStateLabel(run.state)) && <span className={statusTextClass(review?.needsAttention ? 'failed' : activityStatusToken(activity.kind, run.state))}>
            {review?.needsAttention ? 'Needs attention' : activity.label}
          </span>}
          {activity.nodeId !== null && (
            <span className="text-text-secondary break-words min-w-0">
              {nodeRoleLabel(activity.nodeId, nodeIndex.get(activity.nodeId)?.type)}
            </span>
          )}
        </span>
        )}
        {stuck && (
          <span
            className={`mt-0.5 block text-micro break-words ${statusTextClass('failed')}`}
            data-testid={`run-stuck-${run.id}`}
            title="The run has not moved for hours. Nothing will move it on its own — cancel it, or open its agent node to see what it is waiting for."
          >
            {stuckReason}
          </span>
        )}
        {activity.detail !== null && !showNextSteps && (expanded || run.state !== 'paused') && (
          <span
            className="mt-0.5 block text-micro text-text-muted break-words"
            data-testid={`run-reason-${run.id}`}
          >
            {activity.detail}
          </span>
        )}
      </button>

      {roundLimit !== null && onReviewRoundLimitChange && !isTerminalRunState(run.state) && (
        <div className="px-2 pb-1.5">
          <ReviewRoundLimit value={roundLimit} busy={busy} onChange={onReviewRoundLimitChange} />
        </div>
      )}

      {prUrl && <a href={prUrl} onClick={(event) => { event.preventDefault(); openLink(prUrl); }} className="mx-2 mb-1 inline-flex min-h-[24px] items-center text-micro text-accent-cyan">
        Pull request {context['pr.number'] ? `#${context['pr.number']}` : ''}
      </a>}

      {expanded && review && <p className="px-2 pb-1.5 text-micro text-text-secondary break-words">{review.detail}</p>}
      {canContinueReview(detail) && onContinueReview && (
        <div className="px-2 pb-2">
          <ReviewExtension key={run.id} runId={run.id} busy={busy} onContinue={onContinueReview} showHelp={expanded} />
        </div>
      )}
      {expanded && run.state === 'failed' && !review && detail.review_continuation?.refusal_message && <p className="px-2 pb-1.5 text-micro text-text-secondary break-words">{detail.review_continuation.refusal_message}</p>}
      {expanded && detail.review_continuation?.lineage.recovery.kind === 'from_run' && <p className="px-2 pb-1.5 text-micro text-text-secondary">Continues run #{detail.review_continuation.lineage.recovery.run_id} on the same worktree.</p>}
      {blockedSteps.length > 0 && <p className="px-2 pb-1.5 text-micro text-status-warning break-words">
        {blockedSteps.some((step) => step.node_id === 'confirm_source')
          ? 'Check the source agent, then approve to start review.'
          : 'Approval needed to continue.'}
      </p>}

      {/* The Agent Node this run drives — the answer to "which node is this
          run about?". Outside the disclosure button (no nested buttons), and
          always visible because it is the link back to the canvas. */}
      {linkedAgent !== null && (
        <div
          className="px-2 pb-1.5 flex items-baseline gap-1.5 flex-wrap text-micro"
          data-testid={`run-agent-${run.id}`}
        >
          <span className="text-text-muted">{currentAgents.length > 0 ? 'Working on' : 'Agent node'}</span>
          {/* The headline already names it; repeat only a different node. */}
          {(
            <span className="font-mono text-text-secondary break-words min-w-0">
              {linkedAgentLabel ?? `#${linkedAgent}`}
            </span>
          )}
          <button
            type="button"
            onClick={() => onFocusAgent(linkedAgent)}
            disabled={openingAgentId !== null}
            data-testid={`run-agent-open-${run.id}`}
            title="Open agent"
            className="min-h-[24px] px-1 rounded-md text-accent-cyan hover:bg-accent-cyan/10"
          >
            {openingAgentId === linkedAgent ? 'Opening…' : 'Open'}
          </button>
        </div>
      )}

      {/* Controls. Outside the disclosure button — nesting a button inside
          a button is invalid HTML and breaks keyboard semantics. */}
      {(run.state === 'running' ||
        run.state === 'paused' ||
        blockedSteps.length > 0) && (
        <div className="px-2 pb-1.5 flex items-center gap-1 flex-wrap">
          {expanded && run.state === 'running' && (
            <button
              type="button"
              onClick={onPause}
              disabled={busy}
              title="Stop advancing and release this run's mesh slot for queued work"
              data-testid={`run-pause-${run.id}`}
              className="min-h-[24px] px-1.5 py-0.5 text-micro rounded-md bg-text-muted/10 text-text-muted hover:text-text-primary disabled:opacity-40"
            >
              Pause
            </button>
          )}
          {run.state === 'paused' && (
            <button
              type="button"
              onClick={onResume}
              disabled={busy}
              title="Return this run to the queue; it continues when a run slot is free"
              data-testid={`run-resume-${run.id}`}
              className="min-h-[24px] px-1.5 py-0.5 text-micro rounded-md bg-accent-cyan/15 text-accent-cyan hover:bg-accent-cyan/25 disabled:opacity-40"
            >
              Resume
            </button>
          )}
          {expanded && (run.state === 'running' || run.state === 'paused') && (
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              data-testid={`run-cancel-${run.id}`}
              className="min-h-[24px] px-1.5 py-0.5 text-micro rounded-md text-status-error hover:bg-status-error/10 disabled:opacity-40"
            >
              Cancel
            </button>
          )}
          {blockedSteps.map((s) => (
            <span
              key={s.node_id}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-status-warning/15 text-status-warning text-micro min-w-0"
              data-testid={`blocked-badge-${run.id}-${s.node_id}`}
            >
              <span className="font-mono break-words min-w-0">{s.node_id}</span>
              <button
                type="button"
                onClick={() => onApprove(s.node_id)}
                disabled={busy || run.state !== 'running'}
                aria-label={`Approve ${s.node_id} on run ${run.id}`}
                data-testid={`approve-${run.id}-${s.node_id}`}
                className="min-h-[24px] min-w-[24px] px-1 rounded-md bg-status-warning/25 hover:bg-status-warning/40 font-semibold shrink-0 disabled:opacity-40"
              >
                Approve
              </button>
            </span>
          ))}
        </div>
      )}

      {/* A run that needs a person says what happened and what to do right here,
          with the actions that advance it. A collapsed card still surfaces it:
          a failure you have to expand to find is a failure you miss. */}
      {showNextSteps && !expanded && (
        <div className="px-2 pb-2">
        {problemStep && <p className="text-micro text-status-warning break-words mb-1">
          {describeProblem({ state: run.state, role: nodeRoleLabel(problemStep.node_id, nodeIndex.get(problemStep.node_id)?.type), status: problemStep.status, error: problemStep.error_message }).happened}
          {problemStep.error_message && <span
            className="mt-0.5 block line-clamp-2 break-words text-text-secondary"
            data-testid={`run-error-summary-${run.id}`}
            title={problemStep.error_message}
          >
            {problemStep.error_message}
          </span>}
        </p>}
        <button type="button" onClick={onToggleExpanded} aria-expanded={expanded} aria-controls={panelId} className="min-h-[24px] px-2 rounded-md bg-status-warning/15 text-status-warning text-micro">
          Resolve {run.state === 'failed' ? 'failed step' : 'uncertain result'}
        </button>
        </div>
      )}
      {showNextSteps && expanded ? (
        <RunNextSteps
          run={run}
          steps={steps}
          roleLabel={(nodeId) => nodeRoleLabel(nodeId, nodeIndex.get(nodeId)?.type)}
          busy={busy}
        />
      ) : (
        !showNextSteps && firstError !== null && (
          <p
            className="px-2 pb-1.5 text-micro text-status-error break-words"
            data-testid={`run-error-${run.id}`}
          >
            ⚠ {firstError.error_message}
          </p>
        )
      )}

      <div id={panelId} hidden={!expanded}>
        {expanded && (
          <div className="px-2 pb-2 border-t border-border-subtle pt-1.5">
            <ExpandedRunProgress runId={run.id} roleLabel={(nodeId) => nodeRoleLabel(nodeId, nodeIndex.get(nodeId)?.type)} />
            <CircuitEvidenceHistory
              key={run.id}
              decisions={!showNextSteps}
              runId={run.id}
              updatedAt={run.updated_at}
              nodeLabel={(nodeId) => nodeRoleLabel(nodeId, nodeIndex.get(nodeId)?.type)}
            />
          {/* Provenance behind the disclosure: trigger identity (dedupe key)
              and progress. Neither answers "what happened / why", so neither
              costs a headline line. */}
          <div className="flex items-baseline gap-1.5 flex-wrap mb-1.5">
            {progress.total > 0 && (
              <span
                className="text-micro text-text-muted shrink-0"
                data-testid={`run-progress-${run.id}`}
              >
                {progress.finished}/{progress.total} steps
              </span>
            )}
            <span
              className="text-micro text-text-muted break-all min-w-0"
              data-testid={`run-trigger-${run.id}`}
              title={run.trigger_identity}
            >
              {run.trigger_identity}
            </span>
          </div>

          {retried.length > 0 && (
            <p className="text-micro text-status-warning mb-1.5" data-testid={`run-retries-${run.id}`}>
              {retried.length === 1
                ? `1 step was retried (${retried[0].node_id}, pass ${retried[0].attempt}).`
                : `${retried.length} steps were retried.`}
            </p>
          )}

          {steps.length === 0 ? (
            <p className="text-micro text-text-muted">No steps recorded yet.</p>
          ) : (
            // The timeline. One row per step, vertical so length costs
            // height (which the body scrolls) rather than width (which it
            // must not).
            <ol className="flex flex-col gap-1" data-testid={`run-steps-${run.id}`}>
              {steps.map((s) => {
                const stepDuration = stepDurationMs(s);
                const stepStarted = s.started_at === null ? Number.NaN : ledgerTimestampMs(s.started_at);
                const stepFinished = s.completed_at === null ? Number.NaN : ledgerTimestampMs(s.completed_at);
                const clock = new Date(now ?? Date.now());
                const kind = nodeIndex.get(s.node_id)?.type;
                const verdict = stepVerdict(s, kind, context);
                const pass = stepPassLabel(s);
                const report = reviewReport(s, kind, context);
                const stepAgent = s.agent_node_id;
                const stepAgentLabel = stepAgent === null ? null : agentName(stepAgent);
                return (
                  <li
                    key={s.node_id}
                    className="rounded-sm border border-border-subtle bg-bg-card p-1.5 text-micro"
                    data-testid={`run-step-${run.id}-${s.node_id}`}
                    data-step-status={s.status}
                  >
                    <div className="flex items-baseline gap-1.5 flex-wrap">
                      <span className="text-text-primary break-words min-w-0">
                        {nodeRoleLabel(s.node_id, kind)}
                      </span>
                      {pass !== null && <span className="text-text-muted shrink-0">· {pass}</span>}
                      {verdict !== null ? (
                        <span
                          className={`${verdictTextClass(verdict.tone)} font-semibold shrink-0`}
                          data-testid={`run-step-verdict-${run.id}-${s.node_id}`}
                        >
                          {verdict.label}
                        </span>
                      ) : (
                        <>
                          <span
                            className={`${statusTextClass(s.status)} ${
                              s.status === 'running' ? 'animate-pulse' : ''
                            } shrink-0`}
                          >
                            {stepStatusLabel(s.status)}
                          </span>
                          {/* Gate steps finish `completed` but carry the real
                              verdict (`green`/`red`/`working`) in `outcome` —
                              that's the branch the run took. Kept only when no
                              dedicated verdict label applies. */}
                          {s.outcome !== null && s.outcome !== s.status && (
                            <span className="text-text-secondary shrink-0">· {s.outcome}</span>
                          )}
                        </>
                      )}
                      {/* Same line, wrapping when narrow: a step reads at a glance
                          rather than as three stacked rows. The raw node id is
                          shown only when the role label is not already it. */}
                      {nodeRoleLabel(s.node_id, kind) !== s.node_id && (
                        <span className="font-mono break-words min-w-0 text-text-muted">{s.node_id}</span>
                      )}
                      {Number.isFinite(stepStarted) && (
                        <span className="min-w-0 break-words text-text-muted" data-testid={`run-step-times-${run.id}-${s.node_id}`}>
                          · {formatWallClock(stepStarted, clock)}
                          {Number.isFinite(stepFinished) ? ` → ${formatWallClock(stepFinished, clock)}` : ''}
                        </span>
                      )}
                      {stepDuration !== null && (
                        <span className="min-w-0 break-words text-text-muted">· {formatDurationMs(stepDuration)}</span>
                      )}
                      {/* Wraps rather than refusing to shrink: at 1.5x text a long
                          agent name otherwise pushed the 240px Probe sideways. */}
                      {stepAgent !== null && (
                        <span className="min-w-0 break-words text-text-muted">
                          · agent{' '}
                          <span className="font-mono text-text-secondary">
                            {stepAgentLabel ?? `#${stepAgent}`}
                          </span>
                          <button
                            type="button"
                            onClick={() => onFocusAgent(stepAgent)}
                            disabled={openingAgentId !== null}
                            data-testid={`run-step-agent-open-${run.id}-${s.node_id}`}
                            className="ml-1 inline-flex min-h-[24px] min-w-[24px] items-center justify-center text-accent-cyan hover:underline"
                          >
                            {openingAgentId === stepAgent ? 'Opening…' : 'Open'}
                          </button>
                        </span>
                      )}
                    </div>
                    {report !== null && (
                      <details
                        className="mt-0.5"
                        data-testid={`run-review-report-${run.id}-${s.node_id}`}
                      >
                        <summary className="cursor-pointer text-accent-cyan">
                          {context[`node.${s.node_id}.review_verdict_source`] === 'operator' ? 'View human review note' : 'View review report'}
                        </summary>
                        <pre className="mt-0.5 whitespace-pre-wrap break-words text-text-secondary font-mono">
                          {report}
                        </pre>
                      </details>
                    )}
                    {s.error_message !== null && s.error_message !== '' && (
                      // Per-step log surface. A problem step shows its text up
                      // front; a note left on a step that finished fine is
                      // tucked away so it does not read as a failure.
                      s.status === 'completed' ? (
                        <details className="mt-0.5" data-testid={`run-step-note-${run.id}-${s.node_id}`}>
                          <summary className="cursor-pointer text-text-muted">Note</summary>
                          <pre className="mt-0.5 whitespace-pre-wrap break-words font-mono text-text-secondary">
                            {s.error_message}
                          </pre>
                        </details>
                      ) : (
                        <pre className={`mt-0.5 whitespace-pre-wrap break-words font-mono ${s.status === 'blocked' || s.status === 'unverified' ? 'text-status-warning' : 'text-status-error'}`}>
                          {s.error_message}
                        </pre>
                      )
                    )}
                  </li>
                );
              })}
            </ol>
          )}
          </div>
        )}
      </div>
    </li>
  );
}
