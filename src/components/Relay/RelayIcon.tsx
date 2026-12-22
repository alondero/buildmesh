import type { ReactNode } from 'react';
import { getStatusConfig } from '../../lib/status';
import { StatusGlyphCore } from '../shared/NodeStatusGlyph';

export type RelayIconKind = 'waiting' | 'asked' | 'failed' | 'merged' | 'circuit' | 'update' | 'you' | 'companion' | 'quiet';

const LABEL: Record<RelayIconKind, string> = {
  waiting: 'Needs you',
  asked: 'Answered',
  failed: 'Failed',
  merged: 'Merged',
  circuit: 'Circuit',
  update: 'Update',
  you: 'From you',
  companion: 'Companion',
  quiet: 'Quiet',
};

const COLOR: Record<RelayIconKind, string> = {
  waiting: 'status-waiting',
  asked: 'text-text-muted',
  failed: 'status-error',
  merged: 'text-accent-green',
  circuit: 'text-text-secondary',
  update: 'text-text-muted',
  you: 'text-text-primary',
  companion: 'text-accent-violet-strong',
  quiet: 'text-text-secondary',
};

const DRAWING: Record<RelayIconKind, ReactNode> = {
  waiting: <StatusGlyphCore shape={getStatusConfig('awaiting_input').glyph} className="" />,
  failed: <StatusGlyphCore shape={getStatusConfig('error').glyph} className="" />,
  asked: <path d="m7 12.5 3.5 3.5L17 8.5" />,
  merged: <><circle cx="8" cy="6.5" r="2" /><circle cx="8" cy="17.5" r="2" /><circle cx="16.5" cy="13" r="2" /><path d="M8 8.5v7M8 8.5c0 3 2.5 4.5 6.5 4.5" /></>,
  circuit: <><path d="M17.5 9.5A6 6 0 0 0 7 8.5M6.5 14.5A6 6 0 0 0 17 15.5" /><path d="M7 5.5v3h3M17 18.5v-3h-3" /></>,
  update: <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />,
  you: <path d="M6 12h11M13 8l4 4-4 4" />,
  companion: <path d="M12 5.5 13.6 10.4 18.5 12 13.6 13.6 12 18.5 10.4 13.6 5.5 12 10.4 10.4Z" />,
  quiet: <><circle cx="12" cy="12" r="6" /><path d="M12 8.8V12l2.2 1.6" /></>,
};

export function RelayIcon({ kind }: { kind: RelayIconKind }) {
  return <span title={LABEL[kind]} className="flex shrink-0">
    <svg role="img" aria-label={LABEL[kind]} data-icon={kind} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" className={`h-5 w-5 ${COLOR[kind]}`}>{DRAWING[kind]}</svg>
  </span>;
}
