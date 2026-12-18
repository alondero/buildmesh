import { useMemo } from 'react';
import { focusAgentNode } from '../../../lib/focusAgentNode';
import { getNodeStatusConfig, nodeInputRequest } from '../../../lib/status';
import { shortAge } from '../../../lib/meshChatDigest';
import {
  COMPANION_MEMBER_KEY, memberReadKey, memberUnreadCount, messageEvent,
  type RoomMessage, type RoomPullRequest,
} from '../../../stores/meshRoomStore';
import { StatusGlyphCore } from '../../shared/NodeStatusGlyph';
import { SafeLink } from '../../shared/SafeLink';
import type { AgentNode } from '../../../types/generated/AgentNode';

export type ChatView =
  | { kind: 'all' }
  | { kind: 'attention' }
  | { kind: 'prs' }
  | { kind: 'companion' }
  | { kind: 'node'; nodeId: number };

const STATUS_RANK: Record<string, number> = { awaiting_input: 0, error: 1, lost: 1, running: 2, spawning: 2, pending: 2 };

export function sortRoster(members: AgentNode[]): AgentNode[] {
  return [...members].sort((a, b) =>
    (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3) || a.position - b.position || a.id - b.id);
}

export function rosterLine(node: AgentNode, latest: RoomMessage | undefined): string {
  const request = nodeInputRequest(node);
  if (request?.message) return request.message;
  const firstLine = latest?.text.split('\n').find(line => line.trim())?.trim();
  if (firstLine && messageEvent(latest!) !== 'status') return firstLine.replace(/^#+\s*/, '').replace(/[*_`]/g, '');
  return getNodeStatusConfig(node).label;
}

interface ChatRosterProps {
  members: AgentNode[];
  messages: RoomMessage[];
  openPrs: Record<number, RoomPullRequest | null>;
  view: ChatView;
  onSelect: (view: ChatView) => void;
  companionLine: string;
  companionBusy: boolean;
  now: number;
  readAt: number | undefined;
  memberReadAt: Record<string, number> | undefined;
}

const rowBase = 'flex min-h-8 w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-bg-card-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan';

function UnreadBadge({ count, testId }: { count: number; testId: string }) {
  if (count === 0) return null;
  return <span data-testid={testId} title={`${count} unread message${count === 1 ? '' : 's'}`}
    className="shrink-0 rounded-pill bg-text-primary px-1.5 text-micro font-bold leading-[16px] tabular-nums text-bg-base">
    {count > 9 ? '9+' : count}
  </span>;
}

export function ChatRoster({
  members, messages, openPrs, view, onSelect, companionLine, companionBusy, now, readAt, memberReadAt,
}: ChatRosterProps) {
  const sorted = useMemo(() => sortRoster(members), [members]);
  const latestByNode = useMemo(() => {
    const latest = new Map<number, RoomMessage>();
    const lastAt = new Map<number, number>();
    for (const message of messages) {
      if (message.nodeId === undefined || message.kind !== 'node') continue;
      lastAt.set(message.nodeId, message.at);
      const event = messageEvent(message);
      if (event === 'status' || event === 'pr') continue;
      latest.set(message.nodeId, message);
    }
    return { latest, lastAt };
  }, [messages]);
  const companionSelected = view.kind === 'companion';
  const companionUnread = memberUnreadCount(messages, memberReadAt?.[COMPANION_MEMBER_KEY] ?? readAt,
    message => message.kind === 'assistant');

  return <aside aria-label="Mesh team" className="hidden w-[272px] shrink-0 flex-col border-l border-border-subtle bg-bg-surface @4xl/chat:flex">
    <h3 className="shrink-0 px-4 pb-1 pt-3 text-micro font-semibold uppercase tracking-wide text-text-muted">Team</h3>
    <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
      <li>
        <button type="button" aria-label={companionUnread > 0 ? `Conversation with Companion, ${companionUnread} unread` : 'Conversation with Companion'}
          aria-pressed={companionSelected}
          onClick={() => onSelect(companionSelected ? { kind: 'all' } : { kind: 'companion' })}
          className={`${rowBase} ${companionSelected ? 'bg-bg-card' : ''}`}>
          <span aria-hidden className={`grid h-5 w-5 shrink-0 place-items-center text-label text-accent-violet-strong ${companionBusy ? 'animate-pulse' : ''}`}>✦</span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-label font-medium text-text-primary">Companion</span>
              <UnreadBadge count={companionUnread} testId="chat-roster-unread-companion" />
            </span>
            <span className="block truncate text-meta text-text-secondary">{companionLine}</span>
          </span>
        </button>
      </li>
      {sorted.map(node => {
        const status = getNodeStatusConfig(node);
        const selected = view.kind === 'node' && view.nodeId === node.id;
        const waiting = node.status === 'awaiting_input';
        const lastAt = latestByNode.lastAt.get(node.id);
        const pr = openPrs[node.id];
        const terminal = node.provider === 'terminal';
        const unread = memberUnreadCount(messages, memberReadAt?.[memberReadKey(node.id)] ?? readAt,
          message => message.nodeId === node.id);
        if (terminal) {
          return <li key={node.id} data-testid={`chat-roster-node-${node.id}`} className={`group/row relative rounded-md ${selected ? 'bg-bg-card' : ''}`}>
            <div title={`${node.name} — ${status.title}. Terminal nodes cannot receive messages.`}
              className="flex min-h-8 w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 pr-8 text-left">
              <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5 shrink-0 opacity-70"><StatusGlyphCore shape={status.glyph} className={status.color} /></svg>
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate text-label font-medium text-text-muted">{node.name}</span>
                  {lastAt !== undefined && <span className="shrink-0 text-micro tabular-nums text-text-muted">{shortAge(lastAt, now)}</span>}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-meta text-text-muted">
                  <span className="shrink-0 rounded-md border border-border-subtle px-1 text-micro">Terminal</span>
                  <span className="sr-only">, cannot receive messages.</span>
                  <span className="min-w-0 truncate">{rosterLine(node, latestByNode.latest.get(node.id))}</span>
                </span>
              </span>
            </div>
            <button type="button" aria-label={`Open ${node.name} terminal`} title="Open terminal"
              onClick={() => { focusAgentNode(node.id); }}
              className="absolute right-1 top-1 grid h-6 w-6 place-items-center rounded-md text-text-secondary opacity-0 hover:bg-bg-overlay hover:text-text-primary focus-visible:opacity-100 group-hover/row:opacity-100">
              <svg aria-hidden width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m5 8 4 4-4 4M12 16h7" /></svg>
            </button>
            {pr && <div className="pb-1.5 pl-9 pr-2">
              <SafeLink url={pr.url} title={pr.title}
                className="inline-flex min-h-6 max-w-full items-center gap-1 rounded-md border border-border-default px-1.5 text-micro font-medium text-text-secondary hover:border-border-strong hover:text-text-primary">
                <span className="shrink-0">PR #{pr.number}{pr.draft ? ' · draft' : ''}</span>
              </SafeLink>
            </div>}
          </li>;
        }
        return <li key={node.id} data-testid={`chat-roster-node-${node.id}`} className={`group/row relative rounded-md ${selected ? 'bg-bg-card' : ''}`}>
          <button type="button" aria-label={unread > 0 ? `Conversation with ${node.name}, ${unread} unread` : `Conversation with ${node.name}`}
            aria-pressed={selected}
            title={`${node.name} — ${status.title}`}
            onClick={() => onSelect(selected ? { kind: 'all' } : { kind: 'node', nodeId: node.id })}
            className={`${rowBase} pr-8`}>
            <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5 shrink-0"><StatusGlyphCore shape={status.glyph} className={status.color} /></svg>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-label font-medium text-text-primary">{node.name}</span>
                <UnreadBadge count={unread} testId={`chat-roster-unread-${node.id}`} />
                {lastAt !== undefined && <span className="shrink-0 text-micro tabular-nums text-text-muted">{shortAge(lastAt, now)}</span>}
              </span>
              <span className={`block truncate text-meta ${waiting ? 'text-status-warning-strong' : 'text-text-secondary'}`}>{rosterLine(node, latestByNode.latest.get(node.id))}</span>
            </span>
          </button>
          <button type="button" aria-label={`Open ${node.name} terminal`} title="Open terminal"
            onClick={() => { focusAgentNode(node.id); }}
            className="absolute right-1 top-1 grid h-6 w-6 place-items-center rounded-md text-text-secondary opacity-0 hover:bg-bg-overlay hover:text-text-primary focus-visible:opacity-100 group-hover/row:opacity-100">
            <svg aria-hidden width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m5 8 4 4-4 4M12 16h7" /></svg>
          </button>
          {pr && <div className="pb-1.5 pl-9 pr-2">
            <SafeLink url={pr.url} title={pr.title}
              className="inline-flex min-h-6 max-w-full items-center gap-1 rounded-md border border-border-default px-1.5 text-micro font-medium text-text-secondary hover:border-border-strong hover:text-text-primary">
              <span className="shrink-0">PR #{pr.number}{pr.draft ? ' · draft' : ''}</span>
            </SafeLink>
          </div>}
        </li>;
      })}
      {!members.length && <li className="px-2 py-3 text-meta text-text-secondary">No nodes yet. Spawn one from the sidebar and it will report here.</li>}
    </ul>
  </aside>;
}
