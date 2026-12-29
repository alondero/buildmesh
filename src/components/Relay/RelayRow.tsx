import { lazy, memo, Suspense, useId, useState, type ReactNode } from 'react';
import { circuitRunSummary, Time } from '../Mesh/chat/ChatFeed';
import { ChatActionCard, type ActionDecisions } from '../Mesh/chat/ChatActionCard';
import { getMeshColor } from '../../lib/meshColors';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useMeshStore } from '../../stores/meshStore';
import { SafeLink } from '../shared/SafeLink';
import { useRelayStore } from '../../stores/relayStore';
import type { SessionStatus } from '../../types/generated/SessionStatus';
import type { RelayMessage } from '../../types/generated/RelayMessage';
import { draftReply, openRun } from './relayActions';
import { RelayIcon, type RelayIconKind } from './RelayIcon';
import { RelaySource } from './RelaySource';
import { headlineOf, splitLead } from './relayText';

const ChatMarkdown = lazy(() => import('../Mesh/chat/ChatMarkdown'));
const CompanionResponse = lazy(() => import('../CommandOmnibar/CompanionResponse'));

const UNREACHABLE = new Set<SessionStatus>(['archived', 'error', 'lost']);
const HEADLINE_CHARS = 160;

interface RelayRowProps {
  entry: RelayMessage;
  decisions: ActionDecisions;
  fullMessages: boolean;
  named: boolean;
  startsRun: boolean;
  finished?: boolean;
}

function iconOf({ category, resolvedAt, message }: RelayMessage): RelayIconKind {
  switch (category) {
    case 'needs_you':
    case 'blocked': return resolvedAt === undefined ? 'waiting' : 'asked';
    case 'failed': return 'failed';
    case 'pr_merged': return 'merged';
    case 'pr_opened': return 'pr_opened';
    case 'pr_closed': return 'pr_closed';
    case 'issue_opened': return 'issue_opened';
    case 'issue_closed': return 'issue_closed';
    case 'circuit_outcome': return message.circuit?.state === 'failed' ? 'failed' : 'circuit';
    case 'companion':
    case 'action': return message.kind === 'user' ? 'you' : 'companion';
    case 'directive': return 'you';
    case 'progress':
    case 'check_in':
    case 'reply': return message.kind === 'user' ? 'you' : 'update';
  }
}

const LABEL_COLOR: Partial<Record<RelayIconKind, string>> = {
  waiting: 'text-status-warning-strong',
  failed: 'text-status-error-strong',
};

export function Message({ entry, fullMessages, label, finished }: Pick<RelayRowProps, 'entry' | 'fullMessages' | 'finished'> & { label?: string }) {
  const { message } = entry;
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const headline = headlineOf(message.text);
  const short = headline.length <= HEADLINE_CHARS && !message.text.trim().includes('\n');
  const expanded = !short && (open || fullMessages);
  const node = useAgentNodeStore(state => message.nodeId === undefined ? undefined : state.nodesById[message.nodeId]);
  const labelColor = finished ? 'text-status-success-strong' : LABEL_COLOR[iconOf(entry)] ?? 'text-text-primary';
  const [lead, rest] = iconOf(entry) === 'waiting' ? [headline, ''] : splitLead(headline);
  const summary = <>
    {label && <span className={`font-semibold ${labelColor}`}>{label} </span>}
    <span className="text-text-primary">{lead}</span>{rest}
  </>;
  if (short) return <p className="min-w-0 break-words text-text-secondary">{summary}</p>;
  return <div className="min-w-0">
    {!expanded && <button type="button" aria-expanded={false} title="Show the full message" onClick={() => setOpen(true)}
      className="line-clamp-3 w-full break-words text-left text-text-secondary hover:text-text-primary focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan">{summary}</button>}
    {expanded && <div id={bodyId} className="max-w-[90ch] text-text-primary">
      {label && <p className={`font-semibold ${labelColor}`}>{label}</p>}
      <Suspense fallback={<p className="whitespace-pre-wrap break-words">{message.text}</p>}>
        <ChatMarkdown text={message.text} meshId={entry.meshId ?? 0} nodeId={node?.id ?? null}
          basePath={node ? node.worktree_path ?? node.path : undefined} githubUrl={null} />
      </Suspense>
      {!fullMessages && <button type="button" aria-expanded aria-controls={bodyId} onClick={() => setOpen(false)}
        className="min-h-6 text-micro font-medium text-text-secondary hover:text-text-primary">Show less</button>}
    </div>}
  </div>;
}

