import { needsYouCount, useRelayStore } from '../../stores/relayStore';
import { useUIStore } from '../../stores/uiStore';

export type ShellModeSwitchSize = 'toggle' | 'icon';

const RELAY_TITLE = 'Relay: every Mesh at a glance (Ctrl+Alt+R)';

const segment = (active: boolean) => `flex min-h-6 min-w-6 items-center justify-center gap-1.5 rounded-sm px-2 text-label ${active
  ? 'bg-bg-card-hover font-semibold text-text-primary'
  : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`;

function relayName(waiting: number): string {
  return waiting > 0 ? `Relay, ${waiting} node${waiting === 1 ? '' : 's'} need${waiting === 1 ? 's' : ''} you` : 'Relay';
}

function NeedsYouCount({ waiting }: { waiting: number }) {
  if (waiting === 0) return null;
  return <span aria-hidden data-testid="shell-mode-needs-you"
    className="rounded-md bg-accent-amber/15 px-1.5 text-micro font-semibold text-status-warning-strong ring-1 ring-inset ring-accent-amber/30">
    {waiting > 99 ? '99+' : waiting}
  </span>;
}

function RelayIcon() {
  return <svg aria-hidden width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <circle cx="8" cy="8" r="1.75" />
    <path d="M4.5 4.5a5 5 0 0 0 0 7M11.5 4.5a5 5 0 0 1 0 7M2.25 2.5a8 8 0 0 0 0 11M13.75 2.5a8 8 0 0 1 0 11" />
  </svg>;
}

export function ShellModeSwitch({ size = 'toggle' }: { size?: ShellModeSwitchSize }) {
  const shellMode = useUIStore(state => state.shellMode);
  const cameFromRelay = useUIStore(state => state.cameFromRelay);
  const waiting = useRelayStore(state => needsYouCount(state.rollup));
  const inRelay = shellMode === 'relay';
  return <div className="mr-2 flex shrink-0 items-center gap-2" data-testid="shell-mode-switch" data-size={size}>
    <button type="button" aria-pressed={inRelay} aria-label={relayName(waiting)} data-testid="shell-mode-toggle"
      title={inRelay ? 'Back to Workspace (Ctrl+Alt+R)' : RELAY_TITLE}
      onClick={() => useUIStore.getState().setShellMode(inRelay ? 'workspace' : 'relay')}
      className={`${segment(inRelay)} border border-border-subtle`}>
      {size === 'icon' ? <RelayIcon /> : <span>Relay</span>}
      <NeedsYouCount waiting={waiting} />
    </button>
    {!inRelay && cameFromRelay &&
      <button type="button" data-testid="back-to-relay" title="Back to Relay (Ctrl+Alt+R)" aria-label="Back to Relay"
        onClick={() => useUIStore.getState().setShellMode('relay')}
        className="flex min-h-6 min-w-6 items-center justify-center gap-1 rounded-md border border-border-default px-2 text-label text-text-primary hover:bg-bg-card-hover">
        <span aria-hidden>←</span>{size !== 'icon' && <span>Back to Relay</span>}
      </button>}
  </div>;
}
