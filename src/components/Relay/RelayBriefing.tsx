import { useMemo, useState, type ReactNode } from 'react';
import { briefingView, isFailed, isOver, isSeen, type Briefing, type BriefingView } from '../../lib/relayBriefing';
import { formatElapsed } from '../../lib/time';
import { foldBriefing, markNodeSeen, showBriefing, useRelayPresence } from '../../stores/relayPresenceStore';
import { useRelayStore } from '../../stores/relayStore';
import type { RelayMessage } from '../../types/generated/RelayMessage';
import type { RollupFinish } from '../../types/generated/RollupFinish';
import type { RollupWork } from '../../types/generated/RollupWork';
import { draftReply, openNode } from './relayActions';
import { Message } from './RelayRow';
import { RelaySource } from './RelaySource';
import { headlineOf, updatesSince } from './relayText';

const LATEST = 5;
const STOPPED = new Set(['ready', 'completed', 'idle', 'suspended']);
const button = 'min-h-6 min-w-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover';
const quietButton = 'flex min-h-6 items-center gap-1 rounded-md pr-1 text-meta font-medium text-text-secondary hover:bg-bg-card-hover hover:text-text-primary';

export function leftAt(at: number, now: Date): string {
  const then = new Date(at);
  const time = then.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return then.toDateString() === now.toDateString() ? time
    : `${time} on ${then.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}`;
}

interface OpenBriefing {
  briefing: Briefing;
  view: BriefingView;
}

export function useBriefing(now: Date): OpenBriefing | null {
  const briefing = useRelayPresence(state => state.briefing);
  const rollup = useRelayStore(state => state.rollup);
  return useMemo(() => {
    if (!briefing || !rollup || isOver(briefing, now.getTime())) return null;
    const view = briefingView(rollup, briefing, Math.max(now.getTime(), rollup.generatedAt));
    return view.failed.length + view.finished.length + view.going.length === 0 ? null : { briefing, view };
  }, [briefing, rollup, now]);
}

function Row({ source, time, children, actions }: { source: ReactNode; time: string; children: ReactNode; actions: ReactNode }) {
  return <div className="flex flex-wrap items-start gap-x-3 border-t border-border-subtle py-1 @4xl/relay:flex-nowrap">
    <div className="flex min-h-6 min-w-0 flex-1 items-center @4xl/relay:w-72 @4xl/relay:flex-none">{source}</div>
    <div className="order-last min-w-0 basis-full py-[2px] text-label leading-5 @4xl/relay:order-none @4xl/relay:max-w-[110ch] @4xl/relay:flex-1 @4xl/relay:basis-0">{children}</div>
    <div className="flex min-h-6 shrink-0 items-center gap-1.5 @4xl/relay:ml-auto">
      <span className="mr-1 text-micro tabular-nums text-text-secondary">{time}</span>{actions}
    </div>
  </div>;
}

const asMessage = (finish: RollupFinish): RelayMessage => ({
  seq: 0, category: isFailed(finish) ? 'failed' : 'progress', meshId: finish.meshId,
  message: { id: finish.key, at: finish.sinceMs, author: finish.name, nodeId: finish.nodeId, kind: 'node', text: finish.text, event: 'transcript' },
});

function FinishRow({ finish, briefing, now }: { finish: RollupFinish; briefing?: Briefing; now: Date }) {
  const fullMessages = useRelayStore(state => state.fullMessages);
  const seen = briefing !== undefined && isSeen(briefing, finish);
  const { nodeId, meshId, meshName, name, status } = finish;
  const sending = useRelayStore(state => state.sending);
  return <li data-testid={`briefing-${finish.key}`} data-seen={seen || undefined}>
    <Row time={leftAt(finish.sinceMs, now)}
      source={<RelaySource meshId={meshId} meshName={meshName} nodeId={nodeId} name={name} onOpenNode={markNodeSeen} />}
      actions={<>
        {seen && <span className="flex min-h-6 items-center text-meta text-text-secondary">Opened</span>}
        {(status === 'ready' || status === 'completed') && <button type="button" disabled={sending} className={`${button} disabled:text-text-muted`} aria-label={`Reply to ${name}`}
          onClick={() => draftReply(nodeId)}>Reply</button>}
        <button type="button" className={button} aria-label={`Open node ${name}`}
          onClick={() => { if (openNode(nodeId)) markNodeSeen(nodeId); }}>Open</button>
      </>}>
      <Message entry={asMessage(finish)} fullMessages={fullMessages} label={isFailed(finish) ? 'Stopped:' : undefined} />
    </Row>
  </li>;
}

