import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { getMeshColor } from '../../lib/meshColors';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { companionRunning, useCompanionStore } from '../../stores/companionStore';
import { useMeshStore } from '../../stores/meshStore';
import type { RoomMessage } from '../../stores/meshRoomStore';
import {
  RELAY_FILTERS, loadRelay, markRelayRead, matchesFilter, setRelayFilter, setRelayMeshFilter, updateRelayComposer, useRelayStore,
} from '../../stores/relayStore';
import type { ActionDecisions } from '../Mesh/chat/ChatActionCard';
import { ChatRow, Divider, Time, type ChatFeedContext } from '../Mesh/chat/ChatFeed';
import type { AgentNode } from '../../types/generated/AgentNode';
import type { Mesh } from '../../types/generated/Mesh';
import type { RelayMessage } from '../../types/generated/RelayMessage';
import { openChannel } from './relayActions';
import { escapeDraft } from './relayRouting';

const CompanionResponse = lazy(() => import('../CommandOmnibar/CompanionResponse'));

const quietButton = 'min-h-6 min-w-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover';

function draft(text: string): void {
  updateRelayComposer({ draft: text, composerError: '', composerNotice: '' });
}

function streamContext(
  mesh: Mesh | undefined,
  meshId: number | undefined,
  nodeById: Map<number, AgentNode>,
  openQuestions: Set<string>,
  decisions: ActionDecisions,
): ChatFeedContext {
  const meshName = mesh?.name ?? (meshId === undefined ? undefined : `Mesh ${meshId}`);
  const companion = meshName ? `Companion in ${meshName}` : 'Companion';
  const labelled = (name: string) => meshName ? `${meshName} / ${name}` : name;
  const mention = (nodeId: number) => {
    const node = nodeById.get(nodeId);
    return meshName && node ? `@${meshName}/${node.name}` : undefined;
  };
  return {
    meshId: meshId ?? 0,
    meshHex: meshId === undefined ? 'transparent' : getMeshColor(meshId, mesh?.color).hex,
    meshPath: mesh?.path ?? '',
    githubUrl: null,
    nodeById,
    authorName: (message: RoomMessage) => message.kind === 'user' ? 'You' : message.kind === 'assistant' ? companion : labelled(message.author),
    recipientName: (message: RoomMessage) => message.recipientNodeId !== undefined && message.recipient
      ? labelled(message.recipient)
      : message.kind === 'user' ? companion : undefined,
    openQuestions,
    canReply: nodeId => {
      const node = nodeId === undefined ? undefined : nodeById.get(nodeId);
      return node !== undefined && node.status !== 'archived' && node.provider !== 'terminal' && meshName !== undefined;
    },
    onReply: nodeId => {
      const target = mention(nodeId);
      if (target) draft(`${target} `);
    },
    onAnswer: (message, choice) => {
      const target = message.nodeId === undefined ? undefined : mention(message.nodeId);
      if (target) draft(`${target} ${escapeDraft(choice)}`);
    },
    decisions,
    circuitsName: labelled('Circuits'),
  };
}

function CompanionAnswer({ entry, context }: { entry: RelayMessage; context: ChatFeedContext }) {
  const { message } = entry;
  const failed = message.status === 'error';
  return <article className="flex gap-3 pt-2">
    <span aria-hidden className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-accent-violet/15 text-label font-semibold text-accent-violet-strong">✦</span>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <strong className="text-label font-semibold text-accent-violet-strong">{context.authorName(message)}</strong>
        {failed && <span className="shrink-0 rounded-md bg-status-error/10 px-1.5 py-px text-micro font-medium text-status-error-strong ring-1 ring-inset ring-status-error/30">Failed</span>}
        <Time at={message.at} />
      </div>
      {failed
        ? <p role="alert" className="whitespace-pre-wrap break-words text-label text-status-error-strong">{message.text}</p>
        : <div className="space-y-2 break-words text-label text-text-primary [&_a]:text-accent-violet-strong [&_pre]:whitespace-pre-wrap [&_table]:w-full [&_td]:p-1 [&_th]:text-left">
          <Suspense fallback={<p className="whitespace-pre-wrap">{message.text}</p>}>
            <CompanionResponse response={message.text} meshId={entry.meshId} />
          </Suspense>
        </div>}
    </div>
  </article>;
}

