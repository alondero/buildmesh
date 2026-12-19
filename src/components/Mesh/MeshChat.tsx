import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { getGitHubUrlForMesh } from '../../lib/tauri/github';
import { formatError } from '../../lib/errorUtils';
import { sendRoomMessage } from '../../lib/tauri/meshRoom';
import { getNodeStatusConfig, nodeInputRequest } from '../../lib/status';
import { getMeshColor } from '../../lib/meshColors';
import { buildDigest, startOfDay } from '../../lib/meshChatDigest';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useAllAgentNodes } from '../../stores/agentNodeStore';
import { useMeshStore } from '../../stores/meshStore';
import { companionRunning, initializeCompanion, useCompanionStore } from '../../stores/companionStore';
import {
  COMPANION_MEMBER_KEY, loadRoom, markMemberRead, markMembersRead, markRoomRead, memberReadKey, messageEvent, openPullRequests,
  readComposer, seedMemberReads, updateComposer, useComposer, useMeshRooms, useRoom, type RoomMessage,
} from '../../stores/meshRoomStore';
import { isDocumentHidden, onDocumentVisible } from '../../lib/documentVisibility';
import { useUIStore } from '../../stores/uiStore';
import {
  COMPANION_MENTION_TARGET, buildMentionTargets, escapeLiteralMentions, filterMentionTargets, findMentionTrigger,
  insertMention, prependMention, resolveMessageTargets, type MentionTarget,
} from './meshChatMentions';
import type { Mesh } from '../../types/generated/Mesh';
import type { RoomRecipient } from '../../types/generated/RoomRecipient';
import { ChatDigest, type DigestRange } from './chat/ChatDigest';
import { ChatFeed, type ChatFeedContext } from './chat/ChatFeed';
import { ChatRoster, type ChatView } from './chat/ChatRoster';

const DIGEST_AWAY_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;

const QUICK_ASKS = [
  { label: 'Catch me up', prompt: 'Catch me up: what has this mesh done since I last checked, and what needs my decision?' },
  { label: 'Who needs me?', prompt: 'Which nodes are waiting on me, and what is each one asking?' },
  { label: 'What merged today?', prompt: 'Which pull requests merged today? List each with its link and the node that raised it.' },
  { label: 'Status of every node', prompt: 'Give me a one-line status for every node in this mesh, flagging anything stuck or failing.' },
];

function recipientOf(target: MentionTarget): RoomRecipient {
  return target.kind === 'assistant' ? { kind: 'assistant' } : { kind: 'node', nodeId: target.nodeId };
}

function viewMatches(view: ChatView, message: RoomMessage): boolean {
  switch (view.kind) {
    case 'all': return true;
    case 'attention': return false;
    case 'prs': return messageEvent(message) === 'pr';
    case 'companion': return message.kind === 'assistant' || (message.kind === 'user' && message.recipient === 'Companion');
    case 'node': return message.nodeId === view.nodeId || message.recipientNodeId === view.nodeId;
  }
}

function viewForRecipients(recipients: MentionTarget[]): ChatView {
  if (recipients.length !== 1) return { kind: 'all' };
  const only = recipients[0];
  return only.kind === 'assistant' ? { kind: 'companion' } : { kind: 'node', nodeId: only.nodeId };
}

function viewShowsRecipients(view: ChatView, recipients: MentionTarget[]): boolean {
  if (view.kind === 'all') return true;
  if (recipients.length !== 1) return false;
  const only = recipients[0];
  if (view.kind === 'companion') return only.kind === 'assistant';
  if (view.kind === 'node') return only.kind === 'node' && only.nodeId === view.nodeId;
  return false;
}

