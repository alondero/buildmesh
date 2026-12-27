import { useState } from 'react';
import { writeTextToClipboard } from '../../lib/clipboard';
import { canResumeSuspendedNode, conversationNeverStarted } from '../../lib/suspended';
import { cloudSessionUrl } from '../../lib/nodeTask';
import { SafeLink } from '../shared/SafeLink';
import { addToast } from '../../stores/toastStore';
import type { AgentNode } from '../../types/generated/AgentNode';
import { OVERLAY_PRIMARY_BTN, OVERLAY_SECONDARY_BTN, TerminalOverlayCard } from '../Terminal/TerminalOverlayCard';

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

const QUIET_BTN =
  'min-h-[24px] rounded-md px-2 py-1 text-micro text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent-cyan';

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
  const cloudUrl = cloudSessionUrl(node);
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

  const copyableError = node.status === 'error' ? errorMessage : undefined;

  const copyError = async (message: string) => {
    if (await writeTextToClipboard(message)) {
      addToast(node.name, 'Error copied to the clipboard.', 'success');
    } else {
      addToast(node.name, "Couldn't copy the error: the clipboard is not available here.", 'error');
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
    const leadsWithFresh = hasSessionId && conversationNeverStarted(node);
    title = hasSessionId && !leadsWithFresh ? 'Agent stopped with an error' : 'Agent failed to start';
    description = errorMessage
      ? errorMessage
      : `The agent process exited or could not start. ${leadsWithFresh ? 'Start fresh' : 'Retry'} to launch again or inspect node details.`;
    toneClass = 'border-status-error/40';
    if (leadsWithFresh) actions.push(freshAction);
    actions.push({
      kind: 'resume',
      label: hasSessionId ? 'Resume' : 'Retry',
      busyLabel: hasSessionId ? 'Resuming…' : 'Retrying…',
      run: onResume,
    });
    if (hasSessionId && !leadsWithFresh) actions.push(freshAction);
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

  if (cloudUrl !== null) {
    description = node.status === 'error'
      ? `${description} The cloud session is not affected: open it on claude.ai.`
      : 'The cloud session does not depend on this terminal. Open it on claude.ai, or resume it here if your Claude account can attach to cloud sessions.';
  }

  return (
    <TerminalOverlayCard testId="node-terminal-overlay" role={node.status === 'error' ? 'alert' : 'region'}
      title={title} description={description} toneClass={toneClass}>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {cloudUrl !== null && (
          <SafeLink url={cloudUrl} external className={`${OVERLAY_PRIMARY_BTN} inline-flex items-center`}>
            Open on claude.ai
          </SafeLink>
        )}
        {actions.map((action, index) => (
          <button
            key={action.kind}
            type="button"
            disabled={busy}
            onClick={() => void runAction(action.kind, action.run)}
            className={index === 0 && cloudUrl === null ? OVERLAY_PRIMARY_BTN : OVERLAY_SECONDARY_BTN}
          >
            {busyAction === action.kind ? action.busyLabel : action.label}
          </button>
        ))}

        <button
          type="button"
          disabled={busy}
          onClick={onDetails}
          className={OVERLAY_SECONDARY_BTN}
        >
          Node details
        </button>

        {copyableError && (
          <button
            type="button"
            onClick={() => void copyError(copyableError)}
            className={OVERLAY_SECONDARY_BTN}
          >
            Copy error
          </button>
        )}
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
    </TerminalOverlayCard>
  );
}
