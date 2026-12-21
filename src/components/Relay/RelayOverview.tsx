import { useMemo, useState } from 'react';
import { getStatusConfig } from '../../lib/status';
import { formatElapsed, formatRelativeAge } from '../../lib/time';
import { useMeshStore } from '../../stores/meshStore';
import { useRelayStore } from '../../stores/relayStore';
import { StatusGlyphCore } from '../shared/NodeStatusGlyph';
import { SafeLink } from '../shared/SafeLink';
import type { RelayMessage } from '../../types/generated/RelayMessage';
import type { RollupWork } from '../../types/generated/RollupWork';
import { openMesh, openNode } from './relayActions';

const OPEN_KEY = 'buildmesh.relay.overview-open';
const MERGED_WINDOW_MS = 24 * 60 * 60 * 1000;

const MERGED_GROUPS = [
  { id: 'features', label: 'Features' },
  { id: 'fixes', label: 'Fixes' },
  { id: 'other', label: 'Also' },
] as const;

type MergedGroup = typeof MERGED_GROUPS[number]['id'];

export function mergedGroupOf(title: string): MergedGroup {
  const kind = /^(feat|fix)(\([^)]*\))?!?:/i.exec(title.trim())?.[1].toLowerCase();
  return kind === 'feat' ? 'features' : kind === 'fix' ? 'fixes' : 'other';
}

function savedOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== 'false';
  } catch {
    return true;
  }
}

function WorkRow({ work, now }: { work: RollupWork; now: Date }) {
  const status = getStatusConfig(work.status);
  const label = `${work.meshName} / ${work.name}`;
  const open = () => {
    if (work.nodeId === undefined) openMesh(work.meshId);
    else openNode(work.nodeId);
  };
  return <li data-testid={`relay-work-${work.key}`} className="flex min-w-0 items-center gap-2 text-meta">
    <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5 shrink-0"><StatusGlyphCore shape={status.glyph} className={status.color.replace(/\s*animate-\S+/g, '')} /></svg>
    <button type="button" title={`Open ${label}`} onClick={open}
      className="min-h-6 shrink-0 text-left font-medium text-text-primary hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan">{label}</button>
    <span className="min-w-0 flex-1 truncate text-text-secondary" title={work.text}>{work.text}</span>
    <span className="shrink-0 text-micro tabular-nums text-text-secondary">for {formatElapsed(Math.max(0, now.getTime() - work.sinceMs))}</span>
  </li>;
}

function MergedRow({ entry, now }: { entry: RelayMessage; now: Date }) {
  const meshName = useMeshStore(state => entry.meshId === undefined ? undefined : state.meshesById.get(entry.meshId)?.name);
  const pr = entry.message.pr!;
  return <li className="flex min-w-0 items-baseline gap-2 text-meta">
    {meshName && <span className="shrink-0 font-medium text-text-primary">{meshName}</span>}
    <SafeLink url={pr.url} external title={`Open pull request #${pr.number} on GitHub`}
      className="min-w-0 flex-1 truncate text-text-primary underline decoration-border-strong underline-offset-2 hover:decoration-text-secondary">
      #{pr.number} {pr.title}
    </SafeLink>
    <time className="shrink-0 text-micro text-text-secondary" dateTime={new Date(entry.message.at).toISOString()}>
      {formatRelativeAge(new Date(entry.message.at), now)}
    </time>
  </li>;
}

export function RelayOverview({ now }: { now: Date }) {
  const working = useRelayStore(state => state.rollup?.working);
  const messages = useRelayStore(state => state.messages);
  const [open, setOpen] = useState(savedOpen);
  const since = now.getTime() - MERGED_WINDOW_MS;
  const merged = useMemo(() => messages
    .filter(entry => entry.category === 'pr_merged' && entry.message.pr !== undefined && entry.message.at > since)
    .sort((a, b) => b.message.at - a.message.at), [messages, since]);
  const work = working ?? [];
  if (work.length + merged.length === 0) return null;

  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(OPEN_KEY, String(next));
    } catch {
      return;
    }
  };
  const summary = [work.length > 0 && `${work.length} working`, merged.length > 0 && `${merged.length} merged`].filter(Boolean).join(' · ');

  return <div data-testid="relay-overview" className="grid gap-2 px-3 py-2">
    <div className="flex min-w-0 items-center gap-2 text-meta text-text-secondary">
      <button type="button" aria-expanded={open} onClick={toggle}
        className="flex min-h-6 items-center gap-1 rounded-md pr-1 font-medium text-text-primary hover:bg-bg-card-hover">
        <span aria-hidden className="w-3 text-center">{open ? '▾' : '▸'}</span>Overview
      </button>
      <span data-testid="relay-overview-summary">{summary}</span>
    </div>
    {open && <div className="grid gap-x-6 gap-y-3 pl-4 xl:grid-cols-2">
      {work.length > 0 && <ul aria-label="Working now" className="grid content-start gap-0.5">
        {work.map(item => <WorkRow key={item.key} work={item} now={now} />)}
      </ul>}
      {merged.length > 0 && <div className="grid content-start gap-2">
        {MERGED_GROUPS.map(group => {
          const rows = merged.filter(entry => mergedGroupOf(entry.message.pr!.title) === group.id);
          if (rows.length === 0) return null;
          return <div key={group.id}>
            <p className="text-meta text-text-secondary">{group.label} merged in the last 24 hours</p>
            <ul aria-label={`${group.label} merged in the last 24 hours`} className="grid gap-0.5">
              {rows.map(entry => <MergedRow key={entry.message.id} entry={entry} now={now} />)}
            </ul>
          </div>;
        })}
      </div>}
    </div>}
  </div>;
}