function Conversation({ mesh }: { mesh: Mesh }) {
  const nodes = useAllAgentNodes();
  const members = useMemo(() => nodes.filter(n => n.mesh_id === mesh.id && n.status !== 'archived'), [mesh.id, nodes]);
  const nodeById = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);
  const displayAuthor = useCallback((m: RoomMessage): string => {
    if (m.nodeId === undefined) return m.author;
    return nodeById.get(m.nodeId)?.name ?? m.author;
  }, [nodeById]);
  const displayRecipient = useCallback((m: RoomMessage): string | undefined => {
    if (m.recipient === undefined) return undefined;
    if (m.recipientNodeId === undefined) return m.recipient;
    return nodeById.get(m.recipientNodeId)?.name ?? m.recipient;
  }, [nodeById]);
  const mentionTargets = useMemo(() => buildMentionTargets(members), [members]);
  const room = useRoom(mesh.id);
  const openPrs = useMemo(() => openPullRequests(room.messages), [room.messages]);
  const task = useCompanionStore(s => s.task);
  const taskError = useCompanionStore(s => s.error);
  const starting = useCompanionStore(s => s.starting);
  const ownTask = task?.mesh_id === mesh.id ? task : null;
  const composer = useComposer(mesh.id);
  const { sending, error } = composer;
  const [draft, setDraftState] = useState(composer.draft);
  const draftRef = useRef(composer.draft);
  const update = (patch: Parameters<typeof updateComposer>[1]) => updateComposer(mesh.id, patch);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const wasSending = useRef(composer.sending);
  useEffect(() => {
    const completed = wasSending.current && !sending;
    wasSending.current = sending;
    if (!completed) return;
    const currentDraft = readComposer(mesh.id).draft;
    if (currentDraft === draftRef.current) return;
    draftRef.current = currentDraft;
    setDraftState(currentDraft);
    if (input.current) input.current.value = currentDraft;
  }, [sending, mesh.id]);
  const atBottom = useRef(true);
  const busy = starting || companionRunning(task);
  useEffect(() => { void initializeCompanion().catch(() => undefined); }, []);
  const activeTaskId = companionRunning(ownTask) ? ownTask?.id ?? null : null;
  const awaitingTaskId = ownTask?.confirmation ? activeTaskId : null;
  const awaitingMessageId = awaitingTaskId === null ? null
    : room.messages.filter(m => m.action?.taskId === awaitingTaskId).slice(-1)[0]?.id ?? null;
  const confirmationOnCard = room.messages.some(m => m.id === awaitingMessageId && m.action?.state === 'proposed');

  const [view, setView] = useState<ChatView>({ kind: 'all' });
  const viewNode = view.kind === 'node' ? nodeById.get(view.nodeId) : undefined;
  const memberReadAt = useMeshRooms(s => s.memberReadAt[mesh.id]);
  const meshReadAt = useMeshRooms(s => s.readAt[mesh.id]);
  useEffect(() => {
    if (view.kind === 'node' && (!viewNode || viewNode.mesh_id !== mesh.id || viewNode.status === 'archived' || viewNode.provider === 'terminal')) {
      setView({ kind: 'all' });
    }
  }, [view, viewNode, mesh.id]);
  const fallbackTarget = useMemo(
    () => (view.kind === 'node' ? mentionTargets.find(t => t.kind === 'node' && t.nodeId === view.nodeId) : undefined) ?? COMPANION_MENTION_TARGET,
    [view, mentionTargets]);

  const [unreadSince] = useState(() => useMeshRooms.getState().readAt[mesh.id]);
  const [openedAt] = useState(() => Date.now());
  const [now, setNow] = useState(openedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    seedMemberReads(mesh.id, [COMPANION_MEMBER_KEY, ...members.map(member => memberReadKey(member.id))], meshReadAt);
  }, [mesh.id, members, meshReadAt]);
  const markReadForView = useCallback(() => {
    if (isDocumentHidden()) return;
    const messages = useMeshRooms.getState().rooms[mesh.id]?.messages ?? [];
    if (messages.length === 0) return;
    markRoomRead(mesh.id);
    if (view.kind === 'all') {
      markMembersRead(mesh.id, [COMPANION_MEMBER_KEY, ...members.map(member => memberReadKey(member.id))]);
    } else if (view.kind === 'node') {
      markMemberRead(mesh.id, memberReadKey(view.nodeId));
    } else if (view.kind === 'companion') {
      markMemberRead(mesh.id, COMPANION_MEMBER_KEY);
    }
  }, [mesh.id, view, members]);
  useEffect(() => {
    if (atBottom.current) markReadForView();
  }, [room.messages, mesh.id, markReadForView]);
  useEffect(() => {
    const read = () => {
      if (atBottom.current) markReadForView();
    };
    const stop = onDocumentVisible(read);
    return () => {
      stop();
      read();
    };
  }, [markReadForView]);
  const awayRange = unreadSince !== undefined && openedAt - unreadSince >= DIGEST_AWAY_MS;
  const [digestRange, setDigestRange] = useState<DigestRange | null>(awayRange ? 'away' : null);
  const [digestRequested, setDigestRequested] = useState(false);
  const digestSince = digestRange === 'away' ? unreadSince ?? openedAt
    : digestRange === 'hour' ? now - HOUR_MS
    : digestRange === 'day' ? now - 24 * HOUR_MS
    : startOfDay(now);
  const digest = useMemo(() => buildDigest(room.messages, digestSince, digestRange === 'away' ? openedAt : undefined),
    [room.messages, digestSince, digestRange, openedAt]);
  const digestVisible = digestRange !== null && (digestRequested || !digest.empty);
  const mergedToday = useMemo(() => buildDigest(room.messages, startOfDay(now)).merged.length, [room.messages, now]);

  const [githubUrl, setGithubUrl] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    getGitHubUrlForMesh(mesh.id).then(url => { if (active) setGithubUrl(url); }).catch(() => undefined);
    return () => { active = false; };
  }, [mesh.id]);

  const waiting = useMemo(() => members.filter(n => n.status === 'awaiting_input'), [members]);
  const working = members.filter(n => n.status === 'running' || n.status === 'spawning' || n.status === 'pending').length;
  const openPrCount = members.filter(n => openPrs[n.id]).length;
  const { openQuestions, attentionMessages } = useMemo(() => {
    const open = new Set<string>();
    const current: RoomMessage[] = [];
    for (const node of waiting) {
      const request = nodeInputRequest(node);
      if (!request) continue;
      let asked: RoomMessage | undefined;
      for (let i = room.messages.length - 1; i >= 0; i -= 1) {
        const message = room.messages[i];
        if (message.nodeId !== node.id || messageEvent(message) !== 'question') continue;
        if (!message.requestKey || message.requestKey === request.key) asked = message;
        break;
      }
      asked ??= { id: `live-question/${node.id}/${request.key}`, at: Date.parse(node.lifecycle?.timestamp ?? '') || openedAt,
        author: node.name, nodeId: node.id, kind: 'node', event: 'question', status: node.status, requestKey: request.key,
        text: request.message ?? getNodeStatusConfig(node).label, ...(request.choices.length ? { choices: request.choices } : {}) };
      open.add(asked.id);
      current.push(asked);
    }
    return { openQuestions: open, attentionMessages: current.sort((a, b) => a.at - b.at) };
  }, [waiting, room.messages, openedAt]);
  const visibleMessages = useMemo(
    () => view.kind === 'attention' ? attentionMessages : view.kind === 'all' ? room.messages : room.messages.filter(m => viewMatches(view, m)),
    [view, attentionMessages, room.messages]);

  const [caret, setCaret] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissedStart, setDismissedStart] = useState<number | null>(null);
  const [highlight, setHighlight] = useState(0);
  const mentionMenuId = useId();
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const optionId = (id: string) => `${mentionMenuId}-${id}`;
  const trigger = focused && !sending ? findMentionTrigger(draft, caret) : null;
  const triggerKey = trigger ? `${trigger.start}:${trigger.query}` : '';
  useEffect(() => { setHighlight(0); }, [triggerKey]);
  useEffect(() => {
    if (trigger === null && dismissedStart !== null) setDismissedStart(null);
    else if (trigger !== null && dismissedStart !== null && trigger.start !== dismissedStart) setDismissedStart(null);
  }, [trigger, dismissedStart]);
  const triggerQuery = trigger?.query ?? null;
  const matches = useMemo(() => (triggerQuery !== null ? filterMentionTargets(mentionTargets, triggerQuery) : []), [mentionTargets, triggerQuery]);
  const menuOpen = trigger !== null && trigger.start !== dismissedStart && matches.length > 0;
  const activeIndex = menuOpen ? Math.min(highlight, matches.length - 1) : -1;
  useEffect(() => {
    if (activeIndex >= 0) optionRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);
  const resolved = useMemo(() => resolveMessageTargets(draft, mentionTargets, fallbackTarget), [draft, mentionTargets, fallbackTarget]);
  const needsCompanion = resolved.recipients.some(r => r.kind === 'assistant');
  const canSend = !!resolved.body && !sending && (!needsCompanion || !busy);
  useEscapeKey(() => { if (trigger) setDismissedStart(trigger.start); }, menuOpen);
  useEffect(() => { loadRoom(mesh.id); }, [mesh.id]);
  useEffect(() => {
    if (atBottom.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [visibleMessages, ownTask?.revision]);
  useEffect(() => {
    const scroller = log.current;
    const content = scroller?.firstElementChild;
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) scroller.scrollTop = scroller.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  function setDraft(next: string) {
    draftRef.current = next;
    setDraftState(next);
    update({ draft: next });
  }

  function replaceDraft(next: string) {
    if (input.current) input.current.value = next;
    setDraft(next);
  }

  function pickMention(item: MentionTarget) {
    if (!trigger) return;
    const next = insertMention(draft, trigger, item);
    replaceDraft(next.text);
    setCaret(next.caret);
    setDismissedStart(trigger.start);
    input.current?.focus();
    input.current?.setSelectionRange(next.caret, next.caret);
  }

  function replyTo(nodeId: number) {
    const replyNode = members.find(n => n.id === nodeId && n.provider !== 'terminal');
    if (!replyNode) return;
    const next = prependMention(input.current?.value ?? draft, { id: String(replyNode.id), name: replyNode.name }, mentionTargets);
    replaceDraft(next);
    setCaret(next.length);
    setDismissedStart(null);
    input.current?.focus();
    input.current?.setSelectionRange(next.length, next.length);
  }

  async function send(quickAsk?: string) {
    const submitted = quickAsk !== undefined
      ? resolveMessageTargets(quickAsk, [], COMPANION_MENTION_TARGET)
      : resolveMessageTargets(input.current?.value ?? draft, mentionTargets, fallbackTarget);
    const submittedNeedsCompanion = submitted.recipients.some(r => r.kind === 'assistant');
    if (!submitted.body || sending || (submittedNeedsCompanion && busy)) return;
    const body = submitted.body;
    update({ sending: true, error: '' });
    atBottom.current = true;
    try {
      const outcome = await sendRoomMessage(mesh.id, body, submitted.recipients.map(recipientOf));
      if (outcome.companionTask) {
        await initializeCompanion();
        useCompanionStore.getState().adopt(outcome.companionTask);
      }
      const failed = outcome.failures.map(failure => ({
        name: submitted.recipients.find(r => r.kind === 'node' && r.nodeId === failure.nodeId)?.name ?? failure.target,
        message: failure.message,
      }));
      const delivered = submitted.recipients.filter(recipient => recipient.kind === 'assistant'
        ? !outcome.failures.some(failure => failure.nodeId === undefined && failure.target === 'Companion')
        : !outcome.failures.some(failure => failure.nodeId === recipient.nodeId));
      if (delivered.length > 0 && !viewShowsRecipients(view, delivered)) setView(viewForRecipients(delivered));
      if (failed.length === 0) {
        if (quickAsk === undefined) replaceDraft('');
      } else if (failed.length === submitted.recipients.length || quickAsk !== undefined) {
        update({ error: failed.length === 1 ? failed[0].message : failed.map(f => `${f.name}: ${f.message}`).join('; ') });
      } else {
        replaceDraft(`${failed.map(f => `@${f.name}`).join(' ')} ${body}`);
        update({ error: failed.map(f => `${f.name}: ${f.message}`).join('; ') });
      }
    } catch (cause) {
      update({ error: formatError(cause) });
    } finally { update({ sending: false }); }
  }

  function draftAnswer(message: RoomMessage, choice: string) {
    const replyNode = members.find(n => n.id === message.nodeId && n.provider !== 'terminal');
    if (!replyNode) return;
    const current = (input.current?.value ?? draft).trim();
    const answer = escapeLiteralMentions(choice.replace(/`/g, ''), mentionTargets);
    const next = prependMention(current ? `${current} ${answer}` : answer, { id: String(replyNode.id), name: replyNode.name }, mentionTargets);
    replaceDraft(next);
    setCaret(next.length);
    setDismissedStart(null);
    input.current?.focus();
    input.current?.setSelectionRange(next.length, next.length);
  }

  const meshHex = getMeshColor(mesh.id, mesh.color).hex;
  const feedContext: ChatFeedContext = {
    meshId: mesh.id, meshHex, meshPath: mesh.path, githubUrl, nodeById,
    authorName: displayAuthor, recipientName: displayRecipient, openQuestions,
    canReply: nodeId => members.some(n => n.id === nodeId && n.provider !== 'terminal'),
    onReply: replyTo, onAnswer: draftAnswer,
    decisions: { activeTaskId, awaitingTaskId, awaitingMessageId, onDecide: approved => void useCompanionStore.getState().respond(approved) },
  };
  const digestRanges: DigestRange[] = unreadSince !== undefined ? ['away', 'hour', 'today', 'day'] : ['hour', 'today', 'day'];
  const tabs: { view: ChatView; label: string; count?: number }[] = [
    { view: { kind: 'all' }, label: 'Activity' },
    { view: { kind: 'attention' }, label: 'Needs you', count: waiting.length },
    { view: { kind: 'prs' }, label: 'Pull requests' },
  ];
  const memberTab = view.kind === 'companion' ? 'Companion' : viewNode ? viewNode.name : null;
  const emptyText = view.kind === 'attention' ? 'Nobody is waiting on you.'
    : view.kind === 'prs' ? 'No pull requests yet. They appear here as nodes open and merge them.'
    : view.kind === 'companion' ? 'Ask Companion how the mesh is getting on, or pick a question below.'
    : view.kind === 'node' ? `No messages with ${viewNode?.name ?? 'this node'} yet.${fallbackTarget.kind === 'node' ? ' Anything you send here goes to it.' : ' It is a plain terminal, so messages here still go to Companion.'}`
    : 'Start the conversation with Companion. New nodes will report here as they work.';
  const tabClass = (selected: boolean) => `flex min-h-6 items-center gap-1.5 rounded-md px-2 text-meta font-medium ${selected ? 'bg-bg-card-hover text-text-primary' : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`;

  return <section aria-label="Mesh Channel" className="@container/chat flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <header className="shrink-0 border-b border-border-subtle px-5 pb-2 pt-3">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden className="h-4 w-1 shrink-0 rounded-full" style={{ backgroundColor: meshHex }} />
            <h2 className="min-w-0 truncate text-base font-semibold text-text-primary" title={mesh.name}>{mesh.name}</h2>
            <p className="shrink-0 text-micro text-text-secondary">{members.length} {members.length === 1 ? 'node' : 'nodes'}</p>
          </div>
          <ul aria-label="Mesh at a glance" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-text-secondary">
            {working > 0 && <li className="flex items-center gap-1.5"><span aria-hidden className="h-2 w-2 rounded-full bg-status-running" /><span className="font-semibold tabular-nums text-text-primary">{working}</span> working</li>}
            {waiting.length > 0 && <li>
              <button type="button" onClick={() => setView({ kind: 'attention' })} title={waiting.map(n => n.name).join(', ')}
                className="flex min-h-6 items-center gap-1.5 rounded-md bg-accent-amber/10 px-2 font-medium text-status-warning-strong ring-1 ring-inset ring-accent-amber/30 hover:bg-accent-amber/15">
                <span className="font-semibold tabular-nums">{waiting.length}</span> {waiting.length === 1 ? 'needs you' : 'need you'}
              </button>
            </li>}
            {openPrCount > 0 && <li><span className="font-semibold tabular-nums text-text-primary">{openPrCount}</span> open {openPrCount === 1 ? 'pull request' : 'pull requests'}</li>}
            {mergedToday > 0 && <li><span className="font-semibold tabular-nums text-status-success-strong">{mergedToday}</span> merged today</li>}
          </ul>
          <button type="button" aria-pressed={digestVisible}
            onClick={() => {
              if (digestVisible) { setDigestRange(null); setDigestRequested(false); return; }
              setDigestRequested(true);
              setDigestRange(awayRange ? 'away' : 'today');
            }}
            className={`ml-auto min-h-6 rounded-md border border-border-default px-2 text-meta ${digestVisible ? 'bg-bg-card-hover text-text-primary' : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`}>Recap</button>
        </div>
        <div role="tablist" aria-label="Conversation view" className="flex flex-wrap items-center gap-1">
          {tabs.map(tab => {
            const selected = tab.view.kind === view.kind;
            return <button key={tab.label} type="button" role="tab" aria-selected={selected} onClick={() => setView(tab.view)} className={tabClass(selected)}>
              {tab.label}
              {tab.count !== undefined && tab.count > 0 && <span className="rounded-pill bg-accent-amber/15 px-1.5 text-micro font-semibold tabular-nums text-status-warning-strong">{tab.count}</span>}
            </button>;
          })}
          {memberTab && <span className="flex items-center rounded-md bg-bg-card-hover">
            <button type="button" role="tab" aria-selected className="flex min-h-6 items-center gap-1.5 pl-2 pr-1 text-meta font-medium text-text-primary">
              {view.kind === 'companion' && <span aria-hidden className="text-accent-violet-strong">✦</span>}{memberTab}
            </button>
            <button type="button" aria-label={`Close conversation with ${memberTab}`} title="Back to all activity" onClick={() => setView({ kind: 'all' })}
              className="grid h-6 w-6 place-items-center rounded-md text-text-secondary hover:text-text-primary">
              <svg aria-hidden width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
            </button>
          </span>}
        </div>
      </div>
    </header>
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {digestVisible && digestRange && <ChatDigest digest={digest} range={digestRange} ranges={digestRanges} now={now} authorName={displayAuthor}
          onRange={range => { setDigestRequested(true); setDigestRange(range); }}
          onShowQuestions={() => setView({ kind: 'attention' })}
          onClose={() => { setDigestRange(null); setDigestRequested(false); }} />}
        <div ref={log} role="log" aria-label={`${mesh.name} messages`} aria-live="polite" className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-5 py-4"
          onScroll={e => {
            const el = e.currentTarget;
            atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
            if (atBottom.current) markReadForView();
          }}>
          <div className="mt-auto w-full shrink-0">
            {!visibleMessages.length && <p className="my-6 text-meta text-text-secondary">{emptyText}</p>}
            <ChatFeed messages={visibleMessages} context={feedContext} unreadSince={view.kind === 'attention' ? undefined : unreadSince} unreadUntil={openedAt} />
          </div>
        </div>
        <div className="shrink-0 px-5 pb-4">
          <div className="w-full">
            {ownTask && taskError && <p role="alert" className="px-4 text-micro text-status-error">{taskError}</p>}
            {room.storageError && <p role="alert" className="px-4 text-micro text-status-warning-strong">{room.storageError}</p>}
            {companionRunning(ownTask) && <div className="flex flex-wrap items-center gap-2 py-2 text-meta text-text-secondary">
              <span aria-hidden className="animate-pulse text-accent-violet-strong">✦</span>
              <span role="status" className="text-accent-violet-strong">{confirmationOnCard ? 'Waiting for you to confirm or cancel the action above' : ownTask?.steps.slice(-1)[0] || 'Companion is working…'}</span>
              {ownTask?.confirmation && !confirmationOnCard && <button type="button" onClick={() => void useCompanionStore.getState().respond(true)}
                className="min-h-6 rounded-md bg-accent-cyan px-2 text-meta font-semibold text-on-accent-cyan">Confirm action</button>}
              <button type="button" onClick={() => void useCompanionStore.getState().cancel()}
                className="min-h-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover">Cancel task</button>
            </div>}
            {!draft && !busy && (view.kind === 'all' || view.kind === 'companion') && <div role="group" aria-label="Ask Companion" className="flex flex-wrap gap-1.5 pb-2">
              {QUICK_ASKS.map(ask => <button key={ask.label} type="button" disabled={sending} title={ask.prompt} onClick={() => void send(ask.prompt)}
                className="flex min-h-6 items-center gap-1.5 rounded-pill border border-border-default px-2.5 text-meta text-text-secondary hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-50">
                <span aria-hidden className="text-accent-violet-strong">✦</span>{ask.label}
              </button>)}
            </div>}
            <div className="relative mt-1">
              {menuOpen && <ul id={mentionMenuId} role="listbox" aria-label="Tag a node or Companion" data-testid="mesh-chat-mention-menu"
                className="absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-56 overflow-y-auto rounded-lg border border-border-default bg-bg-overlay py-1 shadow-lg">
                {matches.map((item, idx) => {
                  const status = item.kind === 'node' ? getNodeStatusConfig({ status: item.status, signal_health: null }) : null;
                  return <li key={item.id} role="presentation">
                  <button ref={el => { optionRefs.current[idx] = el; }} id={optionId(item.id)} type="button" role="option" aria-selected={idx === activeIndex}
                    className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-meta ${idx === activeIndex ? 'bg-bg-selection text-text-primary' : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`}
                    onMouseDown={e => e.preventDefault()} onMouseEnter={() => setHighlight(idx)} onClick={() => pickMention(item)}>
                    {item.kind === 'assistant'
                      ? <><span aria-hidden className="text-accent-violet-strong">✦</span>
                          <span className="min-w-0 truncate font-medium text-text-primary">Companion</span>
                          <span className="ml-auto shrink-0 text-micro text-text-muted">AI assistant</span></>
                      : <><span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${status!.bgColor}`} />
                          <span className="min-w-0 truncate font-medium text-text-primary">{item.name}</span>
                          <span className="ml-auto shrink-0 text-micro text-text-muted">{status!.label}</span></>}
                  </button>
                </li>;})}
              </ul>}
              <form className="rounded-lg border border-border-default bg-bg-input focus-within:border-border-active" onSubmit={e => { e.preventDefault(); void send(); }}>
                <textarea ref={input} defaultValue={composer.draft} disabled={sending} rows={2} aria-label="Message"
                  placeholder={fallbackTarget.kind === 'node' ? `Message ${fallbackTarget.name}, or type @ to tag someone else…` : 'Message Companion, or type @ to tag a node…'}
                  aria-autocomplete="list" aria-expanded={menuOpen} aria-controls={menuOpen ? mentionMenuId : undefined}
                  aria-activedescendant={menuOpen && activeIndex >= 0 ? optionId(matches[activeIndex].id) : undefined}
                  className="block w-full resize-none bg-transparent px-3 pt-3 text-label text-text-primary outline-none placeholder:text-text-muted"
                  onFocus={() => { setFocused(true); setCaret(input.current?.selectionStart ?? 0); }}
                  onBlur={() => setFocused(false)}
                  onChange={e => { setDraft(e.target.value); setCaret(e.target.selectionStart ?? 0); }}
                  onSelect={e => setCaret(e.currentTarget.selectionStart ?? 0)}
                  onClick={e => setCaret(e.currentTarget.selectionStart ?? 0)}
                  onKeyUp={e => setCaret(e.currentTarget.selectionStart ?? 0)}
                  onKeyDown={e => {
                    if (e.nativeEvent.isComposing) return;
                    if (menuOpen) {
                      if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((activeIndex + 1) % matches.length); return; }
                      if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((activeIndex - 1 + matches.length) % matches.length); return; }
                      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
                        e.preventDefault();
                        const item = matches[activeIndex];
                        if (item) pickMention(item);
                        return;
                      }
                    }
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
                  }} />
                {error && <p role="alert" className="px-3 text-micro text-status-error">{error}</p>}
                {busy && !ownTask && needsCompanion && <p role="status" className="px-3 text-micro text-text-muted">Companion is busy with another request.</p>}
                <div className="flex items-center justify-between gap-2 p-2">
                  {resolved.tagged.length === 0
                    ? <p className="min-w-0 truncate text-micro text-text-secondary">To {fallbackTarget.kind === 'node'
                        ? <span className="font-medium text-text-primary">@{fallbackTarget.name}</span>
                        : <span className="font-medium text-accent-violet-strong">✦ Companion</span>} · type <span className="font-mono text-text-primary">@</span> to tag</p>
                    : <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-micro text-text-secondary" aria-label="Message recipients"><span>To</span>
                        {resolved.recipients.map(r => <span key={r.id} className={r.kind === 'assistant'
                          ? 'rounded-md bg-accent-violet/15 px-1.5 py-0.5 font-medium text-accent-violet-strong'
                          : 'rounded-md bg-bg-card-hover px-1.5 py-0.5 font-medium text-text-primary'}>{r.kind === 'assistant' ? '✦ Companion' : `@${r.name}`}</span>)}
                      </div>}
                  <button type="submit" disabled={!canSend} className="min-h-6 rounded-md bg-accent-cyan px-4 py-1 text-meta font-semibold text-on-accent-cyan disabled:opacity-40">{sending ? 'Sending…' : 'Send'}</button>
                </div>
              </form>
            </div>
          </div>
        </div>
      </div>
      <ChatRoster members={members} messages={room.messages} openPrs={openPrs} view={view} onSelect={setView} now={now}
        readAt={meshReadAt} memberReadAt={memberReadAt}
        companionBusy={companionRunning(ownTask)}
        companionLine={confirmationOnCard ? 'Waiting for your confirmation' : companionRunning(ownTask) ? ownTask?.steps.slice(-1)[0] || 'Working…' : 'Ask how the mesh is getting on'} />
    </div>
  </section>;
}

export function MeshChat() {
  const mesh = useMeshStore(s => s.selectedMeshId === null ? undefined : s.meshesById.get(s.selectedMeshId));
  const hasMeshes = useMeshStore(s => s.meshes.length > 0);
  const openScopePicker = useUIStore(s => s.requestOpenScopePicker);
  const openCreateMesh = useUIStore(s => s.openCreateMesh);
  if (mesh) return <Conversation key={mesh.id} mesh={mesh} />;

  return <section aria-label="Mesh Channel" className="flex flex-1 flex-col items-center justify-center gap-3 p-5">
    <p className="text-meta text-text-secondary">{hasMeshes ? 'Choose a mesh to open its conversation.' : 'Create a mesh to start chatting.'}</p>
    <button type="button" onClick={hasMeshes ? openScopePicker : openCreateMesh}
      className="min-h-6 rounded-md border border-border-default px-3 py-1 text-meta text-text-primary hover:bg-bg-card-hover">
      {hasMeshes ? 'Choose mesh' : 'New mesh'}
    </button>
  </section>;
}
