import { useEffect, useState } from 'react';
import { useCircuitRunUpdates } from '../../lib/streams/circuitRunStream';
import {
  circuitRunAttention,
  recordCircuitOutcome,
  recoverFailedCircuitRun,
} from '../../lib/tauri/circuitEvidence';
import { formatError } from '../../lib/errorUtils';
import type { AutopilotCircuitRun } from '../../types/generated/AutopilotCircuitRun';
import type { AutopilotCircuitRunStep } from '../../types/generated/AutopilotCircuitRunStep';
import type { CheckpointAction } from '../../types/generated/CheckpointAction';
import type { CircuitRunAttention } from '../../types/generated/CircuitRunAttention';
import { checkpointActionLabel, checkpointActionNeedsEvidence, describeProblem, lastRoundGuidance, RECHECK_REASON, recoveryGuidance } from './runNextSteps';
import { runFailureStep } from './runStepPresentation';
import { GHOST_BUTTON, PRIMARY_BUTTON } from './runActionStyles';
import { CopyPromptPayload } from './CopyPromptPayload';

/** A backend answer we can rely on, or `null` (a mock or a skewed build). */
function usable(value: unknown): CircuitRunAttention | null {
  const candidate = value as Partial<CircuitRunAttention> | null;
  return candidate !== null &&
    typeof candidate === 'object' &&
    typeof candidate.revision === 'number' &&
    Array.isArray(candidate.checkpoints)
    ? (candidate as CircuitRunAttention)
    : null;
}

/** Does this run currently need a person? Cheap, so the card can decide to mount. */
export function runNeedsNextSteps(
  run: Pick<AutopilotCircuitRun, 'state'>,
  steps: ReadonlyArray<Pick<AutopilotCircuitRunStep, 'status' | 'error_message'>>,
): boolean {
  if (run.state === 'failed') return runFailureStep(steps) !== null;
  return run.state === 'running' && steps.some((step) => step.status === 'unverified');
}

const ACTION_ORDER: CheckpointAction[] = ['retry', 'manual_delivered', 'completed', 'review_pass', 'review_fail', 'recheck', 'not_performed'];

function orderedActions(actions: readonly CheckpointAction[]): CheckpointAction[] {
  return ACTION_ORDER.filter((action) => actions.includes(action));
}

interface RunNextStepsProps {
  run: AutopilotCircuitRun;
  steps: ReadonlyArray<AutopilotCircuitRunStep>;
  /** A circuit node id in the card's own words (`Review`). */
  roleLabel: (nodeId: string) => string;
  /** Parent-level busy flag (another card action is in flight). */
  busy: boolean;
}

