// Blocked worktree cleanup dialog (issue #2139).
//
// Closing an Agent Node defers its worktree removal to a durable queue. A
// removal that cannot complete is a *blocked cleanup*: the directory stays, the
// queue row keeps the evidence, and this dialog is the actionable surface.
//
// Each blocked entry shows the node's identity, the full worktree path, which
// removal step failed and the OS error, how many attempts have been made and
// when the next automatic retry may run. The actions are the recoveries the
// issue asks for:
//
//   * Copy path — the on-disk folder, for Explorer / a terminal.
//   * Copy diagnostics — the whole evidence block, for a bug report.
//   * Retry — attempt the removal now, ignoring the backoff.
//   * Keep worktree — cancel the cleanup intent (the backend reports what that
//     did to the disk, because a removal may already have moved it aside).

import { useEffect, useState } from 'react';
import { Modal } from '../shared/Modal';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { useBlockedCleanupStore, type PendingHolderAction } from '../../stores/blockedCleanupStore';
import { formatError } from '../../lib/errorUtils';
import {
  formatCleanupDiagnostics,
  holderActions,
  holderSummary,
  lastAttemptLabel,
  nextRetryLabel,
  operationLabel,
} from '../../lib/worktreeCleanupDiagnostics';
import { addToast } from '../../stores/toastStore';
import type { BlockingProcess } from '../../types/generated/BlockingProcess';

const ROW_BUTTON =
  'shrink-0 px-2 py-1 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors';

function holderName(process: BlockingProcess): string {
  return `${process.name ?? 'process'} (pid ${process.pid})`;
}

function confirmationFor(pending: PendingHolderAction): {
  title: string;
  message: string;
  confirmLabel: string;
} {
  const ended = pending.steps.filter((step) => step.action === 'end-process');
  const released = pending.steps.filter((step) => step.action === 'release-handles');
  if (pending.force) {
    const parts: string[] = [];
    if (ended.length > 0) {
      parts.push(
        `End, along with every process it started: ${ended.map((step) => holderName(step.process)).join(', ')}. ` +
          'Anything unsaved in them will be lost.',
      );
    }
    if (released.length > 0) {
      parts.push(
        `Close the handles held inside the folder by: ${released.map((step) => holderName(step.process)).join(', ')}. ` +
          'Those programs keep running.',
      );
    }
    parts.push(`Buildmesh then retries the cleanup of ${pending.path}.`);
    return { title: 'Force remove this worktree?', message: parts.join(' '), confirmLabel: 'Force remove' };
  }
  const { process, action } = pending.steps[0];
  if (action === 'end-process') {
    return {
      title: `End ${holderName(process)}?`,
      message:
        'Buildmesh will force this process to end, along with every process it started. ' +
        `It was found holding ${pending.path}. Anything unsaved in it will be lost, and ` +
        'the process may already have exited — in which case nothing is ended. Buildmesh ' +
        'then retries the cleanup.',
      confirmLabel: 'End process',
    };
  }
  return {
    title: `Release the handles of ${holderName(process)}?`,
    message: process.exited
      ? `This process has already exited without releasing what it held. Buildmesh will close the handles it left open inside ${pending.path}; nothing that is still running is affected. Buildmesh then retries the cleanup.`
      : `Buildmesh will close the files and folders this program has open inside ${pending.path}. The program keeps running, though it may need restarting if it still expects them. Buildmesh then retries the cleanup.`,
    confirmLabel: 'Release handles',
  };
}

/** How often the relative time labels refresh while the dialog is open. One
 *  second keeps the backoff countdown honest without a render storm. */
const CLOCK_TICK_MS = 1000;