function StreamRow({ entry, context, newDay }: { entry: RelayMessage; context: ChatFeedContext; newDay: boolean }) {
  const { message, category } = entry;
  const resolvable = category === 'needs_you' || category === 'blocked';
  const settled = resolvable && entry.resolvedAt !== undefined;
  const blocked = category === 'blocked' && !settled;
  return <li data-testid={`relay-row-${message.id}`} data-category={category} data-resolved={settled || undefined}>
    {newDay && <Divider>{new Date(message.at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</Divider>}
    <div className={blocked ? 'my-1 rounded-md border border-accent-amber/30 bg-accent-amber/10 py-1 pr-2' : undefined}>
      {category === 'companion' && message.kind !== 'user'
        ? <CompanionAnswer entry={entry} context={context} />
        : <ChatRow message={message} context={context} />}
      {blocked && entry.meshId !== undefined && <div className="flex flex-wrap gap-2 pb-1 pl-[38px]">
        <button type="button" className={quietButton} aria-label={`Open the Channel for ${context.circuitsName?.split(' / ')[0]}`}
          onClick={() => openChannel(entry.meshId!)}>Channel</button>
      </div>}
    </div>
  </li>;
}

export function RelayStreamHeader() {
  const messages = useRelayStore(state => state.messages);
  const filter = useRelayStore(state => state.filter);
  const meshFilter = useRelayStore(state => state.meshFilter);
  const meshesById = useMeshStore(state => state.meshesById);
  const waiting = useMemo(
    () => messages.filter(message => matchesFilter(message, 'needs_you') && message.resolvedAt === undefined).length,
    [messages],
  );
  const meshes = useMemo(() => {
    const ids = new Set(messages.flatMap(message => message.meshId === undefined ? [] : [message.meshId]));
    if (meshFilter !== null) ids.add(meshFilter);
    return [...ids].map(id => ({ id, name: meshesById.get(id)?.name ?? `Mesh ${id}` })).sort((a, b) => a.name.localeCompare(b.name));
  }, [messages, meshFilter, meshesById]);

  return <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle px-3 py-2">
    <h2 className="mr-1 text-label font-semibold text-text-primary">Relay</h2>
    <div role="group" aria-label="Filter the Relay stream" className="flex flex-wrap gap-1">
      {RELAY_FILTERS.map(option => {
        const count = option.id === 'needs_you' ? waiting : 0;
        return <button key={option.id} type="button" aria-pressed={filter === option.id} data-testid={`relay-filter-${option.id}`}
          onClick={() => setRelayFilter(option.id)}
          className={`min-h-6 rounded-md border px-2 text-meta ${filter === option.id
            ? 'border-border-strong bg-bg-card-hover font-semibold text-text-primary'
            : 'border-transparent text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`}>
          {option.label}{count > 0 && <span className="ml-1 text-status-warning-strong">{count}</span>}
        </button>;
      })}
    </div>
    {meshes.length > 0 && <select aria-label="Show one Mesh" value={meshFilter ?? ''}
      onChange={event => setRelayMeshFilter(event.target.value === '' ? null : Number(event.target.value))}
      className="ml-auto h-6 max-w-[14rem] rounded-md border border-border-default bg-bg-input px-1 text-meta text-text-primary">
      <option value="">All Meshes</option>
      {meshes.map(mesh => <option key={mesh.id} value={mesh.id}>{mesh.name}</option>)}
    </select>}
  </header>;
}

export function RelayStreamPane() {
  const messages = useRelayStore(state => state.messages);
  const filter = useRelayStore(state => state.filter);
  const meshFilter = useRelayStore(state => state.meshFilter);
  const loaded = useRelayStore(state => state.loaded);
  const error = useRelayStore(state => state.streamError);
  const task = useCompanionStore(state => state.task);
  const nodesById = useAgentNodeStore(state => state.nodesById);
  const meshesById = useMeshStore(state => state.meshesById);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);

  const shown = useMemo(
    () => messages.filter(message => matchesFilter(message, filter) && (meshFilter === null || message.meshId === meshFilter)),
    [messages, filter, meshFilter],
  );
  const nodeById = useMemo(() => new Map(Object.values(nodesById).map(node => [node.id, node])), [nodesById]);
  const openQuestions = useMemo(
    () => new Set(messages.filter(message => message.category === 'needs_you' && message.resolvedAt === undefined).map(message => message.message.id)),
    [messages],
  );

  const activeTaskId = companionRunning(task) ? task?.id ?? null : null;
  const awaitingTaskId = task?.confirmation ? activeTaskId : null;
  const awaitingMessageId = awaitingTaskId === null ? null
    : messages.filter(m => m.message.action?.taskId === awaitingTaskId).slice(-1)[0]?.message.id ?? null;
  const decisions: ActionDecisions = {
    activeTaskId, awaitingTaskId, awaitingMessageId,
    onDecide: approved => void useCompanionStore.getState().respond(approved),
  };
  const contexts = new Map<number | undefined, ChatFeedContext>();
  const contextFor = (meshId: number | undefined) => {
    let context = contexts.get(meshId);
    if (!context) {
      context = streamContext(meshId === undefined ? undefined : meshesById.get(meshId), meshId, nodeById, openQuestions, decisions);
      contexts.set(meshId, context);
    }
    return context;
  };

  const last = shown[shown.length - 1];
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && atBottom.current) element.scrollTop = element.scrollHeight;
  }, [last?.message.id, last?.seq, filter, meshFilter]);
  const newest = messages[messages.length - 1]?.message.at;
  useEffect(() => {
    if (newest !== undefined && atBottom.current) markRelayRead(Math.max(newest, Date.now()));
  }, [newest]);

  return <section aria-label="Relay stream" data-testid="relay-stream" className="flex min-h-0 flex-1 flex-col">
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
          : <ol role="log" aria-label="Relay messages" aria-live="polite">
            {shown.map((entry, index) => <StreamRow key={entry.message.id} entry={entry} context={contextFor(entry.meshId)}
              newDay={index === 0 || new Date(entry.message.at).toDateString() !== new Date(shown[index - 1].message.at).toDateString()} />)}
          </ol>}
    </div>
  </section>;
}
