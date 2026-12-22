import { useMemo, useState } from 'react';
import { getStatusConfig } from '../../lib/status';
import { formatElapsed } from '../../lib/time';
import { useRelayStore } from '../../stores/relayStore';
import { StatusGlyphCore } from '../shared/NodeStatusGlyph';
import type { RollupWork } from '../../types/generated/RollupWork';
import { RelaySource } from './RelaySource';
import { latestUpdates } from './relayText';

const OPEN_KEY = 'buildmesh.relay.working-open';

function savedOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) === 'true';
  } catch {
    return false;
  }
}

function WorkRow({ work, text, now }: { work: RollupWork; text: string; now: Date }) {
  const status = getStatusConfig(work.status);
  return <li data-testid={`relay-work-${work.key}`} className="flex min-w-0 items-center gap-2 text-meta">
    <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5 shrink-0"><StatusGlyphCore shape={status.glyph} className={status.color.replace(/\s*animate-\S+/g, '')} /></svg>
    <span className="min-w-0 max-w-[55%] shrink-0"><RelaySource meshId={work.meshId} meshName={work.meshName} nodeId={work.nodeId} runId={work.runId} name={work.name} /></span>
    <span className="min-w-0 flex-1 truncate text-text-secondary" title={text}>{text}</span>
    <span className="shrink-0 text-micro tabular-nums text-text-secondary">for {formatElapsed(Math.max(0, now.getTime() - work.sinceMs))}</span>
  </li>;
}

export function RelayWorking({ now }: { now: Date }) {
  const working = useRelayStore(state => state.rollup?.working);
  const messages = useRelayStore(state => state.messages);
  const [open, setOpen] = useState(savedOpen);
  const updates = useMemo(() => open ? latestUpdates(messages) : new Map<number, string>(), [open, messages]);
  if (!working || working.length === 0) return null;

  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(OPEN_KEY, String(next));
    } catch {
      return;
    }
  };

  return <div data-testid="relay-working" className="px-3 py-1">
    <button type="button" aria-expanded={open} onClick={toggle}
      className="flex min-h-6 items-center gap-1 rounded-md pr-1 text-meta font-medium text-text-primary hover:bg-bg-card-hover">
      <span aria-hidden className="w-3 text-center">{open ? '▾' : '▸'}</span>{working.length} working
    </button>
    {open && <ul aria-label="Working now" className="grid content-start gap-x-6 gap-y-0.5 pb-1 pl-4 @5xl/relay:grid-cols-2">
      {working.map(work => <WorkRow key={work.key} work={work} now={now}
        text={(work.nodeId === undefined ? undefined : updates.get(work.nodeId)) ?? work.text} />)}
    </ul>}
  </div>;
}
