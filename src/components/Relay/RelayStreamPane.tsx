import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { companionRunning, useCompanionStore } from '../../stores/companionStore';
import { useMeshStore } from '../../stores/meshStore';
import {
  RELAY_KINDS, loadRelay, markRelayRead, matchesKinds, setRelayFullMessages, setRelayMeshFilter, showAllRelayKinds, toggleRelayKind, useRelayStore,
} from '../../stores/relayStore';
import type { ActionDecisions } from '../Mesh/chat/ChatActionCard';
import { Divider } from '../Mesh/chat/ChatFeed';
import { isFailed, isOver, isSettled } from '../../lib/relayBriefing';
import { useRelayPresence } from '../../stores/relayPresenceStore';
import { leftAt } from './RelayBriefing';
import { RelayRow } from './RelayRow';
import { rowSources } from './relayText';

const PAGE = 200;
const LEAD_IN = 5;
const MOST_AT_ONCE = 1000;
const quietButton = 'min-h-6 min-w-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover';

const toggleClass = (on: boolean) => `min-h-6 rounded-md border px-2 text-meta ${on
  ? 'border-border-strong bg-bg-card-hover font-semibold text-text-primary'
  : 'border-transparent text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`;

function useMeshFilter(): number | null {
  const meshFilter = useRelayStore(state => state.meshFilter);
  const gone = useMeshStore(state => meshFilter !== null && state.meshes.length > 0 && !state.meshesById.has(meshFilter));
  return gone ? null : meshFilter;
}

export function RelayStreamHeader() {
  const messages = useRelayStore(state => state.messages);
  const kinds = useRelayStore(state => state.kinds);
  const fullMessages = useRelayStore(state => state.fullMessages);
  const meshFilter = useMeshFilter();
  const meshesById = useMeshStore(state => state.meshesById);
  const meshes = useMemo(() => {
    const ids = new Set(messages.flatMap(message => message.meshId === undefined ? [] : [message.meshId]));
    if (meshFilter !== null) ids.add(meshFilter);
    return [...ids].map(id => ({ id, name: meshesById.get(id)?.name ?? `Mesh ${id}` })).sort((a, b) => a.name.localeCompare(b.name));
  }, [messages, meshFilter, meshesById]);

  return <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle px-3 py-2">
    <h2 className="mr-1 text-label font-semibold text-text-primary">Relay</h2>
    <div role="group" aria-label="Show in the timeline" className="flex flex-wrap gap-1">
      <button type="button" aria-pressed={kinds.length === 0} data-testid="relay-kind-all" onClick={showAllRelayKinds} className={toggleClass(kinds.length === 0)}>All</button>
      {RELAY_KINDS.map(option => <button key={option.id} type="button" aria-pressed={kinds.includes(option.id)} data-testid={`relay-kind-${option.id}`}
        onClick={() => toggleRelayKind(option.id)} className={toggleClass(kinds.includes(option.id))}>
        {option.label}
      </button>)}
    </div>
    <div className="ml-auto flex flex-wrap items-center gap-2">
      <button type="button" aria-pressed={fullMessages} title="Show every message in full instead of its first lines"
        onClick={() => setRelayFullMessages(!fullMessages)} className={toggleClass(fullMessages)}>Full messages</button>
      {meshes.length > 0 && <select aria-label="Show one Mesh" value={meshFilter ?? ''}
        onChange={event => setRelayMeshFilter(event.target.value === '' ? null : Number(event.target.value))}
        className="h-6 max-w-[14rem] rounded-md border border-border-default bg-bg-input px-1 text-meta text-text-primary">
        <option value="">All Meshes</option>
        {meshes.map(mesh => <option key={mesh.id} value={mesh.id}>{mesh.name}</option>)}
      </select>}
    </div>
  </header>;
}

