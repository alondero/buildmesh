import type { ReactNode } from 'react';
import { focusAgentNode } from '../../../lib/focusAgentNode';
import { SafeLink } from '../../shared/SafeLink';
import type { RoomMessage } from '../../../stores/meshRoomStore';
import type { RoomAction } from '../../../types/generated/RoomAction';
import type { RoomActionResult } from '../../../types/generated/RoomActionResult';

export interface ActionDecisions {
  activeTaskId: string | null;
  awaitingTaskId: string | null;
  awaitingMessageId: string | null;
  onDecide: (approved: boolean) => void;
}

type Standing = 'awaiting' | 'waiting' | 'unrecorded' | 'unanswered' | 'running' | 'interrupted' | 'succeeded' | 'partial' | 'failed' | 'cancelled';

export function actionStanding(messageId: string, action: RoomAction, decisions: ActionDecisions): Standing {
  const live = decisions.activeTaskId === action.taskId;
  if (action.state === 'proposed') {
    if (!live) return 'unanswered';
    if (decisions.awaitingTaskId !== action.taskId) return 'waiting';
    return decisions.awaitingMessageId === messageId ? 'awaiting' : 'unrecorded';
  }
  if (action.state === 'running') return live ? 'running' : 'interrupted';
  return action.state;
}

const chipBase = 'shrink-0 rounded-md px-1.5 py-px text-micro font-medium ring-1 ring-inset';
const neutralChip = `${chipBase} bg-bg-card-hover text-text-secondary ring-border-default`;
const amberChip = `${chipBase} bg-accent-amber/15 text-status-warning-strong ring-accent-amber/30`;

const STANDING: Record<Standing, { label: string; chip: string; note?: string }> = {
  awaiting: { label: 'Needs your confirmation', chip: amberChip },
  waiting: { label: 'Preparing', chip: neutralChip },
  unrecorded: { label: 'Outcome not recorded', chip: amberChip, note: 'Buildmesh could not record what happened to this action. Ask Companion before repeating it.' },
  unanswered: { label: 'Not run', chip: neutralChip, note: 'Buildmesh closed before this was confirmed, so nothing was changed.' },
  running: { label: 'Running', chip: neutralChip },
  interrupted: { label: 'Interrupted', chip: amberChip, note: 'Buildmesh closed while this was running. Check what happened before asking again.' },
  succeeded: { label: 'Done', chip: `${chipBase} bg-accent-green/10 text-status-success-strong ring-accent-green/30` },
  partial: { label: 'Partly done', chip: amberChip },
  failed: { label: 'Failed', chip: `${chipBase} bg-status-error/10 text-status-error-strong ring-status-error/30` },
  cancelled: { label: 'Cancelled', chip: neutralChip, note: 'Nothing was changed.' },
};

function Fields({ action }: { action: RoomAction }) {
  return <dl className="mt-2 grid gap-2">
    {action.fields.map(field => <div key={field.label} className="min-w-0">
      <dt className="text-micro font-medium uppercase tracking-wide text-text-muted">{field.label}</dt>
      <dd className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words text-label text-text-primary">{field.value}</dd>
    </div>)}
  </dl>;
}

function Result({ result, nodeKnown }: { result: RoomActionResult; nodeKnown: (nodeId: number) => boolean }) {
  const nodeId = result.nodeId;
  let label: ReactNode = <span className="break-words font-medium text-text-primary">{result.label}</span>;
  if (result.url) {
    label = <SafeLink url={result.url} external title="Open on GitHub"
      className="break-words font-medium text-text-primary underline decoration-border-strong underline-offset-2 hover:decoration-text-secondary">{result.label}</SafeLink>;
  } else if (nodeId !== undefined && nodeKnown(nodeId)) {
    label = <button type="button" title={`Open ${result.label}`} onClick={() => { focusAgentNode(nodeId); }}
      className="min-h-6 break-all text-left font-medium text-text-primary hover:underline">{result.label}</button>;
  }
  return <li className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-label">
    {label}
    {result.note && <span className="break-words text-meta text-text-secondary">{result.note}</span>}
    {result.error && <span className="break-words text-meta text-status-error-strong">Failed: {result.error}</span>}
  </li>;
}

interface ChatActionCardProps {
  message: RoomMessage;
  action: RoomAction;
  decisions: ActionDecisions;
  nodeKnown: (nodeId: number) => boolean;
  time: ReactNode;
}

export function ChatActionCard({ message, action, decisions, nodeKnown, time }: ChatActionCardProps) {
  const standing = actionStanding(message.id, action, decisions);
  const shown = STANDING[standing];
  const awaiting = standing === 'awaiting';
  const undecided = awaiting || standing === 'waiting';
  return <article data-testid={`chat-action-${message.id}`} data-state={standing} className="py-1 pl-11">
    <div className={`rounded-md border px-3 py-2 ${awaiting ? 'border-accent-amber/30 bg-accent-amber/10' : 'border-border-subtle bg-bg-card'}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span aria-hidden className="text-accent-violet-strong">✦</span>
        <span className={shown.chip}>{shown.label}</span>
        <strong className="min-w-0 break-words text-label font-semibold text-text-primary">{action.summary}</strong>
        <span className="ml-auto shrink-0">{time}</span>
      </div>
      {shown.note && <p className="mt-1 text-meta text-text-secondary">{shown.note}</p>}
      {action.error && <p role="alert" className="mt-1 break-words text-meta text-status-error-strong">{action.error}</p>}
      {action.results.length > 0 && <ul aria-label="Result" className="mt-2 grid gap-1">
        {action.results.map((result, index) => <Result key={`${index}-${result.label}`} result={result} nodeKnown={nodeKnown} />)}
      </ul>}
      {action.fields.length > 0 && (undecided
        ? <Fields action={action} />
        : <details className="mt-2">
            <summary className="cursor-pointer text-meta text-text-secondary hover:text-text-primary">What Companion drafted</summary>
            <Fields action={action} />
          </details>)}
      {awaiting && <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" aria-label={`Confirm: ${action.summary}`} onClick={() => decisions.onDecide(true)}
          className="min-h-6 rounded-md bg-accent-cyan px-3 text-meta font-semibold text-on-accent-cyan">Confirm</button>
        <button type="button" aria-label={`Cancel: ${action.summary}`} onClick={() => decisions.onDecide(false)}
          className="min-h-6 rounded-md border border-border-default px-3 text-meta text-text-primary hover:bg-bg-card-hover">Cancel</button>
        <span className="text-micro text-text-secondary">Nothing changes until you confirm.</span>
      </div>}
    </div>
  </article>;
}
