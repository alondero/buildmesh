import { useMemo, useState } from 'react';
import { getMeshColor } from '../../lib/meshColors';
import { getStatusConfig } from '../../lib/status';
import { formatRelativeAge } from '../../lib/time';
import { useMeshStore } from '../../stores/meshStore';
import { loadDigest, loadRelay, useRelayStore } from '../../stores/relayStore';
import { useUIStore } from '../../stores/uiStore';
import { SafeLink } from '../shared/SafeLink';
import type { RelayDigest } from '../../types/generated/RelayDigest';
import type { RelayDigestLine } from '../../types/generated/RelayDigestLine';
import type { RollupCard } from '../../types/generated/RollupCard';
import type { RollupMesh } from '../../types/generated/RollupMesh';
import { draftAnswer, draftDiagnosis, draftSummary, openChannel, openNode } from './relayActions';

const quietButton = 'min-h-6 min-w-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover';

const SIGNAL_LABEL: Record<RollupCard['signal'], string> = {
  question: 'Question',
  permission: 'Permission',
  input: 'Needs input',
  blocked: 'Blocked',
  quiet: 'Quiet',
  error_loop: 'Error loop',
};

function useMeshHex(meshId: number): string {
  const color = useMeshStore(state => state.meshesById.get(meshId)?.color);
  return getMeshColor(meshId, color).hex;
}

function UrgentCard({ card, tone, now }: { card: RollupCard; tone: 'needs-you' | 'stalled'; now: Date }) {
  const hex = useMeshHex(card.meshId);
  const needsYou = tone === 'needs-you';
  return <li data-testid={`rollup-card-${card.key}`} data-tone={tone}
    className={`rounded-md border border-l-4 px-3 py-2 ${needsYou ? 'border-accent-amber/30 bg-accent-amber/10' : 'border-border-subtle bg-bg-card'}`}
    style={{ borderLeftColor: hex }}>
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span aria-hidden className={needsYou ? 'text-status-warning-strong' : 'text-text-secondary'}>{needsYou ? '◆' : '▲'}</span>
      <span className="min-w-0 break-words text-label font-semibold text-text-primary">{card.meshName} / {card.nodeName}</span>
      <span className={`shrink-0 rounded-md px-1.5 py-px text-micro font-medium ring-1 ring-inset ${needsYou
        ? 'bg-accent-amber/15 text-status-warning-strong ring-accent-amber/30'
        : 'bg-bg-card-hover text-text-secondary ring-border-default'}`}>{SIGNAL_LABEL[card.signal]}</span>
      <time className="ml-auto shrink-0 text-micro text-text-secondary" dateTime={new Date(card.sinceMs).toISOString()}>
        {formatRelativeAge(new Date(card.sinceMs), now)}
      </time>
    </div>
    <p className="mt-1 whitespace-pre-wrap break-words text-meta text-text-primary">{card.text}</p>
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {needsYou && (card.choices ?? []).map(choice =>
        <button key={choice} type="button" title="Draft this answer in the composer" className={quietButton}
          onClick={() => draftAnswer(card, choice)}>{choice}</button>)}
      {needsYou && card.nodeId !== undefined && (card.choices ?? []).length === 0 &&
        <button type="button" className={quietButton} onClick={() => draftAnswer(card, '')}>Draft a reply</button>}
      {!needsYou &&
        <button type="button" className={`${quietButton} text-accent-violet-strong`} onClick={() => draftDiagnosis(card)}>
          <span aria-hidden>✦ </span>Ask Companion to diagnose
        </button>}
      <button type="button" className={quietButton} aria-label={`Open the Channel for ${card.meshName}`}
        onClick={() => openChannel(card.meshId)}>Channel</button>
      {card.nodeId !== undefined &&
        <button type="button" className={quietButton} aria-label={`Open node ${card.nodeName}`}
          onClick={() => { openNode(card.nodeId!); }}>Node</button>}
    </div>
  </li>;
}

function DigestLines({ title, lines }: { title: string; lines: RelayDigestLine[] }) {
  if (lines.length === 0) return null;
  return <div>
    <dt className="text-meta font-medium text-text-secondary">{title} ({lines.length})</dt>
    {lines.map(line => <dd key={`${line.node}-${line.at}`} className="break-words text-meta text-text-primary">
      <span className="font-medium">{line.node}</span>{' '}
      {line.url ? <SafeLink url={line.url} external>{line.text}</SafeLink> : line.text}
    </dd>)}
  </div>;
}