export function BlockedCleanupDialog() {
  const entries = useBlockedCleanupStore((s) => s.entries);
  const isOpen = useBlockedCleanupStore((s) => s.isOpen);
  const loading = useBlockedCleanupStore((s) => s.loading);
  const blockers = useBlockedCleanupStore((s) => s.blockers);
  const actionStatus = useBlockedCleanupStore((s) => s.actionStatus);
  const close = useBlockedCleanupStore((s) => s.close);
  const retry = useBlockedCleanupStore((s) => s.retry);
  const dismiss = useBlockedCleanupStore((s) => s.dismiss);
  const diagnose = useBlockedCleanupStore((s) => s.diagnose);
  const pendingAction = useBlockedCleanupStore((s) => s.pendingAction);
  const requestAction = useBlockedCleanupStore((s) => s.requestAction);
  const requestForceRemove = useBlockedCleanupStore((s) => s.requestForceRemove);
  const cancelAction = useBlockedCleanupStore((s) => s.cancelAction);
  const confirmAction = useBlockedCleanupStore((s) => s.confirmAction);
  const nowMs = useNow(isOpen);

  if (!isOpen) return null;
  const confirmation = pendingAction ? confirmationFor(pendingAction) : null;

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      addToast('Worktree', `${label} copied to the clipboard.`, 'success');
    } catch (error) {
      addToast('Worktree', `Couldn't copy the ${label.toLowerCase()}: ${formatError(error)}`, 'error');
    }
  };

  return (
    <>
    <Modal onClose={close} labelledBy="blocked-cleanup-title" maxWidth="max-w-lg">
      <h2 id="blocked-cleanup-title" className="text-meta font-semibold text-text-primary mb-2">
        Worktree cleanup blocked ({entries.length})
      </h2>
      <p className="text-micro text-text-secondary mb-4">
        Closing the node(s) succeeded — these worktree folders could not be removed and stay
        queued. Buildmesh already frees folders held by exited processes or by programs that
        only watch them, so what is listed here is held by something still running. See what
        is holding a folder, release or end it, force the removal, or keep the worktree and
        stop the cleanup.
      </p>

      {loading && entries.length === 0 && (
        <p className="text-micro text-text-muted mb-4">Checking the queue…</p>
      )}

      <div className="max-h-72 overflow-y-auto space-y-3 mb-4">
        {entries.map((entry) => {
          const processes = blockers[entry.worktree_path] ?? [];
          const status = actionStatus[entry.worktree_path];
          return (
            <div
              key={entry.worktree_path}
              className="rounded-md border border-border-subtle bg-bg-card p-3"
              data-testid="blocked-cleanup-entry"
            >
              {/* Issue #2739 — the node name is the thing the user acts on, so
                  it is a functional label, not metadata. */}
              <div className="text-label font-semibold text-text-primary truncate">{entry.node_name}</div>
              <p className="text-micro font-mono text-text-secondary bg-bg-surface border border-border-subtle rounded-md px-2 py-1 mt-1 break-all">
                {entry.worktree_path}
              </p>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-micro text-text-secondary">
                <dt className="text-text-muted">Failed at</dt>
                <dd>{operationLabel(entry.last_operation)}</dd>
                <dt className="text-text-muted">Error</dt>
                <dd className="break-words">{entry.last_error ?? 'none recorded'}</dd>
                <dt className="text-text-muted">Attempts</dt>
                <dd>{entry.attempt_count}</dd>
                <dt className="text-text-muted">Last try</dt>
                <dd>{lastAttemptLabel(entry, nowMs)}</dd>
                <dt className="text-text-muted">Next try</dt>
                <dd>{nextRetryLabel(entry, nowMs)}</dd>
              </dl>

              {processes.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {processes.map((process) => (
                    <li
                      key={process.pid}
                      className="flex flex-wrap items-center gap-2 text-micro text-text-secondary"
                    >
                      <span className="flex-1 min-w-0 break-words" title={process.detail}>
                        {holderSummary(process)}
                      </span>
                      {holderActions(process).map((action) => (
                        <button
                          key={action}
                          type="button"
                          onClick={() => requestAction(entry.worktree_path, process, action)}
                          className={ROW_BUTTON}
                        >
                          {action === 'end-process' ? 'End process' : 'Release handles'}
                        </button>
                      ))}
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex flex-wrap gap-2 mt-3">
                <button
                  type="button"
                  onClick={() => void copy(entry.worktree_path, 'Path')}
                  className="px-2 py-1 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
                >
                  Copy path
                </button>
                <button
                  type="button"
                  onClick={() => void copy(formatCleanupDiagnostics(entry, processes), 'Diagnostics')}
                  className="px-2 py-1 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
                >
                  Copy diagnostics
                </button>
                <button
                  type="button"
                  onClick={() => void diagnose(entry.worktree_path)}
                  className="px-2 py-1 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
                >
                  What is holding it?
                </button>
                <button
                  type="button"
                  onClick={() => void retry(entry.worktree_path)}
                  className="px-3 py-1 text-micro text-on-accent-cyan bg-accent-cyan/80 hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted rounded-md transition-colors"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => void requestForceRemove(entry.worktree_path)}
                  className="px-3 py-1 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
                >
                  Force remove…
                </button>
                <button
                  type="button"
                  onClick={() => void dismiss(entry.worktree_path)}
                  className="px-3 py-1 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
                >
                  Keep worktree
                </button>
              </div>

              {status && <p className="mt-2 text-micro text-text-muted">{status}</p>}
            </div>
          );
        })}
      </div>

      <div className="flex justify-end">
        <button
          type="button"
          onClick={close}
          className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
        >
          Close
        </button>
      </div>
    </Modal>

    {confirmation && (
      <ConfirmDialog
        title={confirmation.title}
        message={confirmation.message}
        confirmLabel={confirmation.confirmLabel}
        onConfirm={() => void confirmAction()}
        onCancel={cancelAction}
      />
    )}
    </>
  );
}

/** The current time in epoch milliseconds, refreshed while `active` is true.
 *
 * Read on open and on a tick: the dialog mounts when the app does, so a value
 * captured once at mount would be hours stale by the time a user looks at "Last
 * try" (issue #2139 review round 1). Ticking only while the dialog is open keeps
 * an idle app from re-rendering every second.
 */
function useNow(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(interval);
  }, [active]);
  return nowMs;
}