function RunLine({ entry }: { entry: RelayMessage }) {
  const circuit = entry.message.circuit!;
  const summary = circuitRunSummary(circuit.subject === circuit.nodeName ? { ...circuit, subject: undefined } : circuit);
  const meshId = entry.meshId;
  if (meshId === undefined) return <p className="min-w-0 break-words text-text-secondary">{summary}</p>;
  return <button type="button" title={`Open this Circuit Run (#${circuit.runId})`} onClick={() => openRun(meshId, circuit.runId)}
    className="-my-0.5 min-h-6 min-w-0 break-words text-left text-text-secondary hover:text-text-primary hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan">{summary}</button>;
}

function ActionLine({ entry: { message }, decisions }: Pick<RelayRowProps, 'entry' | 'decisions'>) {
  const nodesById = useAgentNodeStore(state => state.nodesById);
  return <div className="-ml-11"><ChatActionCard message={message} action={message.action!} decisions={decisions} time={null}
    nodeKnown={nodeId => nodesById[nodeId] !== undefined && nodesById[nodeId].status !== 'archived'} /></div>;
}

function CompanionAnswer({ entry }: { entry: RelayMessage }) {
  const { message, meshId } = entry;
  if (message.status === 'error') return <p role="alert" className="whitespace-pre-wrap break-words text-status-error-strong">{message.text}</p>;
  return <div className="max-w-[90ch] space-y-2 break-words text-text-primary [&_a]:text-accent-violet-strong [&_pre]:whitespace-pre-wrap [&_table]:w-full [&_td]:p-1 [&_th]:text-left">
    <Suspense fallback={<p className="whitespace-pre-wrap">{message.text}</p>}>
      <CompanionResponse response={message.text} meshId={meshId} />
    </Suspense>
  </div>;
}

function issueVerb({ category, issue }: RelayMessage): string {
  if (category === 'issue_opened') return 'Opened issue';
  if (issue?.stateReason === 'not_planned') return 'Closed as not planned';
  return issue?.stateReason === 'duplicate' ? 'Closed as a duplicate' : 'Closed issue';
}

function pullRequestVerb({ category, message }: RelayMessage): string {
  if (category === 'pr_opened') return message.pr?.draft ? 'Opened draft PR' : 'Opened PR';
  return category === 'pr_closed' ? 'Closed without merging' : 'Merged';
}

function GitHubLine({ verb, noun, item }: { verb: string; noun: string; item: { number: number; url: string; title: string } }) {
  return <p className="flex min-w-0 items-baseline gap-1 text-text-secondary">
    <span className="shrink-0">{verb}</span>
    <SafeLink url={item.url} external title={`Open ${noun} #${item.number} on GitHub`}
      className="min-w-0 truncate text-text-primary underline decoration-border-strong underline-offset-2 hover:decoration-text-secondary">
      #{item.number} {item.title}
    </SafeLink>
  </p>;
}

function contentOf(props: RelayRowProps): ReactNode {
  const { entry, decisions } = props;
  const { category, message } = entry;
  if (message.action) return <ActionLine entry={entry} decisions={decisions} />;
  if (category === 'companion' && message.kind !== 'user') return <CompanionAnswer entry={entry} />;
  if (message.circuit) return <RunLine entry={entry} />;
  if (entry.issue) return <GitHubLine verb={issueVerb(entry)} noun="issue" item={entry.issue} />;
  if (message.pr) return <GitHubLine verb={pullRequestVerb(entry)} noun="pull request" item={message.pr} />;
  if (category === 'needs_you') {
    const offered = new Set((message.choices ?? []).map(choice => `- ${choice}`));
    const question = message.text.split('\n').filter(line => !offered.has(line)).join('\n');
    return <Message {...props} entry={{ ...entry, message: { ...message, text: question } }}
      label={entry.resolvedAt === undefined ? 'Needs you:' : 'Asked:'} />;
  }
  return <>
    <Message {...props} label={category === 'failed' ? 'Stopped:' : props.finished ? 'Finished:' : undefined} />
    {message.receipt && <p className="text-micro text-status-warning-strong">{message.receipt}</p>}
  </>;
}