function Digest({ digest }: { digest: RelayDigest }) {
  const circuits = digest.circuitsCompleted + digest.circuitsFailed + digest.circuitsCancelled;
  const nothing = digest.turns === 0 && digest.updates === 0 && circuits === 0 && digest.merged.length + digest.opened.length +
    digest.questions.length + digest.finished.length + digest.failed.length === 0;
  if (nothing) return <p className="text-meta text-text-secondary">Nothing recorded in the last 24 hours.</p>;
  const runs = (count: number, outcome: string) => count > 0 && `${count} Circuit Run${count === 1 ? '' : 's'} ${outcome}`;
  const totals = [
    digest.turns > 0 && `${digest.turns} finished turn${digest.turns === 1 ? '' : 's'}`,
    runs(digest.circuitsCompleted, 'completed'),
    runs(digest.circuitsFailed, 'failed'),
    runs(digest.circuitsCancelled, 'cancelled'),
  ].filter(Boolean);
  return <dl className="grid gap-1.5">
    {totals.length > 0 && <div data-testid="digest-summary" className="text-meta text-text-secondary">Last 24 hours: {totals.join(', ')}</div>}
    <DigestLines title="Merged" lines={digest.merged} />
    <DigestLines title="Open pull requests" lines={digest.opened} />
    <DigestLines title="Asked you" lines={digest.questions} />
    <DigestLines title="Finished" lines={digest.finished} />
    <DigestLines title="Failed" lines={digest.failed} />
    {digest.latest && <DigestLines title="Latest turn" lines={[digest.latest]} />}
  </dl>;
}

function MeshRow({ mesh, urgent }: { mesh: RollupMesh; urgent: Map<number, 'needs-you' | 'stalled'> }) {
  const hex = useMeshHex(mesh.meshId);
  const unread = useRelayStore(state => state.channelUnread[mesh.meshId]?.unread ?? mesh.unread);
  const entry = useRelayStore(state => state.digests[mesh.meshId]);
  const [open, setOpen] = useState(false);
  const toggleDigest = () => {
    if (!open) loadDigest(mesh.meshId);
    setOpen(!open);
  };
  return <li data-testid={`rollup-mesh-${mesh.meshId}`} className="rounded-md border border-l-4 border-border-subtle bg-bg-card px-3 py-2"
    style={{ borderLeftColor: hex }}>
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="min-w-0 break-words text-label font-semibold text-text-primary">{mesh.name}</span>
      {mesh.nodes.length > 0 && <span className="text-micro text-text-secondary">{mesh.nodes.length} node{mesh.nodes.length === 1 ? '' : 's'}</span>}
      {unread > 0 && <span className="rounded-md bg-bg-card-hover px-1.5 py-px text-micro font-medium text-text-primary ring-1 ring-inset ring-border-default">
        {unread > 99 ? '99+' : unread} new</span>}
      <span className="ml-auto flex shrink-0 gap-2">
        <button type="button" aria-expanded={open} className={quietButton} onClick={toggleDigest}>Digest</button>
        <button type="button" className={quietButton} aria-label={`Open the Channel for ${mesh.name}`}
          onClick={() => openChannel(mesh.meshId)}>Channel</button>
      </span>
    </div>
    {mesh.nodes.length > 0 && <ul aria-label={`Nodes in ${mesh.name}`} className="mt-2 flex flex-wrap gap-1.5">
      {mesh.nodes.map(node => {
        const status = getStatusConfig(node.status);
        const flag = urgent.get(node.nodeId);
        return <li key={node.nodeId}>
          <button type="button" title={`${node.name}: ${status.label}`} onClick={() => { openNode(node.nodeId); }}
            className={`flex min-h-6 max-w-[16rem] items-center gap-1.5 rounded-md border px-2 text-meta text-text-primary hover:bg-bg-card-hover ${flag === 'needs-you'
              ? 'border-accent-amber/40 bg-accent-amber/10' : 'border-border-subtle'}`}>
            <span aria-hidden className={status.color}>{status.dot}</span>
            <span className="truncate font-mono">{node.name}</span>
            <span className="sr-only">, {status.label}{flag === 'needs-you' ? ', needs you' : flag === 'stalled' ? ', stalled' : ''}</span>
            {flag === 'stalled' && <span aria-hidden className="text-text-secondary">▲</span>}
          </button>
        </li>;
      })}
    </ul>}
    {open && <div className="mt-2 border-t border-border-subtle pt-2">
      {entry?.error ? <p role="alert" className="text-meta text-status-error-strong">{entry.error}</p>
        : entry?.digest ? <div className="grid gap-2">
          <Digest digest={entry.digest} />
          <button type="button" className={`${quietButton} justify-self-start text-accent-violet-strong`} onClick={() => draftSummary(mesh.name)}>
            <span aria-hidden>✦ </span>Summarize</button>
        </div>
          : <p role="status" className="text-meta text-text-secondary">Reading the Channel record…</p>}
    </div>}
  </li>;
}

