import { getMeshColor } from '../../lib/meshColors';
import { formatRelativeAge } from '../../lib/time';
import { useMeshStore } from '../../stores/meshStore';
import { loadRelay, useRelayStore } from '../../stores/relayStore';
import type { RollupCard } from '../../types/generated/RollupCard';
import { draftAnswer, draftDiagnosis, draftReply, openNode, openRun } from './relayActions';
import { RelayIcon } from './RelayIcon';
import { RelaySource } from './RelaySource';

const quietButton = 'min-h-6 min-w-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover';

const SIGNAL_LABEL: Record<RollupCard['signal'], string> = {
  question: 'Question',
  permission: 'Permission',
  input: 'Needs input',
  blocked: 'Blocked',
  quiet: 'Quiet',
  error_loop: 'Error loop',
};

function UrgentCard({ card, tone, now }: { card: RollupCard; tone: 'needs-you' | 'stalled'; now: Date }) {
  const color = useMeshStore(state => state.meshesById.get(card.meshId)?.color);
  const hex = getMeshColor(card.meshId, color).hex;
  const sending = useRelayStore(state => state.sending);
  const needsYou = tone === 'needs-you';
  return <li data-testid={`rollup-card-${card.key}`} data-tone={tone}
    className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-l-4 px-2 py-1 ${needsYou ? 'border-accent-amber/30 bg-accent-amber/10' : 'border-border-subtle bg-bg-card'}`}
    style={{ borderLeftColor: hex }}>
    <RelayIcon kind={needsYou ? 'waiting' : 'quiet'} />
    <span className="min-w-0 max-w-full"><RelaySource meshId={card.meshId} meshName={card.meshName} nodeId={card.nodeId} runId={card.runId} name={card.nodeName} /></span>
    <span className={`shrink-0 rounded-md px-1.5 py-px text-micro font-medium ring-1 ring-inset ${needsYou
      ? 'bg-accent-amber/15 text-status-warning-strong ring-accent-amber/30'
      : 'bg-bg-card-hover text-text-secondary ring-border-default'}`}>{SIGNAL_LABEL[card.signal]}</span>
    <p className="min-w-[12rem] flex-1 truncate text-meta text-text-primary" title={card.text}>{card.text}</p>
    <div className="flex flex-wrap items-center gap-1.5">
      {needsYou && (card.choices ?? []).map(choice =>
        <button key={choice} type="button" title="Draft this answer in the composer" className={quietButton}
          onClick={() => draftAnswer(card, choice)}>{choice}</button>)}
      {needsYou && card.nodeId !== undefined && (card.choices ?? []).length === 0 &&
        <button type="button" disabled={sending} className={`${quietButton} disabled:text-text-muted`} onClick={() => draftReply(card.nodeId!)}>Draft a reply</button>}
      {!needsYou &&
        <button type="button" className={`${quietButton} text-accent-violet-strong`} onClick={() => draftDiagnosis(card)}>
          <span aria-hidden>✦ </span>Ask Companion to diagnose
        </button>}
      {card.nodeId !== undefined &&
        <button type="button" className={quietButton} aria-label={`Open node ${card.nodeName}`}
          onClick={() => { openNode(card.nodeId!); }}>Open node</button>}
      {card.runId !== undefined &&
        <button type="button" className={quietButton} onClick={() => openRun(card.meshId, card.runId!)}>Open run</button>}
    </div>
    <time className="shrink-0 text-micro text-text-secondary" dateTime={new Date(card.sinceMs).toISOString()}>
      {formatRelativeAge(new Date(card.sinceMs), now)}
    </time>
  </li>;
}

export function RelayAttention({ now }: { now: Date }) {
  const rollup = useRelayStore(state => state.rollup);
  const error = useRelayStore(state => state.rollupError);
  const needsYou = rollup?.needsYou ?? [];
  const stalled = rollup?.stalled ?? [];
  if (!error && needsYou.length + stalled.length === 0) return null;
  return <div data-testid="relay-attention" className="grid gap-1.5 px-3 py-2">
    {error && <p role="alert" data-testid="rollup-error" className="flex flex-wrap items-center gap-2 text-meta text-status-error-strong">
      <span>{rollup ? 'Showing the last known state: ' : 'Live fleet state is unavailable: '}{error}</span>
      <button type="button" className={quietButton} onClick={() => void loadRelay()}>Retry</button>
    </p>}
    {needsYou.length > 0 &&
      <ul aria-label="Needs You" className="grid gap-1.5">{needsYou.map(card => <UrgentCard key={card.key} card={card} tone="needs-you" now={now} />)}</ul>}
    {stalled.length > 0 &&
      <ul aria-label="Stalled or at risk" className="grid gap-1.5">{stalled.map(card => <UrgentCard key={card.key} card={card} tone="stalled" now={now} />)}</ul>}
  </div>;
}
