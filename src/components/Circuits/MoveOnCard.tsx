import { useState } from 'react';
import type { CircuitGraph } from '../../types/generated/CircuitGraph';
import type { CircuitStepPush } from '../../types/generated/CircuitStepPush';
import type { StepPushOutcome } from '../../types/generated/StepPushOutcome';
import { pushCircuitStep, recordCircuitOutcome } from '../../lib/tauri/circuitEvidence';
import { formatError } from '../../lib/errorUtils';
import { lastRoundGuidance, RECHECK_REASON } from './runNextSteps';
import { moveOnPlan, waitReason } from './runMoveOn';
import { GHOST_BUTTON, PRIMARY_BUTTON } from './runActionStyles';

export interface StepWorker {
  name: string;
  agentNodeId: number | null;
}

export function MoveOnCard({ push, graph, runId, revision, worker, nameOf, unsure, othersActive, canRecheck, busy, onOpenAgent, onChanged, onRefused }: {
  push: CircuitStepPush;
  graph: CircuitGraph;
  runId: number;
  revision: number;
  worker: StepWorker;
  nameOf: (nodeId: string) => string;
  unsure: boolean;
  othersActive: boolean;
  canRecheck: boolean;
  busy: boolean;
  onOpenAgent: (agentNodeId: number) => void;
  onChanged: () => void;
  onRefused: () => void;
}) {
  const [pending, setPending] = useState<StepPushOutcome | 'recheck' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const plan = moveOnPlan(push, graph, nameOf, othersActive);
  if (plan === null) return null;

  async function act(action: StepPushOutcome | 'recheck') {
    setPending(action);
    setError(null);
    const step = { run_id: runId, node_id: push.node_id, attempt: push.attempt, expected_revision: revision };
    try {
      if (action === 'recheck') await recordCircuitOutcome({ ...step, action, reason: RECHECK_REASON });
      else await pushCircuitStep({ ...step, outcome: action, reason: '' });
      onChanged();
    } catch (cause) {
      setError(formatError(cause));
      onRefused();
    } finally {
      setPending(null);
    }
  }

  const held = push.overrides !== null || unsure;
  const reason = push.held_by != null ? waitReason(push.held_by, worker.name) : null;
  const why = reason?.text ?? push.overrides ?? `Buildmesh can't tell whether ${worker.name} has finished.`;
  const inTerminal = reason?.inTerminal === true && worker.agentNodeId !== null;
  const disabled = busy || pending !== null;
  const openAgent = worker.agentNodeId === null || !held ? null : (
    <button type="button" onClick={() => onOpenAgent(worker.agentNodeId!)} className={inTerminal ? PRIMARY_BUTTON : GHOST_BUTTON}>
      Open {worker.name}
    </button>
  );

  return (
    <section aria-label="Move this step on" data-testid={`run-overview-push-${push.node_id}`} data-held={held}
      className={`rounded-md border p-2 ${held ? 'border-status-warning/40 bg-status-warning/5' : 'border-border-subtle bg-bg-base/50'}`}>
      <p className={`break-words ${held ? 'text-text-primary' : 'text-text-secondary'}`}>
        {held ? why : `If ${worker.name} has already finished, you don't have to wait.`}
      </p>
      {plan.next !== null && <p className="mt-0.5 break-words text-text-secondary">Next: {plan.next}.</p>}
      {push.ends_review && !push.starts_next_review && (
        <p className="mt-0.5 break-words text-text-secondary">{lastRoundGuidance(push.review_again)}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {inTerminal && openAgent}
        <button type="button" disabled={disabled} onClick={() => void act(plan.primary.outcome)}
          data-testid={`run-overview-push-${push.node_id}-${plan.primary.outcome}`}
          className={held && !inTerminal ? PRIMARY_BUTTON : GHOST_BUTTON}>
          {pending === plan.primary.outcome ? 'Moving on…' : plan.primary.label}
        </button>
        {!inTerminal && openAgent}
        {plan.alternatives.map((choice) => (
          <button key={choice.outcome} type="button" disabled={disabled} onClick={() => void act(choice.outcome)}
            data-testid={`run-overview-push-${push.node_id}-${choice.outcome}`} className={GHOST_BUTTON}>
            {pending === choice.outcome ? 'Moving on…' : choice.label}
          </button>
        ))}
        {canRecheck && (
          <button type="button" disabled={disabled} onClick={() => void act('recheck')} className={GHOST_BUTTON}>
            {pending === 'recheck' ? 'Checking…' : 'Check again'}
          </button>
        )}
      </div>
      {error !== null && <p role="alert" className="mt-1.5 break-words text-status-error">{error}</p>}
    </section>
  );
}
