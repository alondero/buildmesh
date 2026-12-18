import { useEffect, useState } from 'react';
import { useProbeContext } from '../../hooks/useProbeContext';
import { useMeshOverlapReport } from '../../hooks/useMeshOverlapReport';
import { readMeshOverlap } from '../../lib/probePathReads';
import { getMeshOverlapPairConflict } from '../../lib/tauri/git';
import { fileNodeNames, nodeStatusLabel, pairNodeNames } from '../../lib/meshOverlap';
import { formatError } from '../../lib/errorUtils';
import type { MeshOverlapReport } from '../../types/generated/MeshOverlapReport';
import type { OverlapPair } from '../../types/generated/OverlapPair';
import type { OverlapPairConflict } from '../../types/generated/OverlapPairConflict';
import { EmptyState, ErrorState, LoadingState, RefreshControl } from '../shared/Spinner';
import { ProbeTabBody } from './ProbeTabBody';
import { ProbeToolbar } from './ProbeToolbar';
import { ProbeSection } from './ProbeSection';

export const loadMeshOverlap = readMeshOverlap;

type PairConflictState =
  | { status: 'loading' }
  | { status: 'done'; result: OverlapPairConflict }
  | { status: 'error'; error: string };

function pairKey(meshId: number, pair: OverlapPair): string {
  return `${meshId}:${pair.node_a_id}:${pair.node_b_id}`;
}

export function MeshOverlapsTab() {
  const { activeMeshId, activeMeshPath } = useProbeContext();
  const { report, loading, error, refresh } = useMeshOverlapReport(activeMeshId, activeMeshPath);
  const [pairStates, setPairStates] = useState<Record<string, PairConflictState>>({});

  useEffect(() => {
    setPairStates({});
  }, [activeMeshId, report]);

  if (activeMeshId === null) {
    return (
      <div className="p-4" data-testid="mesh-overlaps">
        <EmptyState label="No mesh selected" hint="Select a mesh to compare the work of its agents." />
      </div>
    );
  }

  const checkPair = async (pair: OverlapPair) => {
    const key = pairKey(activeMeshId, pair);
    setPairStates(previous => ({ ...previous, [key]: { status: 'loading' } }));
    try {
      const result = await getMeshOverlapPairConflict(
        activeMeshId,
        pair.node_a_id,
        pair.node_b_id,
      );
      setPairStates(previous => ({ ...previous, [key]: { status: 'done', result } }));
    } catch (cause) {
      setPairStates(previous => ({
        ...previous,
        [key]: { status: 'error', error: formatError(cause) },
      }));
    }
  };

  const truncatedNodes = report?.nodes.filter(node => node.window_truncated) ?? [];

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0" data-testid="mesh-overlaps">
      <ProbeToolbar>
        <RefreshControl
          onRefresh={refresh}
          isRefreshing={loading && report !== null}
          label="Refresh"
          ariaLabel="Refresh overlaps"
        />
        {report && (
          <span className="text-micro text-text-muted">
            {report.files.length} overlapping {report.files.length === 1 ? 'file' : 'files'}
          </span>
        )}
      </ProbeToolbar>
      {error !== null && report !== null && (
        <div role="alert" className="px-3 py-1 text-meta text-status-error shrink-0 break-words">
          <span className="font-semibold">Update failed:</span> {formatError(error)} — showing the last reading
        </div>
      )}
      <ProbeTabBody className="space-y-3">
        {report === null ? (
          loading ? (
            <LoadingState label="Comparing agent changes…" />
          ) : error !== null ? (
            <ErrorState title="Failed to read overlaps" detail={formatError(error)} />
          ) : (
            <EmptyState
              label="Overlap report unavailable"
              hint="The Mesh overlap report could not be read."
            />
          )
        ) : report.nodes.length === 0 ? (
          <EmptyState
            label="No active agents in this Mesh"
            hint="Spawn agents to compare their changed files and bases before landing."
          />
        ) : (
          <>
            {!report.base_ref_available && (
              <p role="status" data-testid="overlap-base-unavailable"
                className="rounded-md border border-status-warning/40 bg-status-warning/10 px-2 py-1.5 text-meta text-text-secondary break-words">
                Base Ref {report.base_ref} could not be resolved, so stale-base and base-conflict checks are unavailable.
              </p>
            )}
            {truncatedNodes.length > 0 && (
              <p role="status" data-testid="overlap-window-notice"
                className="rounded-md border border-status-warning/40 bg-status-warning/10 px-2 py-1.5 text-meta text-text-secondary break-words">
                {truncatedNodes.length === 1 ? 'One agent has' : `${truncatedNodes.length} agents have`} more than
                1,000 changed files. Each list shows the first 1,000 files in review order, so overlaps may be incomplete.
              </p>
            )}
            <OverlapFilesSection report={report} />
            <AgentStatusSection report={report} />
            <PairConflictSection
              report={report}
              meshId={activeMeshId}
              pairStates={pairStates}
              onCheck={checkPair}
            />
          </>
        )}
      </ProbeTabBody>
    </div>
  );
}