export function RelayStreamPane({ now }: { now: Date }) {
  const messages = useRelayStore(state => state.messages);
  const kinds = useRelayStore(state => state.kinds);
  const fullMessages = useRelayStore(state => state.fullMessages);
  const meshFilter = useMeshFilter();
  const loaded = useRelayStore(state => state.loaded);
  const error = useRelayStore(state => state.streamError);
  const task = useCompanionStore(state => state.task);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const heightBeforeOlder = useRef<number | null>(null);
  const [away, setAway] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const from = useRelayPresence(state => state.briefing && !isOver(state.briefing, now.getTime()) ? state.briefing.from : undefined);
  const backAt = useRelayPresence(state => state.briefing?.open ? state.briefing.backAt : undefined);
  const left = useRef<HTMLDivElement>(null);
  const openedAt = useRef<number | undefined>(undefined);
  const finishes = useRelayStore(state => state.rollup?.finished);
  const finished = useMemo(() => new Set((finishes ?? [])
    .filter(finish => !isFailed(finish) && isSettled(finish, now.getTime())).map(finish => finish.messageId)), [finishes, now]);

  const matching = useMemo(
    () => messages.filter(message => matchesKinds(message, kinds) && (meshFilter === null || message.meshId === meshFilter)),
    [messages, kinds, meshFilter],
  );
  const firstSince = from === undefined ? -1 : matching.findIndex(entry => entry.message.at > from);
  const since = firstSince < 1 ? 0 : matching.length - firstSince;
  const shown = matching.slice(-Math.max(limit, since === 0 ? 0 : Math.min(since + LEAD_IN, MOST_AT_ONCE)));
  const leftBefore = since === 0 ? undefined : matching[firstSince].message.id;
  const sources = rowSources(shown);

  const activeTaskId = companionRunning(task) ? task?.id ?? null : null;
  const awaitingTaskId = task?.confirmation ? activeTaskId : null;
  const awaitingMessageId = awaitingTaskId === null ? null
    : messages.filter(m => m.message.action?.taskId === awaitingTaskId).slice(-1)[0]?.message.id ?? null;
  const decisions = useMemo<ActionDecisions>(() => ({
    activeTaskId, awaitingTaskId, awaitingMessageId,
    onDecide: approved => void useCompanionStore.getState().respond(approved),
  }), [activeTaskId, awaitingTaskId, awaitingMessageId]);

  const last = shown[shown.length - 1];
  useLayoutEffect(() => {
    if (!loaded || backAt === undefined || openedAt.current === backAt) return;
    openedAt.current = backAt;
    const element = scroller.current;
    if (!element || !left.current) return;
    atBottom.current = false;
    element.scrollTop += left.current.getBoundingClientRect().top - element.getBoundingClientRect().top;
    setAway(element.scrollHeight - element.scrollTop - element.clientHeight >= 48);
  }, [loaded, backAt]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && atBottom.current) element.scrollTop = element.scrollHeight;
  }, [last?.message.id, last?.seq, kinds, meshFilter, fullMessages]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && heightBeforeOlder.current !== null) element.scrollTop += element.scrollHeight - heightBeforeOlder.current;
    heightBeforeOlder.current = null;
  }, [limit]);
  const newest = messages[messages.length - 1]?.message.at;
  useEffect(() => {
    if (newest !== undefined && atBottom.current) markRelayRead(Math.max(newest, Date.now()));
  }, [newest]);

  return <section aria-label="Relay stream" data-testid="relay-stream" className="relative flex min-h-0 flex-1 flex-col">
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
      onScroll={event => {
        const element = event.currentTarget;
        atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        setAway(!atBottom.current);
        if (atBottom.current && newest !== undefined) markRelayRead(Math.max(newest, Date.now()));
      }}>
      {error && <p role="alert" data-testid="relay-stream-error" className="mb-2 flex flex-wrap items-center gap-2 text-meta text-status-error-strong">
        <span>Relay could not load new messages: {error}</span>
        <button type="button" className={quietButton} onClick={() => void loadRelay()}>Retry</button>
      </p>}
      {!loaded ? <p role="status" className="text-meta text-text-secondary">Loading Relay…</p>
        : shown.length === 0 ? <div data-testid="relay-stream-empty" className="max-w-prose space-y-1 px-1 text-meta text-text-secondary">
          {messages.length === 0 ? <>
            <p className="text-label font-semibold text-text-primary">Nothing has happened yet</p>
            <p>As agents work, this timeline shows what they report, the pull requests they merge, finished Circuit Runs, failures, and anything that needs you.</p>
            <p>Ask Companion something below, or write @mesh/node to message a node directly.</p>
          </> : <>
            <p>Nothing matches these filters.</p>
            <button type="button" className={quietButton} onClick={() => { showAllRelayKinds(); setRelayMeshFilter(null); }}>Show everything</button>
          </>}
        </div>
          : <>
            {matching.length > shown.length && <button type="button" className={`${quietButton} mb-1`} onClick={() => {
              heightBeforeOlder.current = scroller.current?.scrollHeight ?? null;
              setLimit(limit + PAGE);
            }}>Show earlier</button>}
            <ol role="log" aria-label="Relay messages" aria-live="polite">
              {shown.map((entry, index) => {
                const { message } = entry;
                const newDay = index === 0 || new Date(message.at).toDateString() !== new Date(shown[index - 1].message.at).toDateString();
                return <li key={message.id}>
                  {newDay && <Divider>{new Date(message.at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</Divider>}
                  {message.id === leftBefore && <div ref={left} data-testid="relay-left"><Divider>You left at {leftAt(from!, now)}</Divider></div>}
                  <RelayRow entry={entry} finished={finished.has(message.id)} named={sources.get(message.id)!.named} startsRun={sources.get(message.id)!.startsRun} decisions={decisions} fullMessages={fullMessages} />
                </li>;
              })}
            </ol>
          </>}
    </div>
    {away && <button type="button" className={`${quietButton} absolute bottom-2 right-4 bg-bg-card`} onClick={() => {
      const element = scroller.current;
      if (element) element.scrollTop = element.scrollHeight;
    }}>Jump to latest</button>}
  </section>;
}