export function FleetRollupPane({ now }: { now: Date }) {
  const rollup = useRelayStore(state => state.rollup);
  const error = useRelayStore(state => state.rollupError);
  const [search, setSearch] = useState('');
  const [idleOpen, setIdleOpen] = useState(false);
  const sidebarOpen = useUIStore(state => state.relaySidebarOpen);
  const needle = search.trim().toLowerCase();
  const urgent = useMemo(() => {
    const flags = new Map<number, 'needs-you' | 'stalled'>();
    for (const card of rollup?.stalled ?? []) if (card.nodeId !== undefined) flags.set(card.nodeId, 'stalled');
    for (const card of rollup?.needsYou ?? []) if (card.nodeId !== undefined) flags.set(card.nodeId, 'needs-you');
    return flags;
  }, [rollup]);

  if (!rollup) {
    return <section aria-label="Fleet Rollup" className="flex h-full min-h-0 flex-col bg-bg-surface p-4">
      {error ? <p role="alert" data-testid="rollup-error" className="flex flex-wrap items-center gap-2 text-meta text-status-error-strong">
        <span>Fleet Rollup is unavailable: {error}</span>
        <button type="button" className={quietButton} onClick={() => void loadRelay()}>Retry</button>
      </p>
        : <p role="status" className="text-meta text-text-secondary">Reading the fleet…</p>}
    </section>;
  }

  const matches = (name: string) => needle === '' || name.toLowerCase().includes(needle);
  const needsYou = rollup.needsYou.filter(card => matches(card.meshName) || matches(card.nodeName));
  const stalled = rollup.stalled.filter(card => matches(card.meshName) || matches(card.nodeName));
  const active = rollup.active.filter(mesh => matches(mesh.name) || mesh.nodes.some(node => matches(node.name)));
  const idle = rollup.idle.filter(mesh => matches(mesh.name));
  const meshCount = rollup.active.length + rollup.idle.length;
  const counts = [
    rollup.stalled.length > 0 && `${rollup.stalled.length} stalled`,
    rollup.active.length > 0 && `${rollup.active.length} active`,
    rollup.idle.length > 0 && `${rollup.idle.length} quiet`,
  ].filter(Boolean);
  const showIdle = idleOpen || needle !== '';

  return <section aria-label="Fleet Rollup" data-testid="relay-rollup" className="flex h-full min-h-0 flex-col bg-bg-surface">
    <header className="shrink-0 border-b border-border-subtle px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-text-secondary">
        <h2 className="text-label font-semibold text-text-primary">Fleet Rollup</h2>
        {rollup.needsYou.length > 0 && <span data-testid="rollup-count-needs-you" className="font-semibold text-status-warning-strong">
          {rollup.needsYou.length} need{rollup.needsYou.length === 1 ? 's' : ''} you</span>}
        {counts.length > 0 && <span data-testid="rollup-counts">{counts.join(' · ')}</span>}
        <button type="button" aria-pressed={sidebarOpen} onClick={() => useUIStore.getState().toggleRelaySidebar()}
          className={`${quietButton} ml-auto`}>{sidebarOpen ? 'Hide Mesh list' : 'Show Mesh list'}</button>
      </div>
      {meshCount > 0 && <input type="search" aria-label="Filter Meshes and nodes" placeholder="Filter Meshes and nodes" value={search}
        onChange={event => setSearch(event.target.value)}
        className="mt-2 h-7 w-full rounded-md border border-border-default bg-bg-input px-2 text-meta text-text-primary placeholder:text-text-muted" />}
      {error && <p role="alert" data-testid="rollup-error" className="mt-1 flex flex-wrap items-center gap-2 text-meta text-status-error-strong">
        <span>Showing the last known state: {error}</span>
        <button type="button" className={quietButton} onClick={() => void loadRelay()}>Retry</button>
      </p>}
    </header>

    {meshCount === 0 ? <div className="flex flex-1 flex-col items-start gap-2 p-4" data-testid="rollup-empty">
      <p className="text-label font-semibold text-text-primary">No Meshes yet</p>
      <p className="text-meta text-text-secondary">A Mesh is one repository and the agent nodes working in it. Relay shows every Mesh here once you have one.</p>
      <button type="button" className="min-h-6 rounded-md bg-accent-cyan px-3 text-meta font-semibold text-on-accent-cyan"
        onClick={() => useUIStore.getState().openCreateMesh()}>New Mesh</button>
    </div> : <div className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto py-3">
      {needsYou.length > 0 &&
        <ul aria-label="Needs You" className="grid gap-2 px-3">{needsYou.map(card => <UrgentCard key={card.key} card={card} tone="needs-you" now={now} />)}</ul>}
      {stalled.length > 0 &&
        <ul aria-label="Stalled or at risk" className="grid gap-2 px-3">{stalled.map(card => <UrgentCard key={card.key} card={card} tone="stalled" now={now} />)}</ul>}
      {active.length > 0 &&
        <ul aria-label="Active Meshes" className="grid gap-2 px-3">{active.map(mesh => <MeshRow key={mesh.meshId} mesh={mesh} urgent={urgent} />)}</ul>}
      {needle !== '' && needsYou.length + stalled.length + active.length + idle.length === 0 &&
        <p className="px-3 text-meta text-text-secondary">No Mesh or node matches “{search.trim()}”.</p>}
      {needle === '' && rollup.active.length === 0 &&
        <p data-testid="rollup-all-quiet" className="px-3 text-meta text-text-secondary">
          {`All quiet. ${rollup.idle.length} Mesh${rollup.idle.length === 1 ? ' has' : 'es have'} nothing running.`}</p>}
      {rollup.idle.length > 0 && (needle === '' || idle.length > 0) && <div className="grid gap-1 px-3">
        <button type="button" aria-expanded={showIdle} data-testid="rollup-idle-toggle"
          className="flex min-h-6 items-center gap-1 justify-self-start rounded-md px-1 text-meta text-text-secondary hover:bg-bg-card-hover hover:text-text-primary"
          onClick={() => setIdleOpen(!idleOpen)}>
          <span aria-hidden>{showIdle ? '▾' : '▸'}</span>{rollup.idle.length} quiet Mesh{rollup.idle.length === 1 ? '' : 'es'}
        </button>
        {showIdle && <ul aria-label="Quiet Meshes" className="grid gap-1">{idle.map(mesh => <IdleRow key={mesh.meshId} mesh={mesh} />)}</ul>}
      </div>}
    </div>}
  </section>;
}

function IdleRow({ mesh }: { mesh: RollupMesh }) {
  const hex = useMeshHex(mesh.meshId);
  const unread = useRelayStore(state => state.channelUnread[mesh.meshId]?.unread ?? mesh.unread);
  return <li className="flex min-w-0 items-center gap-2 rounded-md border border-l-4 border-border-subtle px-3 py-1" style={{ borderLeftColor: hex }}>
    <span className="min-w-0 flex-1 truncate text-meta text-text-primary">{mesh.name}</span>
    {unread > 0 && <span className="shrink-0 text-micro text-text-secondary">{unread > 99 ? '99+' : unread} new</span>}
    <button type="button" className={quietButton} aria-label={`Open the Channel for ${mesh.name}`}
      onClick={() => openChannel(mesh.meshId)}>Channel</button>
  </li>;
}