function OverlapFilesSection({ report }: { report: MeshOverlapReport }) {
  return (
    <ProbeSection
      title="Overlapping files"
      description="Files in the Node Change Set of more than one active agent in this Mesh."
      testId="overlap-files-section"
    >
      {report.files.length === 0 ? (
        <p className="text-meta text-text-secondary break-words">
          No shared changed files across active agents.
        </p>
      ) : (
        <ul className="space-y-1.5">
          {report.files.map(file => (
            <li key={file.path} data-testid={`overlap-file-${file.path}`}
              className="rounded-md border border-border-subtle p-2 space-y-1">
              <code className="block break-all text-label text-text-primary">{file.path}</code>
              <p className="text-meta text-text-secondary break-words">
                {fileNodeNames(report, file).join(', ')}
              </p>
            </li>
          ))}
        </ul>
      )}
    </ProbeSection>
  );
}

function AgentStatusSection({ report }: { report: MeshOverlapReport }) {
  return (
    <ProbeSection
      title="Agent status"
      description={`Each agent's branch against the Mesh's current Base Ref (${report.base_ref}).`}
      testId="overlap-agent-status-section"
    >
      <ul className="space-y-2">
        {report.nodes.map(node => (
          <li key={node.node_id} data-testid={`overlap-node-${node.node_id}`}
            data-overlaps={node.overlaps} data-stale-base={node.stale_base}
            data-conflicts-with-base={node.conflicts_with_base}
            className="rounded-md border border-border-subtle p-2 space-y-1">
            <p className="break-words text-label font-medium text-text-primary">{node.node_name}</p>
            <p className="break-words text-meta text-text-muted">{nodeStatusLabel(node)}</p>
            <StatusBadges node={node} baseRef={report.base_ref} />
          </li>
        ))}
      </ul>
    </ProbeSection>
  );
}

function StatusBadges({
  node,
  baseRef,
}: {
  node: MeshOverlapReport['nodes'][number];
  baseRef: string;
}) {
  if (node.error) return null;
  const badges: string[] = [];
  if (node.overlaps) badges.push('Overlaps another agent');
  if (node.stale_base) {
    badges.push(
      `Stale base: ${node.base_commits_behind} ${node.base_commits_behind === 1 ? 'commit' : 'commits'} behind`,
    );
  }
  if (node.conflicts_with_base) badges.push(`Conflicts with ${baseRef}`);
  if (badges.length === 0) {
    return <p className="text-meta text-text-muted break-words">No overlap or base risk</p>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {badges.map(badge => (
        <span key={badge}
          className="rounded-md border border-status-warning/40 bg-status-warning/10 px-1.5 py-0.5 text-micro text-text-primary break-words">
          {badge}
        </span>
      ))}
    </div>
  );
}

function PairConflictSection({
  report,
  meshId,
  pairStates,
  onCheck,
}: {
  report: MeshOverlapReport;
  meshId: number;
  pairStates: Record<string, PairConflictState>;
  onCheck: (pair: OverlapPair) => Promise<void>;
}) {
  return (
    <ProbeSection
      title="Pair conflicts"
      description="Run an in-memory merge of two overlapping agents' branches and uncommitted changes. Nothing is written to either worktree."
      testId="overlap-pairs-section"
    >
      {report.pairs.length === 0 ? (
        <p className="text-meta text-text-secondary break-words">
          No overlapping agent pairs to compare.
        </p>
      ) : (
        <ul className="space-y-2">
          {report.pairs.map(pair => {
            const [nameA, nameB] = pairNodeNames(report, pair);
            const key = pairKey(meshId, pair);
            const state = pairStates[key];
            const pathCount = pair.shared_paths.length;
            return (
              <li key={key} data-testid={`overlap-pair-${pair.node_a_id}-${pair.node_b_id}`}
                className="rounded-md border border-border-subtle p-2 space-y-1.5">
                <p className="break-words text-label font-medium text-text-primary">
                  {nameA} ↔ {nameB}
                </p>
                <p className="break-words text-meta text-text-muted">
                  Shared {pathCount === 1 ? 'file' : 'files'}: {pair.shared_paths.join(', ')}
                </p>
                <button
                  type="button"
                  onClick={() => void onCheck(pair)}
                  disabled={state?.status === 'loading'}
                  className="min-h-[24px] rounded-md border border-border-default px-2 text-label text-text-primary hover:bg-bg-card-hover disabled:opacity-50"
                >
                  {state?.status === 'loading' ? 'Checking…' : 'Check conflict'}
                </button>
                {state?.status === 'done' && (
                  <p role="status" data-testid={`overlap-pair-result-${pair.node_a_id}-${pair.node_b_id}`}
                    className={`break-words text-meta ${state.result.conflicts ? 'text-status-error' : 'text-text-secondary'}`}>
                    {state.result.conflicts
                      ? `Conflict on ${state.result.conflicting_paths.join(', ')}`
                      : 'Merges cleanly (no conflicts)'}
                  </p>
                )}
                {state?.status === 'error' && (
                  <p role="alert" className="break-words text-meta text-status-error">
                    Conflict check failed: {state.error}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </ProbeSection>
  );
}
