import { lazy, Suspense, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { focusAgentNode } from '../../../lib/focusAgentNode';
import { getStatusConfig, nodeInputRequest } from '../../../lib/status';
import { formatElapsed } from '../../../lib/time';
import { messageEvent, type RoomMessage } from '../../../stores/meshRoomStore';
import { StatusGlyphCore } from '../../shared/NodeStatusGlyph';
import { SafeLink } from '../../shared/SafeLink';
import { ChatActionCard, type ActionDecisions } from './ChatActionCard';
import type { AgentNode } from '../../../types/generated/AgentNode';

const ChatMarkdown = lazy(() => import('./ChatMarkdown'));

const GROUP_WINDOW_MS = 5 * 60_000;
const COLLAPSED_MESSAGE_PX = 220;
const ACTIVITY_FOLD = 4;

export interface ChatFeedContext {
  meshId: number;
  meshHex: string;
  meshPath: string;
  githubUrl: string | null;
  nodeById: Map<number, AgentNode>;
  authorName: (message: RoomMessage) => string;
  recipientName: (message: RoomMessage) => string | undefined;
  openQuestions: Set<string>;
  canReply: (nodeId: number | undefined) => boolean;
  onReply: (nodeId: number) => void;
  onAnswer: (message: RoomMessage, choice: string) => void;
  decisions: ActionDecisions;
}

export type RowKind = 'activity' | 'pr' | 'question' | 'action' | 'message';

const RUN_OUTCOME: Record<string, string> = {
  completed: 'finished',
  failed: 'failed',
  cancelled: 'was cancelled',
  paused: 'is paused and waiting for you',
};

export function circuitRunSummary(circuit: NonNullable<RoomMessage['circuit']>): string {
  return [
    `${circuit.name} ${RUN_OUTCOME[circuit.state] ?? circuit.state}`,
    circuit.subject,
    circuit.lastStep && `stopped at ${circuit.lastStep.replace(/_/g, ' ')}`,
    circuit.durationMs !== undefined && `ran ${formatElapsed(circuit.durationMs)}`,
  ].filter(Boolean).join(' · ');
}

export function rowKind(message: RoomMessage): RowKind {
  if (message.action) return 'action';
  const event = messageEvent(message);
  if (event === 'status' || event === 'circuit') return 'activity';
  if (event === 'pr' && message.pr) return 'pr';
  if (event === 'question') return 'question';
  return 'message';
}

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function Time({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString()} className="shrink-0 text-micro tabular-nums text-text-muted">{formatTime(at)}</time>;
}

function nodeState(message: RoomMessage, context: ChatFeedContext) {
  const node = message.nodeId !== undefined ? context.nodeById.get(message.nodeId) : undefined;
  const active = node !== undefined && node.status !== 'archived';
  return { node, active, gone: message.nodeId !== undefined && !active };
}

function Author({ message, context, quiet }: { message: RoomMessage; context: ChatFeedContext; quiet?: boolean }) {
  const { node, active, gone } = nodeState(message, context);
  const name = context.authorName(message);
  const type = quiet ? 'text-meta font-medium' : 'text-label font-semibold';
  if (node && active) {
    return <button type="button" title={`Open ${name}`} onClick={() => { focusAgentNode(node.id); }}
      className={`min-h-6 min-w-[24px] break-all text-left ${type} text-text-primary hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan`}>{name}</button>;
  }
  return <strong className={`break-all ${type} ${gone ? 'text-text-muted' : 'text-text-primary'}`}
    title={gone ? 'This node is no longer active' : undefined}>{name}</strong>;
}

function Avatar({ message, context }: { message: RoomMessage; context: ChatFeedContext }) {
  const base = 'grid h-8 w-8 shrink-0 place-items-center rounded-lg text-micro font-semibold';
  if (message.kind === 'assistant') return <span aria-hidden className={`${base} bg-accent-violet/15 text-label text-accent-violet-strong`}>✦</span>;
  if (message.kind === 'user') return <span aria-hidden className={`${base} bg-bg-card-hover text-text-primary`}>You</span>;
  const { gone } = nodeState(message, context);
  const initials = context.authorName(message).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').slice(0, 2).map(part => part[0] ?? '').join('').toUpperCase() || '?';
  if (gone || message.nodeId === undefined) return <span aria-hidden className={`${base} bg-bg-card-hover text-text-muted`}>{initials}</span>;
  return <span aria-hidden className={`${base} text-text-primary`} style={{ backgroundColor: `color-mix(in srgb, ${context.meshHex} 22%, transparent)` }}>{initials}</span>;
}

function Body({ message, context }: { message: RoomMessage; context: ChatFeedContext }) {
  const node = message.nodeId !== undefined ? context.nodeById.get(message.nodeId) : undefined;
  const basePath = node ? node.worktree_path ?? node.path : message.kind === 'node' ? undefined : context.meshPath;
  return <Suspense fallback={<div className="whitespace-pre-wrap break-words text-label text-text-primary">{message.text}</div>}>
    <ChatMarkdown text={message.text} meshId={context.meshId} nodeId={node ? node.id : null} basePath={basePath} githubUrl={context.githubUrl} />
  </Suspense>;
}

function Collapsible({ text, children }: { text: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const measure = () => setOverflowing(content.scrollHeight > COLLAPSED_MESSAGE_PX + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [text]);
  const collapsed = overflowing && !open;
  return <div>
    <div id={bodyId} className={collapsed ? 'relative overflow-hidden' : undefined} style={collapsed ? { maxHeight: COLLAPSED_MESSAGE_PX } : undefined}>
      <div ref={contentRef}>{children}</div>
      {collapsed && <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-bg-base to-transparent" />}
    </div>
    {overflowing && <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(value => !value)}
      className="-ml-1.5 mt-1 inline-flex min-h-6 items-center gap-1 rounded-md px-1.5 text-meta font-medium text-text-secondary hover:bg-bg-card-hover hover:text-text-primary">
      {open ? 'Show less' : 'Show full message'}
      <svg aria-hidden width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
        className={`transition-transform ${open ? 'rotate-180' : ''}`}><path d="m6 9 6 6 6-6" /></svg>
    </button>}
  </div>;
}

function ReplyButton({ message, context }: { message: RoomMessage; context: ChatFeedContext }) {
  if (!context.canReply(message.nodeId)) return null;
  return <button type="button" aria-label={`Reply to ${context.authorName(message)}`} onClick={() => context.onReply(message.nodeId as number)}
    className="min-h-6 rounded-md px-1.5 text-micro text-text-secondary hover:bg-bg-card-hover hover:text-text-primary">Reply</button>;
}

export const questionAnchorId = (messageId: string) => `chat-question-${messageId}`;

export function questionReplyLinks(messages: RoomMessage[]): Map<string, RoomMessage> {
  const pending = new Map<number, RoomMessage>();
  const links = new Map<string, RoomMessage>();
  for (const message of messages) {
    if (message.kind === 'node' && messageEvent(message) === 'question' && message.nodeId !== undefined) {
      pending.set(message.nodeId, message);
      continue;
    }
    if (message.kind === 'user' && message.recipientNodeId !== undefined) {
      const question = pending.get(message.recipientNodeId);
      if (!question) continue;
      links.set(message.id, question);
      pending.delete(message.recipientNodeId);
    }
  }
  return links;
}

function ReplyQuote({ question, context }: { question: RoomMessage; context: ChatFeedContext }) {
  const summary = question.text.split('\n').find(line => line.trim())?.trim() ?? question.text;
  return <button type="button" data-testid="chat-reply-to-question" title="Jump to the question"
    onClick={() => { document.getElementById(questionAnchorId(question.id))?.scrollIntoView?.({ block: 'nearest' }); }}
    className="mb-1 flex min-h-6 max-w-full flex-col items-start gap-0.5 rounded-md border-l-2 border-border-strong bg-bg-card px-2 py-1 text-left text-micro text-text-secondary hover:bg-bg-card-hover hover:text-text-primary focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan">
    <span className="font-medium text-text-primary">In reply to {context.authorName(question)}&apos;s question</span>
    <span className="line-clamp-2 max-w-full break-words">{summary}</span>
  </button>;
}

function MessageRow({ message, grouped, replyQuestion, context }: {
  message: RoomMessage; grouped: boolean; replyQuestion?: RoomMessage; context: ChatFeedContext;
}) {
  const recipient = context.recipientName(message);
  return <article className={`flex gap-3 ${grouped ? 'pt-0.5' : 'pt-2'}`}>
    {grouped ? <span aria-hidden className="w-8 shrink-0" /> : <Avatar message={message} context={context} />}
    <div className="min-w-0 flex-1">
      {!grouped && <div className="flex flex-wrap items-baseline gap-x-2">
        <Author message={message} context={context} />
        {recipient && <span className="break-all text-micro text-text-muted">to {recipient}</span>}
        <Time at={message.at} />
        <ReplyButton message={message} context={context} />
      </div>}
      {replyQuestion && <ReplyQuote question={replyQuestion} context={context} />}
      <Collapsible text={message.text}><Body message={message} context={context} /></Collapsible>
      {message.receipt && <p className="text-micro text-status-warning-strong">{message.receipt}</p>}
    </div>
  </article>;
}

function ActivityRow({ message, context }: { message: RoomMessage; context: ChatFeedContext }) {
  const circuit = message.circuit;
  const status = circuit
    ? getStatusConfig(circuit.state === 'completed' ? 'ready' : circuit.state === 'failed' ? 'error' : 'idle')
    : getStatusConfig(message.status ?? message.id.split('/').pop());
  return <article className="flex min-w-0 items-center gap-2 py-0.5 pl-[38px] text-meta text-text-secondary">
    <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5 shrink-0"><StatusGlyphCore shape={status.glyph} className={status.color.replace(/\s*animate-\S+/g, '')} /></svg>
    {circuit ? <strong className="shrink-0 text-meta font-medium text-text-primary">Circuits</strong> : <Author message={message} context={context} quiet />}
    <span className="min-w-0 truncate" title={circuit ? `${circuitRunSummary(circuit)} (run #${circuit.runId})` : message.text}>{circuit ? circuitRunSummary(circuit) : message.text.split('\n')[0]}</span>
    <Time at={message.at} />
  </article>;
}

const chipBase = 'shrink-0 rounded-md px-1.5 py-px text-micro font-medium ring-1 ring-inset';

function PullRequestRow({ message, context }: { message: RoomMessage; context: ChatFeedContext }) {
  const pr = message.pr!;
  const chip = pr.state === 'merged'
    ? <span className={`${chipBase} bg-accent-green/10 text-status-success-strong ring-accent-green/30`}>Merged</span>
    : <span className={`${chipBase} bg-bg-card-hover text-text-secondary ring-border-default`}>{pr.state === 'closed' ? 'Closed' : pr.draft ? 'Draft' : 'Open'}</span>;
  return <article data-testid={`chat-pr-${pr.state}-${pr.number}`} className="py-1 pl-11">
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border-subtle bg-bg-card px-3 py-2">
      <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-text-secondary">
        <circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M6 8.5v7M18 15.5V11a4 4 0 0 0-4-4h-2" />
      </svg>
      {chip}
      <SafeLink url={pr.url} title={`Open pull request #${pr.number} on GitHub`} external
        className="min-w-0 truncate text-label font-medium text-text-primary underline decoration-border-strong underline-offset-2 hover:decoration-text-secondary">
        <span className="tabular-nums text-text-secondary">#{pr.number}</span> {pr.title}
      </SafeLink>
      <span className="ml-auto flex shrink-0 items-baseline gap-2 text-meta text-text-secondary">
        <Author message={message} context={context} quiet /><Time at={message.at} />
      </span>
    </div>
  </article>;
}

function QuestionRow({ message, context }: { message: RoomMessage; context: ChatFeedContext }) {
  const { node } = nodeState(message, context);
  const open = context.openQuestions.has(message.id) && node !== undefined;
  const request = open ? nodeInputRequest(node) : undefined;
  const lines = message.text.split('\n');
  const choices = message.choices ?? lines.filter(line => line.startsWith('- ')).map(line => line.slice(2));
  const offered = new Set(choices.map(choice => `- ${choice}`));
  const question = lines.filter(line => !offered.has(line)).join('\n');
  const label = !open ? 'asked' : request?.mode === 'permission' ? 'needs permission' : request?.mode === 'question' ? 'needs an answer' : 'needs you';
  return <article id={questionAnchorId(message.id)} data-testid={`chat-question-${message.nodeId}`} className="py-1 scroll-mt-2">
    <div className={`flex gap-3 rounded-md border px-3 py-2 ${open ? 'border-accent-amber/30 bg-accent-amber/10' : 'border-border-subtle'}`}>
      <Avatar message={message} context={context} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <Author message={message} context={context} />
          <span className={`text-micro font-medium ${open ? 'text-status-warning-strong' : 'text-text-muted'}`}>{label}</span>
          <Time at={message.at} />
        </div>
        <Body message={{ ...message, text: question }} context={context} />
        {choices.length > 0 && <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={`Answers for ${context.authorName(message)}`}>
          {[...new Set(choices)].map(choice => open && request?.mode === 'question' && context.canReply(message.nodeId)
            ? <button key={choice} type="button" title="Draft this answer in the message box" onClick={() => context.onAnswer(message, choice)}
                className="min-h-6 rounded-md border border-border-strong bg-bg-card px-2 py-1 text-left text-meta font-medium text-text-primary hover:bg-bg-card-hover disabled:opacity-50">{choice.replace(/`/g, '')}</button>
            : <span key={choice} className="rounded-md border border-border-subtle px-2 py-1 text-meta text-text-secondary">{choice.replace(/`/g, '')}</span>)}
        </div>}
        {open && <div className="mt-2 flex flex-wrap items-center gap-2">
          {context.canReply(message.nodeId) && <button type="button" aria-label={`Reply to ${context.authorName(message)}`} onClick={() => context.onReply(message.nodeId as number)}
            className="min-h-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover">Reply</button>}
          <button type="button" onClick={() => { focusAgentNode(node.id); }}
            className="min-h-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover">Open terminal</button>
        </div>}
      </div>
    </div>
  </article>;
}

export function Divider({ children, strong }: { children: ReactNode; strong?: boolean }) {
  const rule = `flex-1 ${strong ? 'border-border-strong' : 'border-border-subtle'}`;
  return <div role="separator" className={`my-3 flex items-center gap-3 text-micro ${strong ? 'font-semibold uppercase tracking-wide text-text-primary' : 'text-text-muted'}`}>
    <hr className={rule} />{children}<hr className={rule} />
  </div>;
}

function ChatRow({ message, kind = rowKind(message), grouped = false, replyQuestion, context }: {
  message: RoomMessage; kind?: RowKind; grouped?: boolean; replyQuestion?: RoomMessage; context: ChatFeedContext;
}) {
  if (kind === 'activity') return <ActivityRow message={message} context={context} />;
  if (kind === 'pr') return <PullRequestRow message={message} context={context} />;
  if (kind === 'question') return <QuestionRow message={message} context={context} />;
  if (kind === 'action' && message.action) {
    return <ChatActionCard message={message} action={message.action} decisions={context.decisions}
      nodeKnown={nodeId => { const node = context.nodeById.get(nodeId); return node !== undefined && node.status !== 'archived'; }} time={<Time at={message.at} />} />;
  }
  return <MessageRow message={message} grouped={grouped} replyQuestion={replyQuestion} context={context} />;
}

interface ChatFeedProps {
  messages: RoomMessage[];
  context: ChatFeedContext;
  unreadSince?: number;
  unreadUntil?: number;
}

interface Row {
  message: RoomMessage;
  kind: RowKind;
  newDay: boolean;
  unreadStart: boolean;
  grouped: boolean;
}

function ActivityFold({ rows, context }: { rows: Row[]; context: ChatFeedContext }) {
  const [open, setOpen] = useState(false);
  const names = [...new Set(rows.map(row => row.message.circuit ? 'Circuits' : context.authorName(row.message)))];
  const shown = names.slice(0, 3).join(', ');
  return <div>
    <div className="flex min-w-0 items-center gap-2 py-0.5 pl-[38px] text-meta text-text-secondary">
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
        className="flex min-h-6 min-w-0 items-center gap-2 rounded-md pr-2 hover:bg-bg-card-hover hover:text-text-primary">
        <svg aria-hidden width="20" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
          className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}><path d="m9 6 6 6-6 6" /></svg>
        <span className="truncate">{rows.length} status updates · {shown}{names.length > 3 ? ` and ${names.length - 3} more` : ''}</span>
      </button>
      <Time at={rows[rows.length - 1].message.at} />
    </div>
    {open && rows.map(row => <ActivityRow key={row.message.id} message={row.message} context={context} />)}
  </div>;
}

export function ChatFeed({ messages, context, unreadSince, unreadUntil }: ChatFeedProps) {
  const replyQuestions = questionReplyLinks(messages);
  let unreadShown = false;
  const rows: Row[] = messages.map((message, index) => {
    const previous = index > 0 ? messages[index - 1] : undefined;
    const date = new Date(message.at);
    const newDay = !previous || date.toDateString() !== new Date(previous.at).toDateString();
    const unreadStart = !unreadShown && unreadSince !== undefined && message.at > unreadSince
      && (unreadUntil === undefined || message.at <= unreadUntil) && message.kind !== 'user';
    if (unreadStart) unreadShown = true;
    const kind = rowKind(message);
    const grouped = kind === 'message' && !newDay && !unreadStart && previous !== undefined && rowKind(previous) === 'message'
      && previous.kind === message.kind && previous.nodeId === message.nodeId && previous.author === message.author
      && previous.recipient === message.recipient && message.at - previous.at < GROUP_WINDOW_MS;
    return { message, kind, newDay, unreadStart, grouped };
  });
  const blocks: ReactNode[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const { message } = row;
    let end = index;
    if (row.kind === 'activity') {
      while (end + 1 < rows.length && rows[end + 1].kind === 'activity' && !rows[end + 1].newDay && !rows[end + 1].unreadStart) end += 1;
    }
    const fold = end - index + 1 >= ACTIVITY_FOLD ? rows.slice(index, end + 1) : null;
    blocks.push(<div key={message.id}>
      {row.newDay && <Divider>{new Date(message.at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</Divider>}
      {row.unreadStart && <Divider strong>New</Divider>}
      {fold ? <ActivityFold rows={fold} context={context} />
        : <ChatRow message={message} kind={row.kind} grouped={row.grouped} replyQuestion={replyQuestions.get(message.id)} context={context} />}
    </div>);
    if (fold) index = end;
  }
  return <>{blocks}</>;
}
