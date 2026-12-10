import { useEffect, useState } from 'react';
import { getNodeTokenUse } from '../../lib/tauri/app';
import {
  TOKEN_USE_NOTE,
  contextLabel,
  formatTokenCount,
  formatTokenCountExact,
  requestsLabel,
  subagentLabel,
  unavailableReason,
} from '../../lib/tokenUse';
import { formatError } from '../../lib/errorUtils';
import type { NodeTokenUseReport } from '../../types/generated/ObservedTokenUse';

const SUMMARY_PERIOD_DAYS = 7;

type SummaryState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ready'; report: NodeTokenUseReport };

export function NodeTokenUseSummary({ nodeId, onOpenMesh }: { nodeId: number; onOpenMesh?: () => void }) {
  const [state, setState] = useState<SummaryState>({ status: 'loading' });
  useEffect(() => {
    let current = true;
    setState({ status: 'loading' });
    getNodeTokenUse(nodeId, SUMMARY_PERIOD_DAYS).then(
      report => {
        if (!current) return;
        setState(report?.node ? { status: 'ready', report } : { status: 'error', error: 'No reading returned' });
      },
      error => { if (current) setState({ status: 'error', error: formatError(error) }); },
    );
    return () => { current = false; };
  }, [nodeId]);

  return (
    <div data-testid="node-token-use"
      className="mt-2 border-t border-border-subtle pt-2 text-text-muted">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-text-secondary">Token use · {SUMMARY_PERIOD_DAYS} days</span>
        {onOpenMesh && (
          <button type="button" onClick={onOpenMesh}
            className="shrink-0 text-micro text-text-secondary underline-offset-2 hover:text-text-primary hover:underline">
            Mesh
          </button>
        )}
      </div>
      <SummaryBody state={state} />
      <p className="mt-0.5 text-micro text-text-muted">{TOKEN_USE_NOTE}</p>
    </div>
  );
}

function SummaryBody({ state }: { state: SummaryState }) {
  if (state.status === 'loading') return <div className="mt-0.5">Reading transcripts…</div>;
  if (state.status === 'error') {
    return <div className="mt-0.5 truncate" title={state.error} data-availability="error">Token use unavailable</div>;
  }
  const { node } = state.report;
  const reason = unavailableReason(node.availability);
  if (reason !== null) {
    return <div className="mt-0.5 break-words" data-availability={node.availability}>{reason}</div>;
  }
  const subagents = subagentLabel(node);
  return (
    <div className="mt-0.5" data-availability={node.availability}>
      <div title={`${formatTokenCountExact(node.totals.total_tokens)} tokens`}>
        <span className="tabular-nums text-text-secondary">{formatTokenCount(node.totals.total_tokens)}</span> tokens
        {' · '}{requestsLabel(node.totals.requests)}
      </div>
      {subagents && <div>{subagents}</div>}
      {node.context && <div title={node.model ?? undefined}>Context {contextLabel(node.context)}</div>}
    </div>
  );
}