function GoingRow({ work, updates, now }: { work: RollupWork; updates: RelayMessage[]; now: Date }) {
  const [open, setOpen] = useState(false);
  const latest = updates[updates.length - 1];
  const text = latest ? headlineOf(latest.message.text) : headlineOf(work.text);
  return <li data-testid={`briefing-${work.key}`}>
    <Row time={work.kind === 'node' && STOPPED.has(work.status) ? 'just stopped' : `for ${formatElapsed(Math.max(0, now.getTime() - work.sinceMs))}`}
      source={<RelaySource meshId={work.meshId} meshName={work.meshName} nodeId={work.nodeId} runId={work.runId} name={work.name} />}
      actions={updates.length > 0 && <button type="button" aria-expanded={open} className={button} aria-label={`${updates.length} ${updates.length === 1 ? 'update' : 'updates'} from ${work.name}`}
        onClick={() => setOpen(!open)}>{updates.length} {updates.length === 1 ? 'update' : 'updates'}</button>}>
      {text === '' ? <p className="text-text-secondary">Nothing new since you left</p> : <p className="line-clamp-3 break-words text-text-primary">{text}</p>}
      {open && <ol aria-label={`Latest updates from ${work.name}`} className="mt-1 grid gap-1 border-l border-border-strong pl-3 text-text-secondary">
        {updates.slice(-LATEST).reverse().map(({ message }) => <li key={message.id} className="flex gap-2">
          <time className="shrink-0 tabular-nums" dateTime={new Date(message.at).toISOString()}>{leftAt(message.at, now)}</time>
          <span className="line-clamp-2 min-w-0 break-words">{headlineOf(message.text)}</span>
        </li>)}
        {updates.length > LATEST && <li>{updates.length - LATEST} more in the timeline below</li>}
      </ol>}
    </Row>
  </li>;
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return <section aria-label={title}>
    <h3 className="pb-1 pt-2 text-meta font-semibold text-text-secondary">{title}</h3>
    <ul>{children}</ul>
  </section>;
}

export function RelayBriefing({ briefing, view, now }: OpenBriefing & { now: Date }) {
  const messages = useRelayStore(state => state.messages);
  const [showOlder, setShowOlder] = useState(false);
  const updates = useMemo(() => updatesSince(messages, briefing.from), [messages, briefing.from]);
  const away = `${leftAt(briefing.from, now)} to ${leftAt(briefing.backAt, now)}`;
  if (!briefing.open) {
    return <div data-testid="relay-briefing" className="flex flex-wrap items-center gap-x-2 px-3 py-1 text-meta text-text-secondary">
      <span>Caught up. You were away {away}</span>
      <button type="button" className={`${button} ml-auto`} onClick={showBriefing}>Show briefing</button>
    </div>;
  }
  const { failed, finished, going, older } = view;
  return <section aria-label="While you were away" data-testid="relay-briefing" className="bg-bg-surface px-3 py-2">
    <header className="flex flex-wrap items-center gap-x-2">
      <h2 className="text-label font-semibold text-text-primary">While you were away</h2>
      <span className="text-meta text-text-secondary">{away}</span>
      <button type="button" className={`${button} ml-auto`} onClick={foldBriefing}>Fold</button>
    </header>
    {failed.length > 0 && <Group title={`${failed.length} stopped with an error`}>
      {failed.map(finish => <FinishRow key={finish.key} finish={finish} briefing={briefing} now={now} />)}</Group>}
    {finished.length > 0 && <Group title={`${finished.length} finished`}>
      {finished.map(finish => <FinishRow key={finish.key} finish={finish} briefing={briefing} now={now} />)}</Group>}
    {going.length > 0 && <Group title={`${going.length} still going`}>
      {going.map(work => <GoingRow key={work.key} work={work} now={now} updates={work.nodeId === undefined ? [] : updates.get(work.nodeId) ?? []} />)}</Group>}
    {older.length > 0 && <>
      <button type="button" aria-expanded={showOlder} className={`${quietButton} mt-1`} onClick={() => setShowOlder(!showOlder)}>
        <span aria-hidden className="w-3 text-center">{showOlder ? '▾' : '▸'}</span>{older.length} older {older.length === 1 ? 'node' : 'nodes'}, nothing new
      </button>
      {showOlder && <ul aria-label="Older nodes">{older.map(finish => <FinishRow key={finish.key} finish={finish} now={now} />)}</ul>}
    </>}
  </section>;
}
