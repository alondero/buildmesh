import { useState } from 'react';
import type { AgentNode } from '../../stores/agentNodeStore';
import { canResumeSuspendedNode } from '../../lib/suspended';

export type OverlayStatus = 'error' | 'lost' | 'suspended';

export function isOverlayStatus(status: string): status is OverlayStatus {
  return status === 'error' || status === 'lost' || status === 'suspended';
}

interface NodeTerminalOverlayProps {
  node: AgentNode;
  errorMessage?: string;
  onResume: () => Promise<void>;
  onRestartFresh: () => Promise<void>;
  onDetails: () => void;
  onDismiss: () => void;
}

const PRIMARY_BTN =
  'min-h-[32px] rounded-md border border-transparent bg-accent-cyan/80 px-3 py-1.5 text-xs font-medium text-on-accent-cyan transition-colors hover:bg-accent-cyan active:bg-accent-blue disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent-cyan';
const SECONDARY_BTN =
  'min-h-[32px] rounded-md border border-border-strong bg-bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent-cyan';
const QUIET_BTN =
  'min-h-[24px] rounded-md px-2 py-1 text-xs text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent-cyan';

interface OverlayAction {
  kind: 'resume' | 'fresh';
  label: string;
  busyLabel: string;
  run: () => Promise<void>;
}

export function NodeTerminalOverlay({
  node,
  errorMessage,
  onResume,
  onRestartFresh,
  onDetails,
  onDismiss,
}: NodeTerminalOverlayProps) {
  const [busyAction, setBusyAction] = useState<'resume' | 'fresh' | null>(null);
  const canResume = canResumeSuspendedNode(node);
  const hasSessionId = typeof node.cli_session_id === 'string' && node.cli_session_id.length > 0;
  const busy = busyAction !== null;

  const runAction = async (kind: 'resume' | 'fresh', fn: () => Promise<void>) => {
    if (busy) return;
    setBusyAction(kind);
    try {
      await fn();
    } catch {
      return;
    } finally {
      setBusyAction(null);
    }
  };

  let title: string;
  let description: string;
  let toneClass: string;
  const actions: OverlayAction[] = [];

  const freshAction: OverlayAction = {
    kind: 'fresh',
    label: 'Start fresh',
    busyLabel: 'Starting…',
    run: onRestartFresh,
  };

  if (node.status === 'error') {
    title = hasSessionId ? 'Agent stopped with an error' : 'Agent failed to start';
    description = errorMessage
      ? errorMessage
      : 'The agent process exited or could not start. Retry to launch again or inspect node details.';
    toneClass = 'border-status-error/40';
    actions.push({
      kind: 'resume',
      label: hasSessionId ? 'Resume' : 'Retry',
      busyLabel: hasSessionId ? 'Resuming…' : 'Retrying…',
      run: onResume,
    });
    if (hasSessionId) actions.push(freshAction);
  } else if (node.status === 'lost') {
    title = 'Session lost';
    description = 'This node stopped without a recoverable session identity.';
    toneClass = 'border-status-error/40';
    actions.push(freshAction);
  } else {
    title = 'Session suspended';
    description = canResume
      ? 'Resume this agent where it left off, or start a fresh session.'
      : 'No saved session ID was captured for this node. Start a fresh session to continue.';
    toneClass = 'border-accent-violet/40';
    if (canResume) {
      actions.push({
        kind: 'resume',
        label: 'Resume',
        busyLabel: 'Resuming…',
        run: onResume,
      });
    }
    actions.push(freshAction);
  }

  return (
    <div
      data-testid="node-terminal-overlay"
      role={node.status === 'error' ? 'alert' : 'region'}
      aria-label={title}
      onClick={(e) => e.stopPropagation()}
      className="absolute inset-0 z-10 flex items-center justify-center bg-bg-base/85 p-4 backdrop-blur-[2px]"
    >
      <div className={`w-full max-w-sm rounded-lg border ${toneClass} bg-bg-card p-4 shadow-md`}>
        <h3 className="text-sm font-semibold text-text-primary">{title}</h3>
        <p className="mt-1.5 max-h-28 overflow-y-auto break-words text-xs leading-relaxed text-text-secondary [overflow-wrap:anywhere]">
          {description}
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {actions.map((action, index) => (
            <button
              key={action.kind}
              type="button"
              disabled={busy}
              onClick={() => void runAction(action.kind, action.run)}
              className={index === 0 ? PRIMARY_BTN : SECONDARY_BTN}
            >
              {busyAction === action.kind ? action.busyLabel : action.label}
            </button>
          ))}

          <button
            type="button"
            disabled={busy}
            onClick={onDetails}
            className={SECONDARY_BTN}
          >
            Node details
          </button>
        </div>

        <div className="mt-3 flex justify-end border-t border-border-subtle pt-2">
          <button
            type="button"
            disabled={busy}
            onClick={onDismiss}
            className={QUIET_BTN}
          >
            Show terminal
          </button>
        </div>
      </div>
    </div>
  );
}