function sourceOf(entry: RelayMessage): ReactNode {
  const { message, meshId } = entry;
  if (message.kind === 'user') {
    return <span className="flex min-w-0 items-start gap-2">
      <span className="flex min-h-6 shrink-0 items-center gap-2 text-label font-semibold text-text-primary">You
        {message.recipient && <span className="text-meta font-normal text-text-secondary">to</span>}
      </span>
      {message.recipient && <RelaySource stacked meshId={meshId} nodeId={message.recipientNodeId} name={message.recipient} />}
    </span>;
  }
  if (message.kind === 'assistant') {
    return <span className="flex min-w-0 flex-wrap items-center gap-x-2 @4xl/relay:block">
      <span className="flex min-h-6 items-center text-label font-semibold text-accent-violet-strong">Companion</span>
      {meshId !== undefined && <span className="flex min-w-0 items-center gap-1 text-meta text-text-secondary">
        <span className="shrink-0">in</span><RelaySource meshId={meshId} />
      </span>}
    </span>;
  }
  if (message.circuit) return <RelaySource stacked meshId={meshId} nodeId={message.circuit.nodeId} name={message.circuit.nodeName} />;
  return <RelaySource stacked meshId={meshId} nodeId={message.nodeId} name={message.nodeId === undefined ? undefined : message.author} />;
}

function ReplyButton({ entry: { message } }: { entry: RelayMessage }) {
  const nodeId = message.kind === 'user' ? message.recipientNodeId : message.circuit ? message.circuit.nodeId : message.nodeId;
  const node = useAgentNodeStore(state => nodeId === undefined ? undefined : state.nodesById[nodeId]);
  const sending = useRelayStore(state => state.sending);
  if (!node || node.provider === 'terminal' || UNREACHABLE.has(node.status)) return null;
  return <button type="button" aria-label={`Reply to ${node.name}`} title={`Address ${node.name} in the message box`} disabled={sending}
    onClick={() => draftReply(node.id)}
    className="sticky top-0 min-h-6 self-start rounded-md px-1.5 text-micro text-text-secondary opacity-0 hover:bg-bg-card-hover hover:text-text-primary focus-visible:opacity-100 disabled:text-text-muted group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100">Reply</button>;
}

function Rail({ entry: { meshId, message } }: { entry: RelayMessage }) {
  const color = useMeshStore(state => meshId === undefined ? undefined : state.meshesById.get(meshId)?.color);
  const own = message.kind === 'user' ? 'bg-text-secondary' : message.kind === 'assistant' ? 'bg-accent-violet' : 'bg-border-strong';
  const mesh = own === 'bg-border-strong' && meshId !== undefined;
  return <span aria-hidden data-testid="relay-rail" className={mesh ? undefined : own}
    style={mesh ? { backgroundColor: getMeshColor(meshId, color).hex } : undefined} />;
}

export const RelayRow = memo(function RelayRow(props: RelayRowProps) {
  const { entry, named, startsRun } = props;
  const icon = iconOf(entry);
  const resolvable = entry.category === 'needs_you' || entry.category === 'blocked';
  return <article data-testid={`relay-row-${entry.message.id}`} data-category={entry.category} data-continued={!named || undefined} data-run-start={startsRun || undefined}
    data-resolved={(resolvable && entry.resolvedAt !== undefined) || undefined}
    className={`group/row relative grid grid-cols-[auto_3px_minmax(0,1fr)_auto] gap-x-3 px-1 text-label ${startsRun ? 'mt-2' : ''} ${icon === 'waiting' ? 'bg-accent-amber/10' : 'hover:bg-bg-card/60'}`}>
    <span className="flex h-6 items-center"><Time at={entry.message.at} /></span>
    <Rail entry={entry} />
    <div className="grid min-w-0 gap-x-4 @4xl/relay:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
      {named ? <div className="min-w-0 self-start">{sourceOf(entry)}</div> : <span className="sr-only">Same source as above</span>}
      <div className="flex min-w-0 gap-2 self-start @4xl/relay:col-start-2">
        <span className="flex h-6 shrink-0 items-center"><RelayIcon kind={icon} /></span>
        <div className="min-w-0 max-w-[110ch] flex-1 py-[2px] leading-5">{contentOf(props)}</div>
      </div>
    </div>
    <ReplyButton entry={entry} />
  </article>;
});
