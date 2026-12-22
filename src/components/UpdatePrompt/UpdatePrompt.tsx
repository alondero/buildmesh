import { Modal } from '../shared/Modal';
import { UpdateAgentWatch } from './UpdateAgentWatch';
import { useUpdateCheck, type UpdatePhase } from '../../hooks/useUpdateCheck';

// Updater prompt (issue #1526).
//
// State lives in `useUpdaterStore` — both this prompt and Settings >
// About subscribe to the same store, so dismissing one surface leaves
// the other with the same view. The ExitConfirmationModal stacks on
// top of the ReadyPrompt via z-50 during the restart flow (round-2
// blocking fix — we don't transition to a separate `restarting`
// phase; "Keep Working" returns the user here with the staged
// binary intact).
//
// aria-live regions name the phase so a screen reader user hears
// progress ("Checking for updates…", "Downloading v0.3.0…", "Restart
// ready"). Inline failures are sanitized (the updater lib strips
// URLs / tokens / paths before they reach this layer) and offer Retry.

const RELEASE_FALLBACK_URL = 'https://github.com/alondero/buildmesh/releases';

interface ProgressVisual {
  label: string;
  pct: number | null; // null = indeterminate
}

function describeProgress(
  state: Extract<UpdatePhase, { kind: 'downloading' }>,
): ProgressVisual {
  const { downloaded, total } = state.progress;
  if (total === null || total === 0) {
    return { label: formatBytes(downloaded), pct: null };
  }
  const ratio = Math.min(1, downloaded / total);
  return { label: `${formatBytes(downloaded)} / ${formatBytes(total)}`, pct: ratio };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function UpdatePrompt() {
  const { state, install, installNow, installWhenIdle, retry, restart, hideInstallProgress, installProgressHidden, dismiss } = useUpdateCheck();

  // Settings > About owns the manual surface; this prompt only appears
  // for the launch-time nag and the install lifecycle.
  if (
    state.kind === 'idle' ||
    state.kind === 'checking' ||
    state.kind === 'current' ||
    state.kind === 'unreachable'
  ) {
    return null;
  }

  if (state.kind === 'waiting_for_agents') {
    return <UpdateAgentWatch />;
  }

  if (state.kind === 'available') {
    return <AvailablePrompt summary={state.summary} onInstall={install} onDismiss={dismiss} />;
  }
  if (state.kind === 'ready_to_install') {
    return (
      <>
        <UpdateAgentWatch />
        <ReadyToInstallPrompt
          phase={state}
          onInstallNow={installNow}
          onInstallWhenIdle={installWhenIdle}
          onDismiss={dismiss}
        />
      </>
    );
  }
  if (installProgressHidden) {
    return null;
  }
  if (state.kind === 'downloading' || state.kind === 'installing') {
    return <ProgressPrompt phase={state} onHide={hideInstallProgress} />;
  }
  if (state.kind === 'ready_to_restart') {
    return <ReadyPrompt summary={state.summary} onRestart={restart} onDismiss={dismiss} />;
  }
  // failed
  return (
    <FailedPrompt
      summary={state.summary}
      failedAt={state.failedAt}
      error={state.error}
      onRetry={retry}
      onDismiss={dismiss}
    />
  );
}

function AvailablePrompt({
  summary,
  onInstall,
  onDismiss,
}: {
  summary: { version: string; notes: string; message: string };
  onInstall: () => Promise<void>;
  onDismiss: () => void;
}) {
  return (
    <Modal onClose={onDismiss} labelledBy="update-prompt-title" maxWidth="max-w-sm">
      <h2 id="update-prompt-title" className="text-meta font-semibold text-text-primary mb-2">
        Update available
      </h2>
      <p className="text-micro text-text-muted mb-3" aria-live="polite">
        {summary.message}
      </p>
      {summary.notes && (
        <pre className="text-micro text-text-secondary bg-bg-base/60 border border-border-subtle rounded-md p-2 mb-5 max-h-40 overflow-auto whitespace-pre-wrap">
          {summary.notes}
        </pre>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onDismiss}
          className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
        >
          Later
        </button>
        <button
          type="button"
          onClick={() => void onInstall()}
          className="px-3 py-1.5 text-micro font-medium rounded-md bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/20 hover:bg-accent-cyan/20 transition-colors"
          data-testid="update-prompt-install"
        >
          Install & Restart
        </button>
      </div>
    </Modal>
  );
}

function ProgressPrompt({
  phase,
  onHide,
}: {
  phase: Extract<UpdatePhase, { kind: 'downloading' | 'installing' }>;
  onHide: () => void;
}) {
  const isDownloading = phase.kind === 'downloading';
  const title = isDownloading ? `Downloading v${phase.summary.version}…` : `Installing v${phase.summary.version}…`;
  const visual = isDownloading ? describeProgress(phase) : null;
  return (
    <Modal
      onClose={onHide}
      labelledBy="update-prompt-title"
      maxWidth="max-w-sm"
      closeOnBackdrop
    >
      <h2 id="update-prompt-title" className="text-meta font-semibold text-text-primary mb-2">
        Update in progress
      </h2>
      <p className="text-micro text-text-muted mb-3" aria-live="polite" data-testid="update-prompt-status">
        {title}
      </p>
      {visual && (
        <div className="mb-5">
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={visual.pct === null ? undefined : Math.round(visual.pct * 100)}
            aria-label={title}
            className="h-1.5 w-full rounded-full bg-bg-base/60 overflow-hidden border border-border-subtle"
          >
            <div
              className="h-full bg-accent-cyan transition-all"
              style={{ width: visual.pct === null ? '40%' : `${visual.pct * 100}%` }}
            />
          </div>
          <p className="mt-1 text-micro text-text-muted">{visual.label}</p>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onHide}
          className="px-3 py-1.5 text-micro text-text-secondary border border-border-subtle rounded-md hover:text-text-primary transition-colors"
          data-testid="update-prompt-hide"
        >
          Hide
        </button>
      </div>
      <p className="mt-3 text-micro text-text-muted">
        Hide keeps the {isDownloading ? 'download' : 'installation'} running; you’ll be prompted when a restart is ready.
      </p>
    </Modal>
  );
}

function ReadyToInstallPrompt({
  phase,
  onInstallNow,
  onInstallWhenIdle,
  onDismiss,
}: {
  phase: Extract<UpdatePhase, { kind: 'ready_to_install' }>;
  onInstallNow: () => Promise<void>;
  onInstallWhenIdle: () => void;
  onDismiss: () => void;
}) {
  const { midTurn, nonResumable, activeCount, summary } = phase;
  return (
    <Modal onClose={onDismiss} labelledBy="update-prompt-title" maxWidth="max-w-md">
      <h2 id="update-prompt-title" className="text-meta font-semibold text-text-primary mb-2">
        Buildmesh {summary.version} is downloaded
      </h2>
      <p className="text-micro text-text-secondary mb-3" aria-live="polite" data-testid="update-prompt-status">
        {midTurn.length > 0
          ? `Installing restarts Buildmesh and interrupts agents that are mid-turn: ${midTurn.join(', ')}.`
          : `Installing restarts Buildmesh. No agent is mid-turn; ${activeCount - nonResumable.length} of ${activeCount} active session(s) will be reopened.`}
      </p>
      {nonResumable.length > 0 && (
        <p role="alert" className="text-micro text-status-warning mb-3">
          Cannot be resumed, even when idle:{' '}
          {nonResumable.map((n) => `${n.name} (${n.providerDisplay})`).join(', ')}.
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onDismiss} className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors" data-testid="update-prompt-later">
          Later
        </button>
        <button
          type="button"
          onClick={() => void onInstallNow()}
          className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
          data-testid="update-prompt-install-now"
        >
          Update now
        </button>
        {midTurn.length > 0 && (
          <button
            type="button"
            onClick={onInstallWhenIdle}
            className="px-3 py-1.5 text-micro font-medium rounded-md bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/20 hover:bg-accent-cyan/20 transition-colors"
            data-testid="update-prompt-install-when-idle"
          >
            Update when agents finish
          </button>
        )}
      </div>
      {midTurn.length > 0 && (
        <p className="mt-3 text-micro text-text-muted">
          Update when agents finish restarts on its own, and asks again only if a new session could not be resumed. You can cancel it in Settings &gt; About.
        </p>
      )}
    </Modal>
  );
}

function ReadyPrompt({
  summary,
  onRestart,
  onDismiss,
}: {
  summary: { version: string; notes: string; message: string };
  onRestart: () => Promise<void>;
  onDismiss: () => void;
}) {
  return (
    <Modal onClose={onDismiss} labelledBy="update-prompt-title" maxWidth="max-w-sm">
      <h2 id="update-prompt-title" className="text-meta font-semibold text-text-primary mb-2">
        Restart ready
      </h2>
      <p className="text-micro text-text-muted mb-5" aria-live="polite" data-testid="update-prompt-status">
        Buildmesh {summary.version} is installed. Restart to apply.
      </p>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onDismiss}
          className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
          data-testid="update-prompt-later"
        >
          Later
        </button>
        <button
          type="button"
          onClick={() => void onRestart()}
          className="px-3 py-1.5 text-micro font-medium rounded-md bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/20 hover:bg-accent-cyan/20 transition-colors"
          data-testid="update-prompt-restart"
        >
          Restart now
        </button>
      </div>
    </Modal>
  );
}

function FailedPrompt({
  summary,
  failedAt,
  error,
  onRetry,
  onDismiss,
}: {
  summary: { version: string; notes: string; message: string } | null;
  failedAt: 'download' | 'install';
  error: string;
  onRetry: () => Promise<void>;
  onDismiss: () => void;
}) {
  // Finding 3 (issue #1654 review): the previous copy labelled every
  // failure "Installing the update failed", including downloads that
  // dropped at 5%. Narrow `failedAt` to the two phases that actually
  // produce `failed` (download + install) and render the matching verb.
  const phaseLabel =
    failedAt === 'download' ? 'Downloading the update' :
    'Installing the update';
  return (
    <Modal onClose={onDismiss} labelledBy="update-prompt-title" maxWidth="max-w-sm">
      <h2 id="update-prompt-title" className="text-meta font-semibold text-text-primary mb-2">
        Update failed
      </h2>
      <p className="text-micro text-text-muted mb-3" aria-live="assertive">
        {phaseLabel} failed: {error}
      </p>
      <p className="text-micro text-text-muted mb-5">
        You can retry, or download the latest release directly from GitHub
        and install it manually.
      </p>
      <div className="flex justify-end gap-2">
        <a
          href={RELEASE_FALLBACK_URL}
          target="_blank"
          rel="noreferrer"
          className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
          data-testid="update-prompt-fallback"
        >
          Open GitHub releases
        </a>
        <button
          type="button"
          onClick={onDismiss}
          className="px-3 py-1.5 text-micro text-text-secondary hover:text-text-primary border border-border-subtle rounded-md transition-colors"
        >
          Dismiss
        </button>
        <button
          type="button"
          onClick={() => void onRetry()}
          className="px-3 py-1.5 text-micro font-medium rounded-md bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/20 hover:bg-accent-cyan/20 transition-colors"
          data-testid="update-prompt-retry"
        >
          Retry
        </button>
      </div>
      {summary && (
        <p className="mt-3 text-micro text-text-muted" data-testid="update-prompt-failed-summary">
          Target version: {summary.version}
        </p>
      )}
    </Modal>
  );
}