export function RunNextSteps({ run, steps, roleLabel, busy }: RunNextStepsProps) {
  const [attention, setAttention] = useState<CircuitRunAttention | null>(null);
  const [note, setNote] = useState('');
  const [recording, setRecording] = useState<{
    nodeId: string;
    attempt: number;
    action: CheckpointAction;
    revision: number;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  // Live transitions of THIS run. `circuit-run-updated` is owned by
  // `lib/streams/circuitRunStream` (issue #2531) — the owner filters the
  // event down to the run in scope, so this panel never matches a raw
  // payload itself.
  const runUpdates = useCircuitRunUpdates(run.id);
  // Manual refresh counter — the panel's own actions re-read the run
  // after the backend accepted the outcome.
  const [refresh, setRefresh] = useState(0);
  const failed = run.state === 'failed';

  useEffect(() => {
    let current = true;
    circuitRunAttention(run.id).then(
      (next) => {
        if (!current) return;
        setAttention(usable(next));
        setReadError(null);
      },
      (cause: unknown) => {
        if (!current) return;
        setAttention(null);
        setReadError(formatError(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [run.id, run.updated_at, refresh, runUpdates]);

  const failure = runFailureStep(steps);
  const recovery = attention?.recovery ?? null;
  const unverified = steps.filter((step) => step.status === 'unverified');
  const guidance = recoveryGuidance(recovery);
  const problemStep = failed ? failure : (unverified[0] ?? null);
  if (problemStep === null) return null;
  const problem = describeProblem({
    state: run.state,
    role: roleLabel(problemStep.node_id),
    status: problemStep.status,
    error: problemStep.error_message,
  });
  const disabled = busy || pending;
  const checkpoints = (attention?.checkpoints ?? []).filter((checkpoint) =>
    unverified.some((step) => step.node_id === checkpoint.node_id));

  async function act(work: () => Promise<void>) {
    setPending(true);
    setError(null);
    try {
      await work();
      setNote('');
      setRecording(null);
      setRefresh((value) => value + 1);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setPending(false);
    }
  }

  const retry = () =>
    act(() =>
      recoverFailedCircuitRun({
        run_id: run.id,
        node_id: recovery!.node_id,
        attempt: recovery!.attempt,
        expected_revision: attention!.revision,
        action: 'retry',
        reason: note,
      }),
    );
  const proceed = () =>
    act(() =>
      recoverFailedCircuitRun({
        run_id: run.id,
        node_id: recovery!.node_id,
        attempt: recovery!.attempt,
        expected_revision: attention!.revision,
        action: 'continue',
        reason: note,
      }),
    );
  const record = (nodeId: string, attempt: number, action: CheckpointAction, revision = attention!.revision) =>
    act(() =>
      recordCircuitOutcome({
        run_id: run.id,
        node_id: nodeId,
        attempt,
        expected_revision: revision,
        action,
        reason: action === 'recheck' ? RECHECK_REASON : checkpointActionNeedsEvidence(action) ? note : '',
      }),
    );

  const frame = failed
    ? 'border-status-error/40 bg-status-error/5'
    : 'border-status-warning/40 bg-status-warning/5';

  return (
    <section
      className={`mx-2 mb-1.5 rounded-md border p-2 text-meta ${frame}`}
      data-testid={`run-next-${run.id}`}
      aria-label="What to do next"
    >
      <p className="font-semibold text-text-primary" data-testid={`run-next-happened-${run.id}`}>
        {!failed && checkpoints.some((checkpoint) => checkpoint.node_id === problemStep.node_id && checkpoint.actions.some(checkpointActionNeedsEvidence))
          ? 'The review gave no clear verdict. Read it, then decide.'
          : problem.happened}
      </p>
      {problem.detail !== null && (
        <details className="mt-0.5">
          <summary className="cursor-pointer text-text-muted">Technical detail</summary>
          <p
            className="mt-0.5 whitespace-pre-wrap break-words font-mono text-text-secondary"
            data-testid={failed ? `run-error-${run.id}` : `run-next-detail-${run.id}`}
          >
            {problem.detail}
          </p>
        </details>
      )}

      {failed && (
        <>
          <ul className="mt-1 list-disc pl-4 text-text-secondary" data-testid={`run-next-todo-${run.id}`}>
            {guidance.todo.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
          {recovery !== null && attention !== null && (
            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
              {guidance.retry.available && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => void retry()}
                  data-testid={`run-recover-retry-${run.id}`}
                  className={PRIMARY_BUTTON}
                >
                  Retry this step
                </button>
              )}
              {guidance.continue.available && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => void proceed()}
                  data-testid={`run-recover-continue-${run.id}`}
                  className={guidance.retry.available ? GHOST_BUTTON : PRIMARY_BUTTON}
                >
                  I&apos;ve done this — continue
                </button>
              )}
            </div>
          )}
        </>
      )}

      {!failed && attention !== null && (
        <div className="mt-1.5 space-y-1.5">
          {checkpoints.map((checkpoint) => (
            <div key={`${checkpoint.node_id}:${checkpoint.attempt}`} data-testid={`run-checkpoint-${run.id}-${checkpoint.node_id}`}>
              {checkpoints.length > 1 && <p className="text-text-secondary">{roleLabel(checkpoint.node_id)}</p>}
              {checkpoint.actions.includes('manual_delivered') && (
                <p className="text-text-secondary">Copy the prompt, send it in the agent&apos;s terminal, then choose Sent manually.</p>
              )}
              <div className="mt-0.5 flex items-center gap-1.5 flex-wrap">
                {checkpoint.actions.includes('manual_delivered') && <CopyPromptPayload
                  key={`${checkpoint.node_id}:${checkpoint.attempt}:${attention.revision}`}
                  request={{ run_id: run.id, node_id: checkpoint.node_id, attempt: checkpoint.attempt, expected_revision: attention.revision }}
                  disabled={disabled}
                />}
                {orderedActions(checkpoint.actions).map((action, index, all) => {
                  const needsNote = checkpointActionNeedsEvidence(action);
                  const open =
                    recording?.nodeId === checkpoint.node_id &&
                    recording.attempt === checkpoint.attempt &&
                    recording.action === action;
                  return (
                    <button
                      key={action}
                      type="button"
                      disabled={disabled}
                      aria-expanded={needsNote ? open : undefined}
                      onClick={() =>
                        needsNote
                          ? setRecording(open ? null : { nodeId: checkpoint.node_id, attempt: checkpoint.attempt, action, revision: attention.revision })
                          : void record(checkpoint.node_id, checkpoint.attempt, action)
                      }
                      data-testid={`run-checkpoint-${run.id}-${checkpoint.node_id}-${action}`}
                      className={index === 0 && all.length > 1 && !needsNote ? PRIMARY_BUTTON : GHOST_BUTTON}
                    >
                      {checkpointActionLabel(action, checkpoint.starts_next_review, checkpoint.ends_review)}
                    </button>
                  );
                })}
              </div>
              {checkpoint.ends_review && !checkpoint.starts_next_review && (
                <p className="mt-0.5 text-text-secondary">{lastRoundGuidance(checkpoint.review_again)}</p>
              )}
            </div>
          ))}
          {recording !== null && (
            <div className="space-y-1.5">
              <label className="block text-text-secondary">
                {recording.action === 'review_fail'
                  ? 'What should change? This is sent to the implementation agent.'
                  : 'Why does it pass? This is quoted to the implementation agent if the circuit goes on to merge.'}
                <textarea
                  autoFocus
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  disabled={disabled}
                  data-testid={`run-checkpoint-note-${run.id}`}
                  rows={3}
                  className="mt-1 block w-full min-w-0 rounded-sm border border-border-subtle bg-bg-card p-1 text-text-primary"
                />
              </label>
              <button
                type="button"
                disabled={disabled || note.trim() === ''}
                onClick={() => void record(recording.nodeId, recording.attempt, recording.action, recording.revision)}
                data-testid={`run-checkpoint-confirm-${run.id}`}
                className={PRIMARY_BUTTON}
              >
                {recording.action === 'review_fail' ? 'Send changes' : 'Pass the review'}
              </button>
            </div>
          )}
          {checkpoints.length === 0 && (
            <p className="text-text-muted">Buildmesh is still checking on its own.</p>
          )}
        </div>
      )}

      {readError !== null && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <p role="alert" className="min-w-0 break-words text-status-error">Could not load what you can do: {readError}</p>
          <button type="button" onClick={() => setRefresh((value) => value + 1)} className={GHOST_BUTTON}>Retry loading</button>
        </div>
      )}
      {error !== null && (
        <p role="alert" className="mt-1 break-words text-status-error" data-testid={`run-next-error-${run.id}`}>
          {error}
        </p>
      )}
    </section>
  );
}
