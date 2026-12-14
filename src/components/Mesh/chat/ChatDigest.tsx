import type { ReactNode } from 'react';
import { describeSpan, type ChatDigest as Digest } from '../../../lib/meshChatDigest';
import type { RoomMessage } from '../../../stores/meshRoomStore';
import { SafeLink } from '../../shared/SafeLink';

export type DigestRange = 'away' | 'hour' | 'today' | 'day';

export const DIGEST_RANGE_LABEL: Record<DigestRange, string> = {
  away: 'Since you left', hour: 'Last hour', today: 'Today', day: 'Last 24 hours',
};

interface ChatDigestProps {
  digest: Digest;
  range: DigestRange;
  ranges: DigestRange[];
  now: number;
  authorName: (message: RoomMessage) => string;
  onRange: (range: DigestRange) => void;
  onShowQuestions: () => void;
  onClose: () => void;
}

function Section({ label, count, tone, children }: { label: string; count: number; tone?: string; children: ReactNode }) {
  return <section className="min-w-0">
    <h4 className="flex items-baseline gap-1.5 text-micro font-semibold uppercase tracking-wide text-text-muted">
      <span className={`text-label font-semibold normal-case tabular-nums ${tone ?? 'text-text-primary'}`}>{count}</span>{label}
    </h4>
    <ul className="mt-1 space-y-px">{children}</ul>
  </section>;
}

function PullRequestRow({ message, author }: { message: RoomMessage; author: string }) {
  const pr = message.pr!;
  return <li className="flex min-w-0 items-baseline gap-2 text-meta">
    <SafeLink url={pr.url} title={pr.title} className="min-w-0 truncate text-text-primary underline decoration-border-strong underline-offset-2 hover:decoration-text-secondary">
      <span className="tabular-nums text-text-secondary">#{pr.number}</span> {pr.title}
    </SafeLink>
    <span className="shrink-0 text-micro text-text-muted">{author}</span>
  </li>;
}

export function ChatDigest({ digest, range, ranges, now, authorName, onRange, onShowQuestions, onClose }: ChatDigestProps) {
  const circuitRuns = digest.circuits.completed + digest.circuits.failed + digest.circuits.cancelled;
  const title = range === 'away' ? `While you were away · ${describeSpan(now - digest.since)}` : DIGEST_RANGE_LABEL[range];
  return <section aria-label="Catch up" data-testid="mesh-chat-digest" className="shrink-0 border-b border-border-subtle bg-bg-surface px-5 py-3">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h3 className="text-label font-semibold text-text-primary">{title}</h3>
      <div role="group" aria-label="Recap range" className="flex items-center gap-1">
        {ranges.map(option => <button key={option} type="button" aria-pressed={option === range} onClick={() => onRange(option)}
          className={`min-h-6 rounded-md px-2 text-micro font-medium ${option === range ? 'bg-bg-card-hover text-text-primary' : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`}>
          {DIGEST_RANGE_LABEL[option]}
        </button>)}
      </div>
      <button type="button" aria-label="Close recap" title="Close recap" onClick={onClose}
        className="ml-auto grid h-6 w-6 place-items-center rounded-md text-text-secondary hover:bg-bg-card-hover hover:text-text-primary">
        <svg aria-hidden width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>
    </div>
    {digest.empty
      ? <p className="mt-2 text-meta text-text-secondary">Nothing new in this window.</p>
      : <div className="mt-2 grid max-h-[32vh] gap-x-6 gap-y-2 overflow-y-auto @2xl/chat:grid-cols-2 @5xl/chat:grid-cols-3">
        {digest.merged.length > 0 && <Section label={digest.merged.length === 1 ? 'pull request merged' : 'pull requests merged'} count={digest.merged.length} tone="text-status-success-strong">
          {digest.merged.map(m => <PullRequestRow key={m.id} message={m} author={authorName(m)} />)}
        </Section>}
        {digest.opened.length > 0 && <Section label={digest.opened.length === 1 ? 'pull request open' : 'pull requests open'} count={digest.opened.length}>
          {digest.opened.map(m => <PullRequestRow key={m.id} message={m} author={authorName(m)} />)}
        </Section>}
        {digest.questions.length > 0 && <Section label={digest.questions.length === 1 ? 'question asked' : 'questions asked'} count={digest.questions.length} tone="text-status-warning-strong">
          {digest.questions.map(m => <li key={m.id} className="flex min-w-0 items-baseline gap-2 text-meta">
            <span className="shrink-0 font-medium text-text-primary">{authorName(m)}</span>
            <span className="min-w-0 truncate text-text-secondary">{m.text.split('\n')[0]}</span>
          </li>)}
          <li><button type="button" onClick={onShowQuestions} className="min-h-6 text-meta text-text-primary underline decoration-border-strong underline-offset-2 hover:decoration-text-secondary">See who is waiting now</button></li>
        </Section>}
        {digest.finished.length > 0 && <Section label={digest.finished.length === 1 ? 'node finished' : 'nodes finished'} count={digest.finished.length}>
          <li className="text-meta text-text-secondary">{digest.finished.map(authorName).join(', ')}</li>
        </Section>}
        {digest.failed.length > 0 && <Section label={digest.failed.length === 1 ? 'node failed' : 'nodes failed'} count={digest.failed.length} tone="text-status-error">
          <li className="text-meta text-text-secondary">{digest.failed.map(authorName).join(', ')}</li>
        </Section>}
        {circuitRuns > 0 && <Section label={circuitRuns === 1 ? 'circuit run finished' : 'circuit runs finished'} count={circuitRuns}>
          <li className="text-meta text-text-secondary">
            {[digest.circuits.completed && `${digest.circuits.completed} succeeded`, digest.circuits.failed && `${digest.circuits.failed} failed`,
              digest.circuits.cancelled && `${digest.circuits.cancelled} cancelled`].filter(Boolean).join(' · ')}
          </li>
        </Section>}
        {digest.updates > 0 && <Section label={digest.updates === 1 ? 'update from the team' : 'updates from the team'} count={digest.updates}>{null}</Section>}
      </div>}
  </section>;
}
