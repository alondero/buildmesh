import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { getMeshColor } from '../../lib/meshColors';
import { formatRelativeAge } from '../../lib/time';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { companionRunning, useCompanionStore } from '../../stores/companionStore';
import { useMeshStore } from '../../stores/meshStore';
import {
  RELAY_FILTERS, loadRelay, markRelayRead, matchesFilter, setRelayFilter, updateRelayComposer, useRelayStore,
} from '../../stores/relayStore';
import { ChatActionCard, type ActionDecisions } from '../Mesh/chat/ChatActionCard';
import { SafeLink } from '../shared/SafeLink';
import type { RelayCategory } from '../../types/generated/RelayCategory';
import type { RelayMessage } from '../../types/generated/RelayMessage';
import { openChannel, openNode } from './relayActions';
import { escapeDraft } from './relayRouting';

const CompanionResponse = lazy(() => import('../CommandOmnibar/CompanionResponse'));

const quietButton = 'min-h-6 min-w-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent';
const chipBase = 'shrink-0 rounded-md px-1.5 py-px text-micro font-medium ring-1 ring-inset';
const neutralChip = `${chipBase} bg-bg-card-hover text-text-secondary ring-border-default`;
const amberChip = `${chipBase} bg-accent-amber/15 text-status-warning-strong ring-accent-amber/30`;

const SHAPE: Record<RelayCategory, { glyph: string; label: string }> = {
  needs_you: { glyph: '◆', label: 'Needs You' },
  blocked: { glyph: '■', label: 'Blocked' },
  failed: { glyph: '✕', label: 'Failed' },
  pr_merged: { glyph: '✓', label: 'Merged' },
  circuit_outcome: { glyph: '↻', label: 'Circuit Run' },
  check_in: { glyph: '⚑', label: 'Check-in' },
  directive: { glyph: '→', label: 'You' },
  reply: { glyph: '↩', label: 'Reply' },
  companion: { glyph: '✦', label: 'Companion' },
  action: { glyph: '✦', label: 'Action' },
};

function Time({ at, now }: { at: number; now: Date }) {
  const then = new Date(at);
  return <time className="shrink-0 text-micro text-text-secondary" dateTime={then.toISOString()} title={then.toLocaleString()}>
    {formatRelativeAge(then, now)}
  </time>;
}

interface RowProps {
  entry: RelayMessage;
  now: Date;
  decisions: ActionDecisions;
  nodeKnown: (nodeId: number) => boolean;
}

function StreamRow({ entry, now, decisions, nodeKnown }: RowProps) {
  const mesh = useMeshStore(state => entry.meshId === undefined ? undefined : state.meshesById.get(entry.meshId));
  const { message, category } = entry;
  const time = <Time at={message.at} now={now} />;
  if (category === 'action' && message.action) {
    return <li data-testid={`relay-row-${message.id}`} data-category={category}>
      <ChatActionCard message={message} action={message.action} decisions={decisions} nodeKnown={nodeKnown} time={time} />
    </li>;
  }
  const meshName = mesh?.name ?? (entry.meshId === undefined ? undefined : `Mesh ${entry.meshId}`);
  const hex = entry.meshId === undefined ? undefined : getMeshColor(entry.meshId, mesh?.color).hex;
  const shape = SHAPE[category];
  const human = message.kind === 'user';
  const companion = category === 'companion';
  const open = (category === 'needs_you' || category === 'blocked') && entry.resolvedAt === undefined;
  const settled = (category === 'needs_you' || category === 'blocked') && entry.resolvedAt !== undefined;
  const failedReply = companion && message.status === 'error';
  const nodeId = message.nodeId;
  const mention = meshName && nodeId !== undefined ? `@${meshName}/${message.author}` : undefined;
  const who = human
    ? `You → ${message.recipient ? `${meshName ? `${meshName} / ` : ''}${message.recipient}` : meshName ? `Companion in ${meshName}` : 'Companion'}`
    : companion ? (meshName ? `Companion in ${meshName}` : 'Companion')
      : meshName ? `${meshName} / ${message.author}` : message.author;

  return <li data-testid={`relay-row-${message.id}`} data-category={category} data-resolved={settled || undefined}
    className={`rounded-md border px-3 py-2 ${human ? 'ml-8 border-border-default bg-bg-card-hover' : 'border-l-4 border-border-subtle bg-bg-card'} ${open ? 'border-accent-amber/30 bg-accent-amber/10' : ''}`}
    style={human || hex === undefined ? undefined : { borderLeftColor: hex }}>
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span aria-hidden className={companion ? 'text-accent-violet-strong' : open ? 'text-status-warning-strong' : 'text-text-secondary'}>{shape.glyph}</span>
      <span className={`min-w-0 break-words text-label font-semibold ${companion ? 'text-accent-violet-strong' : 'text-text-primary'}`}>{who}</span>
      {!human && !companion && <span className={open ? amberChip : neutralChip}>{settled ? `${shape.label} · resolved` : shape.label}</span>}
      {failedReply && <span className={`${chipBase} bg-status-error/10 text-status-error-strong ring-status-error/30`}>Failed</span>}
      <span className="ml-auto">{time}</span>
    </div>
    {companion && !failedReply
      ? <div className="mt-1 space-y-2 break-words text-label text-text-primary [&_a]:text-accent-violet-strong [&_pre]:whitespace-pre-wrap [&_table]:w-full [&_td]:p-1 [&_th]:text-left">
        <Suspense fallback={<p className="whitespace-pre-wrap">{message.text}</p>}>
          <CompanionResponse response={message.text} meshId={entry.meshId} />
        </Suspense>
      </div>
      : <p role={failedReply ? 'alert' : undefined}
        className={`mt-1 whitespace-pre-wrap break-words text-label ${failedReply ? 'text-status-error-strong' : 'text-text-primary'}`}>{message.text}</p>}
    {message.pr && <p className="mt-1 text-meta">
      <SafeLink url={message.pr.url} external title="Open on GitHub">#{message.pr.number} {message.pr.title}</SafeLink>
    </p>}
    {message.receipt && <p className="mt-1 text-micro text-text-secondary">{message.receipt}</p>}
    {(open || settled || category === 'failed' || category === 'reply' || category === 'check_in') && entry.meshId !== undefined &&
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {(message.choices ?? []).map(choice =>
          <button key={choice} type="button" disabled={settled || !mention} className={quietButton}
            title={settled ? 'This was already answered' : 'Draft this answer in the composer'}
            onClick={() => updateRelayComposer({ draft: `${mention} ${escapeDraft(choice)}`, composerError: '', composerNotice: '' })}>{choice}</button>)}
        {open && mention && (message.choices ?? []).length === 0 &&
          <button type="button" className={quietButton}
            onClick={() => updateRelayComposer({ draft: `${mention} `, composerError: '', composerNotice: '' })}>Draft a reply</button>}
        <button type="button" className={quietButton} aria-label={`Open the Channel for ${meshName}`}
          onClick={() => openChannel(entry.meshId!)}>Channel</button>
        {nodeId !== undefined && nodeKnown(nodeId) &&
          <button type="button" className={quietButton} aria-label={`Open node ${message.author}`}
            onClick={() => { openNode(nodeId); }}>Node</button>}
      </div>}
  </li>;
}

