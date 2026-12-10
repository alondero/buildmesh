import { useEffect, useRef, useState } from 'react';
import { getMeshTokenUse } from '../../lib/tauri/app';
import { useProbeContext } from '../../hooks/useProbeContext';
import { useProbeResource, type ProbeLoadContext, type ProbeLoader } from '../../lib/probeResource';
import {
  DEFAULT_TOKEN_USE_PERIOD,
  TOKEN_USE_NOTE,
  TOKEN_USE_PERIODS,
  contextLabel,
  counterHarnessLabel,
  formatTokenCount,
  formatTokenCountExact,
  nodeDisplayName,
  requestsLabel,
  subagentLabel,
  tokenBreakdown,
  unavailableReason,
  type TokenUsePeriodId,
} from '../../lib/tokenUse';
import type {
  MeshTokenUseReport,
  NodeTokenUse,
  ObservedTokenCounts,
} from '../../types/generated/ObservedTokenUse';
import { EmptyState, ErrorState, LoadingState } from '../shared/Spinner';
import { ProbeTabBody } from './ProbeTabBody';
import { ProbeToolbar } from './ProbeToolbar';
import { ProbeFilterSegments } from './ProbeChoiceStrip';

const POLL_MS = 30_000;

const loaders = new Map<number, ProbeLoader<MeshTokenUseReport | null>>();
function loaderFor(periodDays: number): ProbeLoader<MeshTokenUseReport | null> {
  let loader = loaders.get(periodDays);
  if (!loader) {
    loader = ({ meshId }) => (meshId === null ? Promise.resolve(null) : getMeshTokenUse(meshId, periodDays));
    loaders.set(periodDays, loader);
  }
  return loader;
}

export function loadTokenUse(context: ProbeLoadContext, signal: AbortSignal) {
  return loaderFor(Number(DEFAULT_TOKEN_USE_PERIOD))(context, signal);
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

export function TokenUseTab() {
  const { activeMeshId } = useProbeContext();
  const [period, setPeriod] = useState<TokenUsePeriodId>(DEFAULT_TOKEN_USE_PERIOD);
  const visible = useDocumentVisible();
  const resource = useProbeResource(
    loaderFor(Number(period)),
    { meshId: activeMeshId },
    `mesh:${activeMeshId}:${period}`,
    { pollIntervalMs: visible ? POLL_MS : undefined },
  );
  const last = useRef<{ key: string; report: MeshTokenUseReport } | null>(null);
  const key = `${activeMeshId}:${period}`;
  if (resource.state.data) last.current = { key, report: resource.state.data };
  const report = resource.state.data ?? (last.current?.key === key ? last.current.report : null);

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0" data-testid="token-use">
      <ProbeToolbar>
        <ProbeFilterSegments label="Period" items={TOKEN_USE_PERIODS} value={period} onChange={setPeriod} />
      </ProbeToolbar>
      {resource.state.error !== null && report !== null && (
        <div role="alert" className="px-3 py-1 text-meta text-status-error shrink-0 break-words">
          <span className="font-semibold">Update failed:</span> {resource.state.error} — showing the last reading
        </div>
      )}
      <ProbeTabBody className="space-y-4">
        {report === null ? (
          resource.state.error !== null ? (
            <ErrorState title="Failed to read token use" detail={resource.state.error} />
          ) : (
            <LoadingState label="Reading transcripts…" />
          )
        ) : report.nodes.length === 0 ? (
          <EmptyState label="No agents in this Mesh yet." hint={TOKEN_USE_NOTE} />
        ) : (
          <>
            <MeshSummary report={report} />
            <NodeList nodes={report.nodes} />
          </>
        )}
      </ProbeTabBody>
    </div>
  );
}

function Breakdown({ counts, testId }: { counts: ObservedTokenCounts; testId: string }) {
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-meta" data-testid={testId}>
      {tokenBreakdown(counts).map(item => (
        <div key={item.id} className="flex min-w-0 justify-between gap-2">
          <dt className="text-text-muted">{item.label}</dt>
          <dd className="tabular-nums text-text-secondary" title={formatTokenCountExact(item.value)}>
            {formatTokenCount(item.value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function MeshSummary({ report }: { report: MeshTokenUseReport }) {
  const unavailable = report.nodes.filter(node => node.availability !== 'observed').length;
  const subagents = subagentLabel(report);
  return (
    <section aria-label="Mesh token use" className="rounded-md bg-bg-card p-3 space-y-2" data-testid="token-use-mesh">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <p className="text-base font-semibold text-text-primary tabular-nums"
          title={`${formatTokenCountExact(report.totals.total_tokens)} tokens`}>
          {formatTokenCount(report.totals.total_tokens)} tokens
        </p>
        <span className="text-meta text-text-muted">{requestsLabel(report.totals.requests)}</span>
      </div>
      <Breakdown counts={report.totals} testId="token-use-mesh-breakdown" />
      {subagents && <p className="text-meta text-text-secondary">{subagents}</p>}
      <p className="text-micro text-text-muted break-words">{TOKEN_USE_NOTE}</p>
      {unavailable > 0 && (
        <p className="text-micro text-text-muted break-words" data-testid="token-use-unavailable-count">
          {unavailable === 1 ? '1 agent has' : `${unavailable} agents have`} no token figures to show and {unavailable === 1 ? 'is' : 'are'} not in the total.
        </p>
      )}
    </section>
  );
}

function NodeList({ nodes }: { nodes: NodeTokenUse[] }) {
  return (
    <section aria-label="Agents" className="space-y-2">
      <h3 className="text-micro uppercase tracking-wide text-text-muted">Agents</h3>
      <ul className="space-y-2">
        {nodes.map(node => <NodeRow key={node.node_id} node={node} />)}
      </ul>
    </section>
  );
}

function NodeRow({ node }: { node: NodeTokenUse }) {
  const name = nodeDisplayName(node);
  const reason = unavailableReason(node.availability);
  const harness = counterHarnessLabel(node.harness);
  const subagents = subagentLabel(node);
  return (
    <li className="rounded-md border border-border-subtle p-2 space-y-1"
      data-token-use-node={node.node_id} data-availability={node.availability}>
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <span className="truncate text-label font-medium text-text-primary" title={name}>{name}</span>
        {reason === null && (
          <span className="shrink-0 text-label tabular-nums text-text-primary"
            title={`${formatTokenCountExact(node.totals.total_tokens)} tokens`}>
            {formatTokenCount(node.totals.total_tokens)}
          </span>
        )}
      </div>
      {reason !== null ? (
        <p className="text-meta text-text-muted break-words">{reason}</p>
      ) : (
        <>
          <p className="text-meta text-text-muted break-words">
            {[harness, requestsLabel(node.totals.requests), node.sessions > 1 ? `${node.sessions} sessions` : null]
              .filter(Boolean).join(' · ')}
          </p>
          <Breakdown counts={node.totals} testId={`token-use-node-breakdown-${node.node_id}`} />
          {subagents && <p className="text-meta text-text-secondary">{subagents}</p>}
          {node.context && (
            <p className="text-meta text-text-secondary break-words" title={node.model ?? undefined}>
              Context {contextLabel(node.context)}
            </p>
          )}
        </>
      )}
    </li>
  );
}
