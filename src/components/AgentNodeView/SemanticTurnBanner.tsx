import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import type { SemanticTurnPayload } from '../../types/generated/SemanticTurnPayload';
import { diffNodeCountsAgainstBase } from '../../lib/tauri';

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

interface SemanticTurnBannerProps {
  turn: SemanticTurnPayload;
  isActive: boolean;
  onResolve: (data: string) => void | Promise<void>;
  onFinish: () => void | Promise<void>;
}

export function SemanticTurnBanner({ turn, isActive, onResolve, onFinish }: SemanticTurnBannerProps) {
  const [diffCounts, setDiffCounts] = useState<{
    additions: number;
    deletions: number;
    largeFiles: number;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const detailsId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const requestKey = `${turn.node_id}:${turn.kind}:${turn.description}`;
  const [expandedRequestKey, setExpandedRequestKey] = useState<string | null>(null);
  const expanded = expandedRequestKey === requestKey;
  const toggleDetails = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setExpandedRequestKey((current) => (current === requestKey ? null : requestKey));
  };

  useEffect(() => {
    if (turn.kind !== 'turn_finished') {
      setDiffCounts(null);
      return;
    }
    const controller = new AbortController();
    void diffNodeCountsAgainstBase(turn.node_id, controller.signal)
      .then((counts) => {
        if (controller.signal.aborted) return;
        setDiffCounts({
          additions: counts.additions,
          deletions: counts.deletions,
          largeFiles: counts.large_files ?? 0,
        });
      })
      .catch(() => {
        // Diff stats are enrichment; the action remains usable when the repo
        // is unavailable or the node has already been removed.
      });
    return () => controller.abort();
  }, [turn.kind, turn.node_id]);

  const submit = (data: string | null) => {
    if (submitting) return;
    setSubmitting(true);
    void (async () => {
      try {
        await (data === null ? onFinish() : onResolve(data));
      } finally {
        setSubmitting(false);
      }
    })().catch((error) => {
      console.error('[SemanticTurnBanner] resolution failed:', error);
    });
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && expanded && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      setExpandedRequestKey(null);
      toggleRef.current?.focus();
      return;
    }
    if (!isActive || submitting || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
    if ((event.target as HTMLElement).tagName === 'BUTTON' && event.key === 'Enter') return;
      const key = event.key.toLowerCase();
      let data: string | null = null;
      if (key === 'enter') data = turn.kind === 'turn_finished' ? null : 'y\r';
      if (turn.kind !== 'turn_finished' && key === 'y') data = 'y\r';
      if (turn.kind !== 'turn_finished' && key === 'n') data = 'n\r';
      if (data === null && key !== 'enter') return;

      event.preventDefault();
      event.stopPropagation();
      submit(data);
  };

  const isFinished = turn.kind === 'turn_finished';
  const approveLabel = turn.kind === 'command_confirmation' ? 'Approve (Y)' : 'Allow (Y)';
  const rejectLabel = turn.kind === 'command_confirmation' ? 'Deny (N)' : 'Reject (N)';
  const countsSuffix = diffCounts
    ? ` (+${diffCounts.additions} -${diffCounts.deletions}${
        diffCounts.largeFiles > 0
          ? `; ${diffCounts.largeFiles} large file${diffCounts.largeFiles === 1 ? '' : 's'} excluded`
          : ''
      })`
    : '';
  const hasDescription = turn.description.trim().length > 0;
  const detailText = hasDescription
    ? `${turn.description}${countsSuffix}`
    : `No further details were provided.${countsSuffix}`;
  const detailNote = hasDescription
    ? isFinished
      ? 'This is the full text provided for this summary. Check the terminal for additional context before continuing.'
      : 'This is the full text provided for this request. Check the terminal for additional context before deciding.'
    : isFinished
      ? 'Check the terminal for additional context before continuing.'
      : 'Check the terminal for additional context before deciding.';
  return (
    <div
      role="status"
      data-semantic-turn-banner
      tabIndex={0}
      onKeyDown={handleKeyDown}
      aria-live="polite"
      className="flex shrink-0 flex-col border-b border-accent-amber/35 bg-accent-amber/15 text-micro text-text-primary"
    >
      <div className="flex min-h-9 items-center gap-2 px-2 py-0.5">
        <span className="min-w-0 flex-1 truncate font-medium" title={turn.description}>
          {turn.description}{countsSuffix}
        </span>
        <button
          ref={toggleRef}
          type="button"
          onClick={toggleDetails}
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          aria-label={expanded ? 'Hide full details' : 'Show full details'}
          title={expanded ? 'Hide full details' : 'Show full details'}
          className="flex h-[24px] min-h-[24px] w-[24px] min-w-[24px] shrink-0 items-center justify-center rounded-sm border border-accent-amber/50 bg-bg-card text-text-secondary hover:bg-accent-amber/15 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-accent-cyan"
        >
          <ChevronDownIcon className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        </button>
        <div className="flex shrink-0 items-center gap-1">
          {isFinished ? (
            <button
              type="button"
              onClick={() => submit(null)}
              disabled={submitting}
              className="min-h-6 rounded-sm border border-accent-amber/50 bg-bg-card px-2 py-1 font-semibold text-accent-amber hover:bg-accent-amber/15 focus-visible:outline-2 focus-visible:outline-accent-cyan"
            >
              Continue (Enter)
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => submit('y\r')}
                disabled={submitting}
                className="min-h-6 rounded-sm border border-accent-green/50 bg-bg-card px-2 py-1 font-semibold text-accent-green hover:bg-accent-green/10 focus-visible:outline-2 focus-visible:outline-accent-cyan"
              >
                {approveLabel}
              </button>
              <button
                type="button"
                onClick={() => submit('n\r')}
                disabled={submitting}
                className="min-h-6 rounded-sm border border-status-error/50 bg-bg-card px-2 py-1 font-semibold text-status-error hover:bg-status-error-bg focus-visible:outline-2 focus-visible:outline-accent-cyan"
              >
                {rejectLabel}
              </button>
            </>
          )}
        </div>
      </div>
      {expanded && (
        <div id={detailsId} className="min-w-0 px-2 pb-2">
          <div tabIndex={0} className="max-h-60 overflow-y-auto overflow-x-hidden">
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-medium text-text-primary">
              {detailText}
            </p>
            <p className="mt-1 break-words text-text-secondary">{detailNote}</p>
          </div>
        </div>
      )}
    </div>
  );
}