export function RelayStreamPane({ now }: { now: Date }) {
  const messages = useRelayStore(state => state.messages);
  const filter = useRelayStore(state => state.filter);
  const loaded = useRelayStore(state => state.loaded);
  const error = useRelayStore(state => state.streamError);
  const task = useCompanionStore(state => state.task);
  const nodesById = useAgentNodeStore(state => state.nodesById);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);

  const shown = useMemo(() => messages.filter(message => matchesFilter(message, filter)), [messages, filter]);
  const counts = useMemo(() => ({
    needs_you: messages.filter(message => matchesFilter(message, 'needs_you') && message.resolvedAt === undefined).length,
  }), [messages]);

  const activeTaskId = companionRunning(task) ? task?.id ?? null : null;
  const awaitingTaskId = task?.confirmation ? activeTaskId : null;
  const awaitingMessageId = awaitingTaskId === null ? null
    : messages.filter(m => m.message.action?.taskId === awaitingTaskId).slice(-1)[0]?.message.id ?? null;
  const decisions: ActionDecisions = {
    activeTaskId, awaitingTaskId, awaitingMessageId,
    onDecide: approved => void useCompanionStore.getState().respond(approved),
  };
  const nodeKnown = (nodeId: number) => nodesById[nodeId] !== undefined && nodesById[nodeId].status !== 'archived';

  const last = shown[shown.length - 1];
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && atBottom.current) element.scrollTop = element.scrollHeight;
  }, [last?.message.id, last?.seq, filter]);
  const newest = messages[messages.length - 1]?.message.at;
  useEffect(() => {
    if (newest !== undefined && atBottom.current) markRelayRead(Math.max(newest, Date.now()));
  }, [newest]);

  return <section aria-label="Relay stream" data-testid="relay-stream" className="flex min-h-0 flex-1 flex-col">
    <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle px-3 py-2">
      <h2 className="mr-1 text-label font-semibold text-text-primary">Relay</h2>
      <div role="group" aria-label="Filter the Relay stream" className="flex flex-wrap gap-1">
        {RELAY_FILTERS.map(option => {
          const count = option.id === 'needs_you' ? counts.needs_you : 0;
          return <button key={option.id} type="button" aria-pressed={filter === option.id} data-testid={`relay-filter-${option.id}`}
            onClick={() => setRelayFilter(option.id)}
            className={`min-h-6 rounded-md border px-2 text-meta ${filter === option.id
              ? 'border-border-strong bg-bg-card-hover font-semibold text-text-primary'
              : 'border-transparent text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`}>
            {option.label}{count > 0 && <span className="ml-1 text-status-warning-strong">{count}</span>}
          </button>;
        })}
      </div>
    </header>
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-3 py-3"
      onScroll={event => {
        const element = event.currentTarget;
        atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        if (atBottom.current && newest !== undefined) markRelayRead(Math.max(newest, Date.now()));
      }}>
      {error && <p role="alert" data-testid="relay-stream-error" className="mb-2 flex flex-wrap items-center gap-2 text-meta text-status-error-strong">
        <span>Relay could not load new messages: {error}</span>
        <button type="button" className={quietButton} onClick={() => void loadRelay()}>Retry</button>
      </p>}
      {!loaded ? <p role="status" className="text-meta text-text-secondary">Loading Relay…</p>
        : shown.length === 0 ? <div data-testid="relay-stream-empty" className="max-w-prose space-y-1 text-meta text-text-secondary">
          {messages.length === 0 ? <>
            <p className="text-label font-semibold text-text-primary">Nothing has been promoted yet</p>
            <p>Relay shows only what crosses a Mesh boundary: a node that needs you, a failure, a merged pull request, a finished Circuit Run, a check-in, and your own exchanges with Companion and nodes. Routine status stays in each Mesh's Channel.</p>
            <p>Ask Companion something below, or write @mesh/node to message a node directly.</p>
          </> : <p>Nothing matches this filter.</p>}
        </div>
          : <ol role="log" aria-label="Relay messages" aria-live="polite" className="grid gap-2">
            {shown.map(entry => <StreamRow key={entry.message.id} entry={entry} now={now} decisions={decisions} nodeKnown={nodeKnown} />)}
          </ol>}
    </div>
  </section>;
}
