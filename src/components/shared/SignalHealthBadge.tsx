import type { SignalHealth } from '../../types/generated/SignalHealth';
import { isSignalHealthProblem, signalHealthNote, type LiveStatusCapabilities } from '../../lib/status';

export function SignalHealthBadge({ compact = false, health, capabilities }: { compact?: boolean; health?: SignalHealth | null; capabilities?: LiveStatusCapabilities | null }) {
  if (!isSignalHealthProblem(health, capabilities)) return null;
  const label = health === 'degraded' ? 'Status unreliable' : 'Status unavailable';
  return (
    <span
      role="img"
      aria-label={label}
      title={`${label}. ${signalHealthNote(health, capabilities)}`}
      className="inline-flex shrink-0 items-center gap-1 text-micro text-status-warning"
    >
      <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8 7v4a4 4 0 0 0 8 0V7" />
        <path d="M6 7h4M14 7h4M4 4l16 16" />
      </svg>
      {!compact && <span>{label}</span>}
    </span>
  );
}
