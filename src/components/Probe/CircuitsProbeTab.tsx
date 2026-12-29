import { PROBE_TAB_DEFINITIONS } from '../../lib/probeContext';
import { useProbeResource, type ProbeLoadContext } from '../../lib/probeResource';
/**
 * CircuitsProbeTab — the Probe Panel's Autopilot Circuits tab
 * (spec #1205).
 *
 * Milestone-4 surface (issue #1209): authoring moved into the full-screen
 * React Flow canvas editor. "New Circuit" creates the canonical
 * server-side skeleton and immediately opens the editor over the center
 * workspace; every row gets an "Edit Flow" button. The tab itself keeps
 * the circuit list, enable toggle, Trigger Now, delete, and the per-
 * circuit run ledger.
 *
 * View contract (post activity/history split):
 * - Activity = actively-managed runs only (`running` + `paused`, the set
 *   `db::count_active_circuit_runs` counts against `circuit_run_capacity`).
 * - History = every terminal run (`completed` | `failed` | `cancelled`),
 *   attention-first, with search + attention-only filter.
 * - Queue = pending runs in worker-admission order, with top/bottom,
 *   drag-drop, keyboard reorder and bulk cancel.
 *
 * Live updates ride the backend's `circuit-run-updated` event so a run
 * visibly lands as Completed without a manual refresh; every user
 * action refetches anyway.
 *
 * Scroll ownership (issue #1468)
 * ------------------------------
 * ONE scroll owner: the `[data-testid=circuits-probe-body]` div. The tab
 * root is layout-only (`flex flex-col h-full min-h-0`), which keeps
 * `ProbePanel`'s outer `flex-1 overflow-y-auto` inert — its content is
 * exactly its own height, so it never gains a scrollbar of its own. The
 * View navigation sits OUTSIDE the scroller as a `shrink-0` sibling,
 * so it stays put while the ledger scrolls. This is the same shape the
 * shared `<ProbeTabBody>` primitive gives every other tab; Circuits
 * predates it and previously put `overflow-y-auto` on its own root,
 * stacking a second scroller inside the panel's.
 *
 * `overflow-x-hidden` is explicit, not decorative: `overflow-y-auto`
 * alone computes `overflow-x: auto` (CSS forbids one axis being `visible`
 * while the other scrolls), which is how a long diagnostic used to be
 * able to scroll the whole tab sideways.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '../../lib/tauri/eventListen';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { formatError } from '../../lib/errorUtils';
import { attentionCountLabel } from '../../lib/notifications';
import { subscribeCircuitRunUpdates } from '../../lib/streams/circuitRunStream';
import { queueWaitText } from '../Circuits/CircuitEvidenceHistory';
import { CircuitRunCapacity } from './CircuitRunCapacity';
import {
  approveCircuitStep,
  cancelCircuitRun,
  cancelCircuitRuns,
  createCircuit,
  deleteCircuit,
  listCircuitProbe,
  moveCircuitRun,
  pauseCircuitRun,
  reorderCircuitQueue,
  queueCircuitPrompt,
  resumeCircuitRun,
  startCircuitRunNow,
  continueCircuitReview,
  setCircuitEnabled,
  triggerCircuitNow,
  type AutopilotCircuit,
  type CircuitBlueprintKind,
  type CircuitQueueEntry,
  type CircuitTriggerKind,
} from '../../lib/tauri';
import type { CircuitProbeSnapshot } from '../../types/generated/CircuitProbeSnapshot';
import { recordedLabel } from '../Circuits/runIdentity';
import { parseRunContext } from '../Circuits/runStepPresentation';
import { isTerminalRunState, pendingRunBind } from '../Circuits/circuitVocabulary';
import { parseGraph } from '../Circuits/circuitGraphModel';
import {
  countCircuitRunAttention,
  dismissAllCircuitRunAttention,
} from '../../lib/tauri/circuitEvidence';
import {
  buildCircuitProbeRows,
  annotateCircuitRows,
  circuitActivityStats,
  circuitActivitySummary,
  countActiveRuns,
  pendingAdmissionDetail,
  reviewCircuitForRun,
  runBelongsToActivity,
  type CircuitProbeView,
} from '../Circuits/runDiagnostics';
import { useProbeContext } from '../../hooks/useProbeContext';
import { useMinuteClock } from '../../hooks/useMinuteClock';
import { useUIStore } from '../../stores/uiStore';
import { useMeshStore } from '../../stores/meshStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { focusAgentNode, reopenAndAdoptAgentNode } from '../../lib/focusAgentNode';
import { EscapeCancelsDrag } from '../shared/EscapeCancelsDrag';
import { EmptyState } from '../shared/Spinner';
import { CircuitRunCard } from './CircuitRunCard';
import { CircuitHistoryIcon, CircuitManageIcon } from './probeIcons';
import { ProbeViewTabs, ProbeViewTabPanel } from './ProbeChoiceStrip';
import { setCircuitReviewRoundLimit } from '../../lib/tauri/circuit';

/** Page size for the queue list — full `<ol>` render wedges on long
 * backlogs, so the list windows and reveals more on demand. */
const QUEUE_PAGE_SIZE = 50;

/** Pure: move `activeId` to where `overId` sits, returning the new id order.
 * Exposed so the reorder math is unit-testable without simulating a drag
 * (jsdom can't fire real pointer drags through dnd-kit). Mirrors
 * `HarnessOrderList.reorderIds`. */
export function reorderQueueIds(ids: number[], activeId: number, overId: number): number[] {
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from === -1 || to === -1 || from === to) return ids;
  return arrayMove(ids, from, to);
}

export function moveQueueId(ids: number[], runId: number, direction: 'up' | 'down' | 'top' | 'bottom'): number[] {
  const from = ids.indexOf(runId);
  if (from === -1) return ids;
  const last = ids.length - 1;
  const to = { up: Math.max(0, from - 1), down: Math.min(last, from + 1), top: 0, bottom: last }[direction];
  return arrayMove(ids, from, to);
}

function orderQueue(queue: CircuitQueueEntry[], ids: number[]): CircuitQueueEntry[] {
  const byId = new Map(queue.map(entry => [entry.run.id, entry]));
  return ids.flatMap((id, index) => {
    const entry = byId.get(id);
    return entry ? [{ ...entry, queue_rank: index + 1 }] : [];
  });
}

function isPromptReviewCircuit(circuit: AutopilotCircuit): boolean {
  if (!circuit.enabled || circuit.is_preset) return false;
  try {
    return parseGraph(circuit.graph_json).blueprint === 'issue_driven_autopilot_review';
  } catch {
    return false;
  }
}

interface CircuitCreateFormProps {
  busy: boolean;
  newName: string;
  setNewName: (value: string) => void;
  handleCreate: () => void;
  blueprint: CircuitBlueprintKind;
  setBlueprint: (value: CircuitBlueprintKind) => void;
  isReviewBlueprint: boolean;
  triggerLabel: string;
  setTriggerLabel: (value: string) => void;
}

function CircuitCreateForm({
  busy,
  newName,
  setNewName,
  handleCreate,
  blueprint,
  setBlueprint,
  isReviewBlueprint,
  triggerLabel,
  setTriggerLabel,
}: CircuitCreateFormProps) {
  return (
    // No heading of its own: the Manage disclosure summary labels this form,
    // so a second "Create a circuit" line repeated the row the user had just
    // expanded (#2462).
    <div className="px-3 py-2 border-b border-border-subtle shrink-0" data-testid="circuit-create-form">
      <div className="flex items-center gap-1 mb-1">
        <input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder="New circuit name"
          aria-label="New circuit name"
          data-testid="circuit-name-input"
          className="flex-1 min-w-0 px-2 py-1 bg-bg-surface border border-border-subtle rounded-md text-text-primary focus:outline-none"
        />
        <button
          type="button"
          onClick={handleCreate}
          disabled={busy || newName.trim() === '' || (isReviewBlueprint && triggerLabel.trim() === '')}
          data-testid="circuit-create-button"
          className="px-2 py-1 rounded-md bg-accent-cyan/15 text-accent-cyan hover:bg-accent-cyan/25 disabled:opacity-40 shrink-0"
        >
          New Circuit
        </button>
      </div>
      <div className="flex flex-col items-stretch gap-2 min-w-0 [&_select]:w-full [&_select]:min-w-0">
        <select
          value={blueprint}
          onChange={(e) => setBlueprint(e.target.value as CircuitBlueprintKind)}
          aria-label="Circuit blueprint"
          data-testid="circuit-blueprint-select"
          className="px-1.5 py-0.5 bg-bg-surface border border-border-subtle rounded-md text-micro text-text-primary focus:outline-none"
        >
          <option value="walking_skeleton">Walking skeleton</option>
          <option value="issue_driven_autopilot_review">Issue-driven Autopilot + PR review</option>
          <option value="cloud_session_pr_review">Cloud session PR review</option>
        </select>
        {blueprint === 'cloud_session_pr_review' && (
          <p className="text-micro text-text-muted" data-testid="circuit-cloud-review-help">
            When a Claude or Devin cloud session opens or updates a pull request, a local agent reviews it.
            Requested changes go back to the same session. You merge.
          </p>
        )}
        {isReviewBlueprint && (
          <input
            value={triggerLabel}
            onChange={(e) => setTriggerLabel(e.target.value)}
            placeholder="Label (e.g. buildmesh:run)"
            aria-label="Trigger label"
            data-testid="circuit-trigger-label-input"
            className="flex-1 min-w-0 px-2 py-0.5 bg-bg-surface border border-border-subtle rounded-md text-micro text-text-primary focus:outline-none"
          />
        )}
      </div>
    </div>
  );
}

function SortableQueueRow({
  entry,
  index,
  total,
  busy,
  selected,
  onToggleSelected,
  meshRunCapacity,
  meshActiveRuns,
  waitReason,
  onStartNow,
  onMove,
  onCancel,
}: {
  entry: CircuitQueueEntry;
  index: number;
  total: number;
  busy: boolean;
  selected: boolean;
  onToggleSelected: () => void;
  meshRunCapacity: number;
  meshActiveRuns: number;
  waitReason?: string;
  onStartNow: (runId: number) => void;
  onMove: (runId: number, direction: 'up' | 'down' | 'top' | 'bottom') => void;
  onCancel: (runId: number) => void;
}) {
  const { setNodeRef, transform, transition, isDragging, attributes, listeners } = useSortable({
    id: entry.run.id,
  });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };
  const context = parseRunContext(entry.run.context_json);
  const resumed = context['operator.resumed'] === '1';
  const canStartNow = pendingRunBind(meshRunCapacity, meshActiveRuns) !== null;
  return (
    <li
      ref={setNodeRef}
      style={style}
      className="rounded-md border border-border-subtle bg-bg-card/40 p-1.5"
      data-testid={`queue-run-${entry.run.id}`}
    >
      <div className="flex items-start gap-1.5 min-w-0">
        <span
          {...attributes}
          {...listeners}
          tabIndex={0}
          role="button"
          aria-roledescription="sortable"
          aria-label={`Reorder run ${entry.run.id}`}
          title="Drag to reorder (arrow keys work when focused)"
          className="text-text-muted hover:text-text-secondary cursor-grab active:cursor-grabbing text-micro select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-accent-cyan rounded-sm shrink-0 px-0.5"
          data-testid={`queue-drag-${entry.run.id}`}
        >
          ⋮⋮
        </span>
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelected}
          disabled={busy}
          aria-label={`Select run ${entry.run.id}`}
          data-testid={`queue-select-${entry.run.id}`}
          className="mt-0.5 shrink-0 disabled:opacity-40"
        />
        <span className="text-micro font-mono text-text-secondary shrink-0">
          {entry.queue_rank}
        </span>
        <span className="text-micro text-text-primary break-words min-w-0 flex-1">
          {recordedLabel(context) ?? entry.circuit_name}
        </span>
        {resumed && (
          <span
            className="text-micro rounded-sm bg-accent-cyan/10 px-1 py-0.5 text-accent-cyan shrink-0"
            title="This run was paused and will continue when a run slot is free."
            data-testid={`queue-resumed-${entry.run.id}`}
          >
            Resumed
          </span>
        )}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1 pl-4">
        <button
          type="button"
          onClick={() => onMove(entry.run.id, 'up')}
          disabled={busy || index === 0}
          aria-label={`Move run ${entry.run.id} up`}
          title="Move up one"
          className="min-h-[24px] min-w-[24px] px-1 text-micro text-text-muted hover:text-text-primary disabled:opacity-30"
        >
          ↑
        </button>
        <button
          type="button"
          onClick={() => onMove(entry.run.id, 'down')}
          disabled={busy || index === total - 1}
          aria-label={`Move run ${entry.run.id} down`}
          title="Move down one"
          className="min-h-[24px] min-w-[24px] px-1 text-micro text-text-muted hover:text-text-primary disabled:opacity-30"
        >
          ↓
        </button>
        <button
          type="button"
          onClick={() => onMove(entry.run.id, 'top')}
          disabled={busy || index === 0}
          aria-label={`Move run ${entry.run.id} to top`}
          title="Move to top"
          className="min-h-[24px] min-w-[24px] px-1 text-micro text-text-muted hover:text-text-primary disabled:opacity-30"
        >
          ⤒
        </button>
        <button
          type="button"
          onClick={() => onMove(entry.run.id, 'bottom')}
          disabled={busy || index === total - 1}
          aria-label={`Move run ${entry.run.id} to bottom`}
          title="Move to bottom"
          className="min-h-[24px] min-w-[24px] px-1 text-micro text-text-muted hover:text-text-primary disabled:opacity-30"
        >
          ⤓
        </button>
        {canStartNow && (
          <button
            type="button"
            onClick={() => onStartNow(entry.run.id)}
            disabled={busy}
            aria-label={`Start run ${entry.run.id} now`}
            title="Start this queued run now, even over the mesh run limit or while the circuit is disabled"
            data-testid={`queue-start-now-${entry.run.id}`}
            className="min-h-[24px] px-1.5 py-0.5 text-micro rounded-md text-accent-cyan hover:bg-accent-cyan/10 disabled:opacity-40"
          >
            Start now
          </button>
        )}
        <button
          type="button"
          onClick={() => onCancel(entry.run.id)}
          disabled={busy}
          aria-label={`Cancel run ${entry.run.id}`}
          className="px-1.5 py-0.5 text-micro rounded-md text-status-error hover:bg-status-error/10 disabled:opacity-40"
        >
          Cancel
        </button>
      </div>
      <p className="mt-1 text-micro font-mono text-text-muted break-all pl-4">
        {entry.circuit_name} · Run #{entry.run.id}
      </p>
      {/* Pending runs live in the queue (not the ledger); surface
          the same admission detail a run card would so users
          see *why* the run is parked (#1475). Reads from the
          mesh-level budget the worker checks. */}
      <p
        className="mt-1 text-micro text-text-muted break-words pl-4"
        data-testid={`queue-pending-reason-${entry.run.id}`}
      >
        {waitReason ? `Last checked: ${queueWaitText(waitReason)}` : pendingAdmissionDetail({ meshRunCapacity, meshActiveRuns })}
      </p>
    </li>
  );
}

export async function loadCircuits({ meshId }: ProbeLoadContext) {
  if (meshId === null) return null;
  const [snapshot, outstanding] = await Promise.all([
    listCircuitProbe(meshId, 10),
    countCircuitRunAttention(meshId).catch(err => {
      console.error('Failed to count circuit attention:', err);
      return null;
    }),
  ]);
  return { snapshot, outstanding };
}

export function CircuitsProbeTab() {
  const { activeMeshId } = useProbeContext();
  const openCircuitEditor = useUIStore((s) => s.openCircuitEditor);
  // `meshesById` already carries every column after #1467 / #1470 — including
  // `circuit_run_capacity` — so no new IPC is needed to surface the run-
  // admission budget to the Probe (#1475).
  const meshRow = useMeshStore((s) =>
    activeMeshId === null ? undefined : s.meshesById.get(activeMeshId)
  );
  const meshRunCapacity = meshRow?.circuit_run_capacity ?? 0;
  const resource = useProbeResource(PROBE_TAB_DEFINITIONS.circuits.load, { meshId: activeMeshId }, String(activeMeshId));
  const rows = useMemo(() => resource.state.data?.snapshot.circuits ?? [], [resource.state.data]);
  const queue = useMemo(() => resource.state.data?.snapshot.queue ?? [], [resource.state.data]);
  const queueWaits = resource.state.data?.snapshot.queue_waits ?? {};
  const snapshotReady = resource.state.attempted;
  const loadError = resource.state.error;
  const load = resource.reload;
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<CircuitProbeView>('activity');
  const [confirmDeleteCircuitId, setConfirmDeleteCircuitId] = useState<number | null>(null);
  const [historySearch, setHistorySearch] = useState('');
  const [historyAttentionOnly, setHistoryAttentionOnly] = useState(false);
  const [confirmDismissAllAttention, setConfirmDismissAllAttention] = useState(false);
  // Backend-computed, unbounded by the ledger's per-circuit window: this is the
  // number "Dismiss all" will actually acknowledge.
  //
  // The mesh id travels with the number because a count only describes the mesh
  // that produced it. Until the new mesh's fetch lands, the outgoing mesh's count
  // is still in state, and showing it above the incoming mesh's runs would have
  // the user confirm a number that is about neither the list nor the action.
  // `count: null` means the count is not known and the action stays hidden.
  const attentionCount = resource.state.data === null ? null : { meshId: activeMeshId, count: resource.state.data.outstanding };
  const [queueSelection, setQueueSelection] = useState<Set<number>>(new Set());
  const [queueVisibleCount, setQueueVisibleCount] = useState(QUEUE_PAGE_SIZE);
  const [queuePromptText, setQueuePromptText] = useState('');
  const [queuePromptCircuitId, setQueuePromptCircuitId] = useState<number | null>(null);
  const mountedRef = useRef(false);
  const actionsBusyRef = useRef(0);
  const writesByMeshRef = useRef(new Map<number | null, number>());
  const activeMeshIdRef = useRef(activeMeshId);
  activeMeshIdRef.current = activeMeshId;
  // These snapshots only change when the backend payload or selected view
  // changes. In particular, the duration clock must not rebuild the row model.
  const allRuns = useMemo(() => rows.flatMap(({ runs }) => runs), [rows]);
  const promptReviewCircuits = useMemo(
    () => rows.map(({ circuit }) => circuit).filter(isPromptReviewCircuit),
    [rows]
  );
  const annotatedRows = useMemo(() => annotateCircuitRows(rows), [rows]);
  const meshActiveRuns = useMemo(() => countActiveRuns(allRuns), [allRuns]);
  const runningRuns = useMemo(() => rows.flatMap(({ circuit, runs }) => runs
    .filter(({ run }) => run.state === 'running')
    .map(({ run }) => {
      const context = parseRunContext(run.context_json);
      return {
        id: run.id,
        circuitName: circuit.name,
        label: recordedLabel(context) ?? circuit.name,
        manual: context['operator.admit_now'] === '1',
      };
    })), [rows]);
  const manualRunCount = useMemo(() => runningRuns.filter((run) => run.manual).length, [runningRuns]);
  const overCapacityCount = Math.max(0, meshActiveRuns - meshRunCapacity);
  // The stuck reading is a function of wall-clock time, not of the payload:
  // a run that stops moving sends no event when it crosses the threshold,
  // so the snapshot is re-judged against a clock of its own (issue #2831).
  // Only a live run can become stuck, so a tab that shows finished work
  // keeps no timer at all (issue #1751).
  const hasLiveRun = useMemo(
    () => rows.some(({ runs }) => runs.some((run) => run.run.state === 'running')),
    [rows]
  );
  const now = useMinuteClock(hasLiveRun);
  const viewRows = useMemo(
    () => buildCircuitProbeRows(annotatedRows, view, { attentionOnly: historyAttentionOnly, search: historySearch, now }),
    [annotatedRows, view, historyAttentionOnly, historySearch, now]
  );
  // The rows the list body actually renders. Manage lists all circuits; the
  // run-bearing views list only rows with runs to show. The list body and its
  // "Recent outcomes" header share this one derivation, so no header is left
  // above an empty list (#2462).
  const listedRows = useMemo(
    () => (view === 'manage' ? viewRows : viewRows.filter((row) => row.visibleRuns.length > 0)),
    [viewRows, view]
  );
  const historyEmptyState = useMemo(() => {
    const hasFinishedRuns = rows.some((row) => row.runs.some((run) => isTerminalRunState(run.run.state)));
    return hasFinishedRuns
      ? { label: 'No matching outcomes', hint: 'Finished runs appear here. Try clearing your filters.' }
      : { label: 'No finished runs yet', hint: 'Completed and failed runs will appear here.' };
  }, [rows]);
  const activityStats = useMemo(
    () => circuitActivityStats(annotatedRows, queue.length, now),
    [annotatedRows, queue.length, now]
  );
  /**
   * The Activity view's one summary (issue #2740).
   *
   * The mesh-wide outstanding count is the authority on "does anything still
   * need a decision": it is not truncated by the Probe's per-circuit ledger
   * window, and `null` means the count could not be read — which is not the
   * same claim as zero. The summary refuses to present an all-clear in either
   * case.
   *
   * A failed load keeps the previous snapshot in state, so the summary is
   * withheld while the error banner is up: the counts on screen would be
   * stale, and a stale all-clear is still an all-clear.
   */
  const activitySummary = useMemo(
    () => circuitActivitySummary({
      activeCount: activityStats.activeCount,
      activeAttentionCount: activityStats.activeAttentionCount,
      queuedCount: activityStats.queuedCount,
      attentionCount: activityStats.historyAttentionCount,
      outstandingAttention: resource.state.data === null ? null : resource.state.data.outstanding,
    }),
    [activityStats, resource.state.data]
  );
  /** The summary is only a statement about the mesh when the read succeeded. */
  const activitySummaryReady = snapshotReady && loadError === null;
  const circuitViewItems: readonly { id: CircuitProbeView; label: string; count?: number; glyph?: typeof CircuitHistoryIcon; hint?: string }[] = [
    { id: 'activity', label: 'Activity', count: activityStats.activeCount },
    { id: 'queue', label: 'Queue', count: queue.length },
    { id: 'history', label: 'History', count: activityStats.historyCount, glyph: CircuitHistoryIcon, hint: 'finished runs' },
    { id: 'manage', label: 'Manage', glyph: CircuitManageIcon, hint: 'circuits and run capacity' },
  ];
  /**
   * The route to the runs that need a person: History, filtered to them.
   *
   * The search box is cleared on the way, for the reason the cross-surface
   * focus path clears it too — a leftover search term can filter the attention
   * runs out of the very view this action opens, and the list then reads as
   * "no run needs attention".
   */
  const openAttentionHistory = useCallback(() => {
    setHistorySearch('');
    setHistoryAttentionOnly(true);
    setView('history');
  }, []);
  /**
   * The tab's status line.
   *
   * It counts the dimensions that are non-zero. Its fallback is the only place
   * the tab reports that no work is outstanding, and that is a claim about
   * work, so it needs the same knowledge the Activity summary needs: a read
   * that succeeded, and an outstanding attention count that is readable and
   * zero. Without both, the line names the gap instead of reporting an empty
   * mesh.
   */
  const statusText = useMemo(() => {
    const parts = [
      activityStats.attentionCount > 0 ? attentionCountLabel(activityStats.attentionCount) : null,
      activityStats.activeCount > 0 ? `${activityStats.activeCount} active` : null,
      activityStats.queuedCount > 0 ? `${activityStats.queuedCount} queued` : null,
    ].filter((part): part is string => part !== null);
    if (parts.length > 0) return parts.join(' · ');
    if (rows.length === 0) return 'No circuits configured';
    const outstanding = resource.state.data === null ? null : resource.state.data.outstanding;
    if (outstanding === null) return 'Attention state unknown';
    if (outstanding > 0) return attentionCountLabel(outstanding);
    return `${rows.length} circuit${rows.length === 1 ? '' : 's'} idle`;
  }, [activityStats, rows.length, resource.state.data]);
  // "Open Manage" is a dead end once the user is on Manage, so the empty
  // state there points at the Create disclosure instead (#2462).
  const emptyCircuitsHint =
    !snapshotReady || loadError !== null
      ? undefined
      : view === 'manage'
        ? 'Expand Create a circuit above to add one to the flow editor.'
        : 'Open Manage to create a circuit in the flow editor.';
  const visibleActiveRunIds = useMemo(
    () => viewRows.flatMap(({ visibleRuns }) => visibleRuns.map((d) => d.run.id)),
    [viewRows]
  );
  const queueVisible = useMemo(() => queue.slice(0, queueVisibleCount), [queue, queueVisibleCount]);
  const queueSensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  /**
   * Explicit run-card disclosure overrides, keyed by run id. Absent means
   * "start collapsed". Storing
   * only deliberate toggles is what lets the `circuit-run-updated`
   * refetch land without snapping a card the user just opened shut.
   */
  const [runExpandOverrides, setRunExpandOverrides] = useState<Record<number, boolean>>({});

  // ---- Cross-surface focus ----
  // A node kebab / review modal asks for a specific run; reveal it, open it,
  // and flash a highlight so the eye lands in the right place.
  const pendingCircuitRunFocus = useUIStore((s) => s.pendingCircuitRunFocus);
  const consumeCircuitRunFocus = useUIStore((s) => s.consumeCircuitRunFocus);
  const [highlightRunId, setHighlightRunId] = useState<number | null>(null);
  const [focusNotice, setFocusNotice] = useState<string | null>(null);

  useEffect(() => {
    if (pendingCircuitRunFocus === null) return;
    // Wait for the snapshot that belongs to the active mesh. On first mount
    // `rows`/`queue` are empty, and during a mesh switch they still hold the
    // OUTGOING mesh's data — resolving against either would misreport the run
    // as out-of-window and consume the request before the real data lands.
    if (activeMeshId === null || !snapshotReady) return;
    const runId = pendingCircuitRunFocus;
    const detail = rows.flatMap(({ runs }) => runs).find((d) => d.run.id === runId) ?? null;
    if (detail !== null) {
      setFocusNotice(null);
      // A previous search / attention filter is a reason the target run would
      // not render at all; clear it so linking always lands on the card.
      setHistorySearch('');
      setHistoryAttentionOnly(false);
      setView(runBelongsToActivity(detail) ? 'activity' : 'history');
      setRunExpandOverrides((prev) => ({ ...prev, [runId]: true }));
      setHighlightRunId(runId);
    } else if (queue.some((entry) => entry.run.id === runId)) {
      setFocusNotice(null);
      setView('queue');
      setHighlightRunId(runId);
    } else {
      // The run is outside the fetched window (an older terminal run). Fall
      // back to a History search rather than silently doing nothing.
      setView('history');
      setHistoryAttentionOnly(false);
      setHistorySearch(String(runId));
      setFocusNotice(`Run #${runId} is outside the loaded window — filtered History to it.`);
    }
    consumeCircuitRunFocus();
  }, [pendingCircuitRunFocus, activeMeshId, snapshotReady, rows, queue, consumeCircuitRunFocus]);

  // Scroll after the commit that rendered the run, then clear the flash.
  useEffect(() => {
    if (highlightRunId === null) return;
    const el =
      document.querySelector(`[data-testid="run-card-${highlightRunId}"]`) ??
      document.querySelector(`[data-testid="queue-run-${highlightRunId}"]`);
    el?.scrollIntoView?.({ block: 'center' });
    const timer = setTimeout(() => setHighlightRunId(null), 3000);
    return () => clearTimeout(timer);
  }, [highlightRunId]);

  // Resolve an Agent Node's display name for the run cards. Read through
  // `getState()` so a name edit does not have to re-render the whole ledger;
  // the name is only read at render, and node rows change far more often than
  // the ledger does.
  const agentName = useCallback(
    (nodeId: number) => useAgentNodeStore.getState().nodesById[nodeId]?.name ?? null,
    []
  );
  const [openingAgentId, setOpeningAgentId] = useState<number | null>(null);
  const openingAgentRef = useRef(false);
  const handleFocusAgent = useCallback(async (nodeId: number) => {
    if (openingAgentRef.current) return;
    setFocusNotice(null);
    if (focusAgentNode(nodeId)) return;
    openingAgentRef.current = true;
    setOpeningAgentId(nodeId);
    const meshId = activeMeshIdRef.current;
    try {
      await reopenAndAdoptAgentNode(nodeId);
      if (mountedRef.current && activeMeshIdRef.current === meshId && !focusAgentNode(nodeId)) {
        setFocusNotice(`Agent node #${nodeId} is no longer available.`);
      }
    } catch (error) {
      if (mountedRef.current && activeMeshIdRef.current === meshId) {
        setFocusNotice(`Could not open agent node #${nodeId}: ${formatError(error)}`);
      }
    } finally {
      openingAgentRef.current = false;
      if (mountedRef.current) setOpeningAgentId(null);
    }
  }, []);

  // Duration labels tick inside each run card (`LiveRunDuration` in
  // `CircuitRunCard.tsx`), not here (issue #1751). Baselining the clock
  // on fetch was wrong: a run's `updated_at` only moves on a *state
  // transition*, so a step that churns for ten minutes emits no
  // `circuit-run-updated` and the elapsed time would sit frozen at
  // whatever it read when the tab last loaded — which is worse than
  // showing nothing, because a stalled run would look fresh. The clock
  // therefore still ticks on its own, but scoped to the label span so
  // the tab itself never re-renders on the 1s cadence.
  const [newName, setNewName] = useState('');
  const [blueprint, setBlueprint] = useState<CircuitBlueprintKind>('walking_skeleton');
  const [triggerLabel, setTriggerLabel] = useState('');
  const isReviewBlueprint = blueprint === 'issue_driven_autopilot_review';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setConfirmDismissAllAttention(false);
    setQueueSelection(new Set());
    setQueuePromptText('');
    setQueuePromptCircuitId(null);
  }, [activeMeshId]);
  useEffect(() => {
    setQueuePromptCircuitId((previous) =>
      previous !== null && promptReviewCircuits.some((circuit) => circuit.id === previous)
        ? previous
        : null
    );
  }, [promptReviewCircuits]);
  useEffect(() => {
    setQueueSelection(previous => new Set([...previous].filter(id => queue.some(entry => entry.run.id === id))));
  }, [queue]);

  // Live circuit events refresh the snapshot.
  useEffect(() => {
    if (activeMeshId === null) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleLoad = () => {
      if (disposed) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (!disposed) void load();
      }, 200);
    };
    // The worker emits `circuit-run-updated` whenever a run changes state;
    // reload so a finishing run flips to Completed in place. Debounced so a
    // batch cancel (single event) or a worker burst (many events) triggers
    // one snapshot reload, not an N+1 IPC storm.
    //
    // `circuit-run-updated` is owned by `lib/streams/circuitRunStream`
    // (issue #2531): the tab reads the typed updates from the owner
    // instead of matching a raw payload itself.
    //
    // `circuit-runs-attention-dismissed` rides the same debounce. A bulk
    // acknowledgement changes no run state, so no run-updated event accompanies
    // it and this is the only signal that the count and the acknowledged runs
    // moved. The acting tab reloads through its own runAction, but a second
    // window — or any view that did not perform the action — would otherwise
    // keep showing the old count until something else forced a reload.
    const releaseRunUpdates = subscribeCircuitRunUpdates(scheduleLoad);
    const unlistenAttentionDismissed = listen('circuit-runs-attention-dismissed', scheduleLoad);
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      releaseRunUpdates();
      void unlistenAttentionDismissed.then((fn) => fn());
    };
  }, [activeMeshId, load]);

  // Reset queue windowing when the queue itself changes length.
  useEffect(() => {
    setQueueVisibleCount((prev) => (queue.length <= prev ? Math.max(queue.length, QUEUE_PAGE_SIZE) : prev));
  }, [queue.length]);

  // No tab-level duration ticker (issue #1751): each live run card
  // owns its 1s clock via `LiveRunDuration`, and finished runs render a
  // static reading fixed by their own `updated_at` with no interval at
  // all. Live updates still ride the `circuit-run-updated` event above.

  const runAction = async (
    fn: () => Promise<unknown>,
    options: { optimistic?: (snapshot: CircuitProbeSnapshot) => CircuitProbeSnapshot } = {},
  ) => {
    if (!mountedRef.current) return;
    const actionMeshId = activeMeshIdRef.current;
    const ownsTab = () => mountedRef.current && activeMeshIdRef.current === actionMeshId;
    const release = () => {
      actionsBusyRef.current -= 1;
      if (mountedRef.current && actionsBusyRef.current === 0) setBusy(false);
    };
    const writes = writesByMeshRef.current;
    const settleWrite = () => {
      const left = (writes.get(actionMeshId) ?? 1) - 1;
      if (left > 0) writes.set(actionMeshId, left);
      else writes.delete(actionMeshId);
      return left === 0;
    };
    actionsBusyRef.current += 1;
    writes.set(actionMeshId, (writes.get(actionMeshId) ?? 0) + 1);
    const previous = resource.getSnapshot().data;
    const { optimistic } = options;
    if (optimistic) {
      resource.mutate(data => data === null ? null : { ...data, snapshot: optimistic(data.snapshot) });
    }
    const shown = resource.getSnapshot().data;
    setBusy(true);
    setActionError(null);
    let lastWrite = false;
    try {
      try {
        await fn();
      } finally {
        lastWrite = settleWrite();
        if (optimistic) release();
      }
      // An action owns the mesh that started it. A mesh switch starts a new
      // load owner; do not let this action's old closure rehydrate that tab.
      if (lastWrite && ownsTab()) await load();
    } catch (err) {
      if (!ownsTab()) return;
      console.error('Circuit action failed:', err);
      setActionError(formatError(err));
      if (optimistic && resource.getSnapshot().data === shown) resource.mutate(() => previous);
      if (lastWrite) await load();
    } finally {
      if (!optimistic) release();
    }
  };

  // Keep deliberate disclosures across live refreshes and view changes.
  const toggleRunExpanded = (runId: number) => {
    setRunExpandOverrides((prev) => {
      const current = prev[runId] ?? false;
      return { ...prev, [runId]: !current };
    });
  };

  const handleCreate = () =>
    runAction(async () => {
      const name = newName.trim();
      if (name === '') return;
      const triggerKind: CircuitTriggerKind = isReviewBlueprint
        ? 'github_issue_label'
        : blueprint === 'cloud_session_pr_review'
          ? 'cloud_session_pr'
          : 'manual';
      const circuit = await createCircuit(
        activeMeshId!,
        name,
        '',
        '', // the prompt is authored in the canvas editor's inspector now
        triggerKind,
        isReviewBlueprint ? triggerLabel.trim() || undefined : undefined,
        undefined,
        blueprint
      );
      setNewName('');
      setTriggerLabel('');
      setBlueprint('walking_skeleton');
      openCircuitEditor(circuit.id);
    });

  const handleQueuePrompt = () =>
    runAction(async () => {
      if (activeMeshId === null) return;
      const prompt = queuePromptText.trim();
      if (prompt === '') return;
      const circuitId = promptReviewCircuits.length === 1 ? null : queuePromptCircuitId;
      await queueCircuitPrompt(activeMeshId, prompt, circuitId);
      if (mountedRef.current) setQueuePromptText('');
    });

  const handleQueueMove = (runId: number, direction: 'up' | 'down' | 'top' | 'bottom') =>
    runAction(() => moveCircuitRun(runId, direction), {
      optimistic: snapshot => ({
        ...snapshot,
        queue: orderQueue(snapshot.queue, moveQueueId(snapshot.queue.map(entry => entry.run.id), runId, direction)),
      }),
    });

  /**
   * Acknowledge every outstanding attention run on this mesh. The backend picks
   * the runs in SQL against the same predicate History uses to count them, so
   * this cannot dismiss more (or fewer) than the number the button advertised.
   * Dismissing changes no run state — the cards keep their diagnostics, they just
   * stop sorting first, counting, and matching the Needs-attention filter.
   */
  const handleDismissAllAttention = () =>
    runAction(async () => {
      if (activeMeshId === null) return;
      await dismissAllCircuitRunAttention(activeMeshId);
    });

  const handleQueueDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id || activeMeshId === null) return;
    const ids = queue.map((e) => e.run.id);
    const next = reorderQueueIds(ids, active.id as number, over.id as number);
    if (next.join(',') === ids.join(',')) return;
    void runAction(() => reorderCircuitQueue(activeMeshId, next), {
      optimistic: snapshot => ({ ...snapshot, queue: orderQueue(snapshot.queue, next) }),
    });
  };

  const toggleQueueSelected = (runId: number) => {
    setQueueSelection((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  };

  if (activeMeshId === null) {
    return (
      <div className="p-4">
        <EmptyState label="No mesh selected" hint="Select a mesh to manage its Autopilot Circuits." />
      </div>
    );
  }

  return (
    // Layout only — see the "Scroll ownership" note in the file header.
    <div className="flex flex-col h-full min-h-0 text-meta" data-testid="circuits-probe-tab">
      <div className="px-3 py-2 border-b border-border-subtle shrink-0">
        <p className="text-micro text-text-secondary mb-2" role="status" data-testid="circuits-status">
          {loadError !== null ? 'Circuits unavailable' : snapshotReady ? statusText : 'Loading circuits…'}
        </p>

        <ProbeViewTabs id="circuits" label="Circuit views"
          items={circuitViewItems} value={view} onChange={setView} />
      </div>
      {(loadError !== null || actionError !== null) && (
        <div className="px-3 py-1 text-micro text-status-error shrink-0 break-words" role="alert">
          {actionError ?? loadError}
        </div>
      )}
      {focusNotice !== null && (
        <div
          className="px-3 py-1 text-micro text-text-secondary shrink-0 break-words"
          role="status"
          data-testid="circuits-focus-notice"
        >
          {focusNotice}
        </div>
      )}
      {/* View toolbars sit outside the scroller as shrink-0 siblings (probe
          checklist): filters and bulk actions must not scroll away from the
          list they control. */}
      {view === 'history' && (
        <div className="px-3 py-1.5 border-b border-border-subtle shrink-0" data-testid="circuit-history-filters">
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              placeholder="Find issue, PR or circuit…"
              aria-label="Filter history"
              data-testid="history-search-input"
              className="flex-1 min-w-0 px-2 py-1 bg-bg-surface border border-border-subtle rounded-md text-micro text-text-primary focus:outline-none"
            />
            <label className="flex items-center gap-1 text-micro text-text-muted shrink-0">
              <input
                type="checkbox"
                checked={historyAttentionOnly}
                onChange={(e) => setHistoryAttentionOnly(e.target.checked)}
                data-testid="history-attention-toggle"
                className="disabled:opacity-40"
              />
              Needs attention ({activityStats.historyAttentionCount})
            </label>
            {attentionCount?.meshId === activeMeshId && attentionCount.count !== null && attentionCount.count > 0 && (
              confirmDismissAllAttention ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDismissAllAttention(false);
                      void handleDismissAllAttention();
                    }}
                    disabled={busy}
                    data-testid="history-dismiss-all-confirm"
                    className="px-1.5 py-0.5 text-micro rounded-md bg-accent-cyan/15 text-accent-cyan disabled:opacity-40"
                  >
                    Dismiss {attentionCount.count}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDismissAllAttention(false)}
                    disabled={busy}
                    data-testid="history-dismiss-all-cancel"
                    className="px-1.5 py-0.5 text-micro rounded-md text-text-muted disabled:opacity-40"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDismissAllAttention(true)}
                  disabled={busy || activeMeshId === null}
                  data-testid="history-dismiss-all"
                  title={`Acknowledge all ${attentionCount.count} runs still asking for attention on this mesh. The runs and their diagnostics stay; they stop sorting first and stop counting.`}
                  className="px-1.5 py-0.5 text-micro rounded-md text-accent-cyan hover:bg-accent-cyan/10 disabled:opacity-40"
                >
                  Dismiss all ({attentionCount.count})
                </button>
              )
            )}
          </div>
        </div>
      )}
      {view === 'queue' && (
        <div className="px-3 py-1.5 border-b border-border-subtle shrink-0 space-y-1.5">
          <form
            data-testid="queue-prompt-composer"
            onSubmit={(event) => {
              event.preventDefault();
              void handleQueuePrompt();
            }}
            className="space-y-1"
          >
            <textarea
              value={queuePromptText}
              onChange={(event) => setQueuePromptText(event.target.value)}
              rows={2}
              placeholder="Describe work to queue…"
              aria-label="Prompt to queue"
              data-testid="queue-prompt-input"
              className="w-full min-w-0 resize-y px-2 py-1 bg-bg-surface border border-border-subtle rounded-md text-micro text-text-primary focus:outline-none"
            />
            <div className="flex flex-wrap items-center gap-1.5">
              {promptReviewCircuits.length === 1 && (
                <span className="text-micro text-text-muted" data-testid="queue-prompt-availability">
                  Runs on {promptReviewCircuits[0].name}
                </span>
              )}
              {promptReviewCircuits.length > 1 && (
                <select
                  value={queuePromptCircuitId === null ? '' : String(queuePromptCircuitId)}
                  onChange={(event) =>
                    setQueuePromptCircuitId(event.target.value === '' ? null : Number(event.target.value))
                  }
                  aria-label="Review circuit for queued prompt"
                  data-testid="queue-prompt-circuit-select"
                  className="max-w-full px-1.5 py-0.5 bg-bg-surface border border-border-subtle rounded-md text-micro text-text-primary focus:outline-none"
                >
                  <option value="" disabled>Choose a review circuit</option>
                  {promptReviewCircuits.map((circuit) => (
                    <option key={circuit.id} value={circuit.id}>{circuit.name}</option>
                  ))}
                </select>
              )}
              {promptReviewCircuits.length === 0 && (
                <span className="text-micro text-status-warning" data-testid="queue-prompt-availability">
                  No enabled issue review circuit — create and enable one in Manage.
                </span>
              )}
              <button
                type="submit"
                disabled={
                  busy ||
                  queuePromptText.trim() === '' ||
                  promptReviewCircuits.length === 0 ||
                  (promptReviewCircuits.length > 1 && queuePromptCircuitId === null)
                }
                data-testid="queue-prompt-submit"
                className="ml-auto px-2 py-1 rounded-md bg-accent-cyan/15 text-accent-cyan hover:bg-accent-cyan/25 disabled:opacity-40 text-micro"
              >
                Queue prompt
              </button>
            </div>
          </form>
          {queue.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-t border-border-subtle pt-1.5">
              <button
                type="button"
                onClick={() => {
                  const all = new Set(queue.map((e) => e.run.id));
                  setQueueSelection(all.size === queueSelection.size ? new Set<number>() : all);
                }}
                disabled={busy}
                data-testid="queue-select-all"
                className="px-1.5 py-0.5 text-micro rounded-md text-text-muted hover:text-text-primary disabled:opacity-40"
              >
                {queueSelection.size === queue.length ? 'Deselect all' : 'Select all'}
              </button>
              <button
                type="button"
                onClick={() => runAction(() => cancelCircuitRuns([...queueSelection]))}
                disabled={busy || queueSelection.size === 0}
                data-testid="queue-cancel-selected"
                className="px-1.5 py-0.5 text-micro rounded-md text-status-error hover:bg-status-error/10 disabled:opacity-40"
              >
                Cancel selected ({queueSelection.size})
              </button>
              <button
                type="button"
                onClick={() => runAction(() => cancelCircuitRuns(queue.map((e) => e.run.id)))}
                disabled={busy}
                data-testid="queue-cancel-all"
                className="px-1.5 py-0.5 text-micro rounded-md text-status-error hover:bg-status-error/10 disabled:opacity-40"
              >
                Cancel all
              </button>
            </div>
          )}
        </div>
      )}
      <ProbeViewTabPanel
        id="circuits"
        activeTab={view}
        padding="none"
        data-testid="circuits-probe-body"
      >
        {view === 'manage' && <section className="p-3 border-b border-border-subtle space-y-3">
          <h3 className="text-micro font-semibold text-text-primary">Run capacity</h3>
          {meshRow && <CircuitRunCapacity key={activeMeshId} meshId={activeMeshId} capacity={meshRunCapacity} />}
          <p className="text-micro text-text-secondary">Paused runs release their run slot; their live agents still count toward the app-wide Circuit agent pool. Resume returns a paused run to the queue. Start now can admit a queued run over the mesh limit. Disabling a circuit stops new automatic runs; work already in progress continues.</p>
          <details><summary className="cursor-pointer text-micro text-accent-cyan min-h-[24px]">Create a circuit</summary>
      <CircuitCreateForm
        busy={busy}
        newName={newName}
        setNewName={setNewName}
        handleCreate={handleCreate}
        blueprint={blueprint}
        setBlueprint={setBlueprint}
        isReviewBlueprint={isReviewBlueprint}
        triggerLabel={triggerLabel}
        setTriggerLabel={setTriggerLabel}
      />
          </details>
        </section>}
        {view === 'activity' && activitySummaryReady && rows.length > 0 && (
          <section
            className="px-3 py-2 border-b border-border-subtle"
            aria-label="Activity summary"
            data-testid="circuit-activity-summary"
          >
            {/* A row of its own, because no existing surface can carry it:
                the status line above is one compact count strip shared with
                the other views and has no action, and the empty state it
                replaces is the absence-of-content primitive, which cannot
                state that work is waiting or offer a route to it. The row
                takes the place of the attention notice it absorbed, so the
                view does not grow. */}
            <p
              className={`text-micro font-semibold break-words ${activitySummary.tone === 'attention' ? 'text-status-warning' : 'text-text-primary'}`}
              data-testid="circuit-activity-summary-label"
            >
              {activitySummary.label}
            </p>
            <p
              className="mt-0.5 text-micro text-text-secondary break-words"
              data-testid="circuit-activity-summary-detail"
            >
              {activitySummary.detail}
            </p>
            {/* The queue route is the queued-work block's own "View queue"
                button below, so the summary does not repeat it. Every other
                dimension's next action is offered here, where the headline
                states why it matters. */}
            {activitySummary.action === 'attention' && (
              <button
                type="button"
                onClick={openAttentionHistory}
                data-testid="circuit-activity-attention-action"
                className="mt-1.5 text-micro text-status-warning hover:underline min-h-[24px]"
              >
                Review in History
              </button>
            )}
            {activitySummary.action === 'manage' && (
              <button
                type="button"
                onClick={() => setView('manage')}
                data-testid="circuit-activity-manage-action"
                className="mt-1.5 text-micro text-accent-cyan hover:underline min-h-[24px]"
              >
                Open Manage to trigger a circuit
              </button>
            )}
          </section>
        )}
        {view === 'activity' && snapshotReady && <section className="p-3 border-b border-border-subtle" aria-label="Run slots">
          <div className="flex justify-between gap-2 text-micro mb-2">
            <span className="font-semibold text-text-primary">{meshActiveRuns} / {meshRunCapacity || '—'} slots occupied</span>
            <button type="button" className="text-accent-cyan min-h-[24px]" onClick={() => setView('manage')}>Configure</button>
          </div>
          <div className="flex gap-1" aria-hidden="true">
            {Array.from({ length: Math.max(meshRunCapacity, meshActiveRuns) }, (_, index) => <span key={index} className={`h-1.5 flex-1 rounded-sm ${index < meshActiveRuns ? 'bg-accent-cyan' : 'bg-border-strong'}`} />)}
          </div>
          {meshActiveRuns < meshRunCapacity && <p className="mt-2 text-micro text-text-secondary">
            {meshRunCapacity - meshActiveRuns} available · {queue.length === 0 ? 'Waiting for work' : queueWaits[String(queue[0].run.id)] ? `Last checked: ${queueWaitText(queueWaits[String(queue[0].run.id)])}` : 'Checking admission for queued work'}
          </p>}
          {overCapacityCount > 0 && <p className="mt-2 text-micro text-status-warning break-words" data-testid="run-slots-over-capacity">
            {meshActiveRuns} running / {meshRunCapacity} configured — {overCapacityCount} over capacity{manualRunCount > 0 ? ` (${manualRunCount} started manually)` : ''}. New queued runs wait until running drops below {meshRunCapacity}.
          </p>}
          {activityStats.activeCount > 1 && <details className="mt-2 text-micro text-text-secondary">
            <summary className="cursor-pointer min-h-[24px]">Run actions</summary>
          <button
            type="button"
            onClick={() => runAction(() => cancelCircuitRuns(visibleActiveRunIds))}
            disabled={busy || visibleActiveRunIds.length === 0}
            data-testid="activity-cancel-all"
            className="px-1.5 py-0.5 text-micro rounded-md text-status-error hover:bg-status-error/10 disabled:opacity-40"
          >
            Cancel all
          </button>
          </details>}
        </section>}
        {view === 'activity' && queue.length > 0 && (
          <section className="mx-2 mt-2 rounded-md border border-status-warning/30 bg-status-warning/5 p-2" data-testid="circuit-activity-queue-summary">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-micro font-semibold text-text-primary">Waiting in queue</h3>
              <button type="button" onClick={() => setView('queue')} data-testid="circuit-activity-queue-action" className="text-micro text-accent-cyan hover:underline">
                View queue
              </button>
            </div>
            <p className="mt-0.5 text-micro text-text-muted break-words">
              {queue.length} waiting to start
            </p>
            <ul className="mt-1 text-micro text-text-secondary">
              {queue.slice(0, 1).map((entry) => (
                <li key={entry.run.id} className="break-words">{recordedLabel(parseRunContext(entry.run.context_json)) ?? entry.circuit_name}</li>
              ))}
            </ul>
          </section>
        )}
        {view === 'queue' && queue.length === 0 && <EmptyState label="Queue is empty" hint="Runs waiting to start will appear here." />}
        {view === 'queue' && queue.length > 0 && pendingRunBind(meshRunCapacity, meshActiveRuns) !== null && (
          <section className="mx-2 mt-2 rounded-md border border-status-warning/30 bg-status-warning/5 p-2" data-testid="queue-slot-holders">
            <h3 className="text-micro font-semibold text-text-primary">Run slots are full</h3>
            <p className="mt-0.5 text-micro text-text-secondary break-words">
              {meshActiveRuns} / {meshRunCapacity} running. Pause a run to free its slot, or use Start now on a queued run to admit it over the limit.
            </p>
            {runningRuns.length > 0 && <ul className="mt-1 flex flex-col gap-1">
              {runningRuns.map((run) => (
                <li key={run.id} className="flex flex-wrap items-center justify-between gap-1 text-micro text-text-secondary">
                  <span className="min-w-0 break-words">{run.label} · {run.circuitName} · Run #{run.id}</span>
                  <button
                    type="button"
                    onClick={() => runAction(() => pauseCircuitRun(run.id))}
                    disabled={busy}
                    aria-label={`Pause run ${run.id} to free a run slot`}
                    data-testid={`queue-holder-pause-${run.id}`}
                    className="min-h-[24px] px-1.5 py-0.5 rounded-md text-accent-cyan hover:bg-accent-cyan/10 disabled:opacity-40"
                  >
                    Pause
                  </button>
                </li>
              ))}
            </ul>}
          </section>
        )}
        {view === 'queue' && queue.length > 0 && (
          <section className="border-b border-border-subtle p-2" data-testid="circuit-queue">
            <div className="flex items-baseline justify-between gap-2 mb-1.5">
              <h3 className="text-micro font-semibold text-text-primary">Queue</h3>
              <span className="text-micro text-text-muted">Next to start first · drag ⋮⋮ or use ↑↓⤒⤓</span>
            </div>
            <DndContext sensors={queueSensors} onDragEnd={handleQueueDragEnd}>
              <EscapeCancelsDrag />
              <SortableContext items={queueVisible.map((e) => e.run.id)} strategy={verticalListSortingStrategy}>
                <ol className="flex flex-col gap-1">
                  {queueVisible.map((entry, index) => (
                    <SortableQueueRow
                      key={entry.run.id}
                      entry={entry}
                      waitReason={queueWaits[String(entry.run.id)]}
                      index={index}
                      total={queue.length}
                      busy={busy}
                      selected={queueSelection.has(entry.run.id)}
                      onToggleSelected={() => toggleQueueSelected(entry.run.id)}
                      meshRunCapacity={meshRunCapacity}
                      meshActiveRuns={meshActiveRuns}
                      onStartNow={(runId) => runAction(() => startCircuitRunNow(runId))}
                      onMove={handleQueueMove}
                      onCancel={(runId) => runAction(() => cancelCircuitRun(runId))}
                    />
                  ))}
                </ol>
              </SortableContext>
            </DndContext>
            {queue.length > queueVisible.length && (
              <button
                type="button"
                onClick={() => setQueueVisibleCount((c) => c + QUEUE_PAGE_SIZE)}
                data-testid="queue-show-more"
                className="mt-1.5 px-2 py-1 text-micro rounded-md text-accent-cyan hover:bg-accent-cyan/10"
              >
                Show more ({queue.length - queueVisible.length} remaining)
              </button>
            )}
          </section>
        )}
        {view === 'history' && snapshotReady && listedRows.length === 0 && rows.length > 0 && (
          <EmptyState
            label={historyEmptyState.label}
            hint={historyEmptyState.hint}
          />
        )}
        {view !== 'queue' && (rows.length === 0 ? (
          <div className="p-4">
            <EmptyState
              label={loadError !== null ? 'Circuits unavailable' : snapshotReady ? 'No circuits yet' : 'Loading circuits…'}
              hint={emptyCircuitsHint}
            />
          </div>
        ) : listedRows.length > 0 && (
          <ul className="flex flex-col gap-1 p-2">
            {view === 'history' && <li className="text-micro text-text-muted px-1">Recent outcomes · attention first</li>}
            {listedRows.map(({ circuit, visibleRuns, reviewCircuit, nodeIndex, contextByRunId }) => {
              // The row model computes this once when the backend payload
              // changes; the duration clock does not repeat the scan.
              const capacity = {
                meshRunCapacity,
                meshActiveRuns,
              };
              return (
              <li key={circuit.id} className="rounded-md border border-border-subtle p-2" data-testid="circuit-row">
                {view !== 'manage' ? <div className="text-micro text-text-muted break-words">{circuit.name}</div> : circuit.is_preset ? (
                  <div className="flex flex-col items-start gap-1">
                    <span className="text-micro font-semibold text-text-primary">Review Blueprint</span>
                    <button type="button" className="text-micro text-accent-cyan" onClick={() => openCircuitEditor(circuit.id)}>Inspect Review Blueprint</button>
                    <span className="text-micro text-text-muted truncate" title={circuit.name}>{circuit.name}</span>
                  </div>
                ) : (
                  <div className="flex flex-col items-stretch gap-1">
                    <label className="flex items-center gap-1.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={circuit.enabled}
                        disabled={busy}
                        onChange={() =>
                          runAction(() => setCircuitEnabled(circuit.id, !circuit.enabled), {
                            optimistic: snapshot => ({
                              ...snapshot,
                              circuits: snapshot.circuits.map(row => row.circuit.id === circuit.id
                                ? { ...row, circuit: { ...row.circuit, enabled: !circuit.enabled } }
                                : row),
                            }),
                          })
                        }
                        aria-label={`Enable ${circuit.name}`}
                        data-testid={`circuit-enabled-${circuit.id}`}
                        className="disabled:opacity-40"
                      />
                      <span className="truncate text-text-primary" title={circuit.name}>
                        {circuit.name}
                      </span>
                      {!circuit.enabled && (
                        <span className="text-micro text-status-warning shrink-0" title="In-flight runs continue to completion; new background runs stay parked until re-enabled.">
                          Disabled
                        </span>
                      )}
                    </label>
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        type="button"
                        onClick={() => openCircuitEditor(circuit.id)}
                        data-testid={`circuit-edit-flow-${circuit.id}`}
                        className="px-2 py-0.5 rounded-md bg-accent-violet/15 text-accent-violet-strong hover:bg-accent-violet/25"
                      >
                        Edit Flow
                      </button>
                      <button
                        type="button"
                        onClick={() => runAction(() => triggerCircuitNow(circuit.id))}
                        disabled={busy}
                        data-testid={`circuit-trigger-${circuit.id}`}
                        className="px-2 py-0.5 rounded-md bg-accent-cyan/15 text-accent-cyan hover:bg-accent-cyan/25 disabled:opacity-40"
                      >
                        Trigger Now
                      </button>
                      {confirmDeleteCircuitId === circuit.id ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteCircuitId(null);
                              void runAction(() => deleteCircuit(circuit.id));
                            }}
                            disabled={busy}
                            aria-label={`Confirm delete ${circuit.name}`}
                            data-testid={`circuit-confirm-delete-${circuit.id}`}
                            className="px-1.5 py-0.5 rounded-md bg-status-error/15 text-status-error disabled:opacity-40"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteCircuitId(null)}
                            disabled={busy}
                            aria-label={`Keep ${circuit.name}`}
                            className="px-1.5 py-0.5 rounded-md text-text-muted disabled:opacity-40"
                          >
                            Keep
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteCircuitId(circuit.id)}
                          disabled={busy}
                          aria-label={`Delete ${circuit.name}`}
                          data-testid={`circuit-delete-${circuit.id}`}
                          className="px-1.5 py-0.5 rounded-md text-text-muted hover:text-status-error disabled:opacity-40"
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {view !== 'manage' && visibleRuns.length === 0 && (
                  <p className="mt-1 text-micro text-text-muted">
                    {view === 'history'
                      ? (historySearch !== '' || historyAttentionOnly ? 'No finished runs match this filter.' : 'No finished runs yet.')
                      : 'Idle · no active run.'}
                  </p>
                )}

                {/* Run ledger — one expandable diagnostic card per run
                    (#1468), replacing the old truncated one-line chain. */}
                {view !== 'manage' && visibleRuns.length > 0 && (
                  <ul className="mt-1.5 flex flex-col gap-1" data-testid={`circuit-runs-${circuit.id}`}>
                    {visibleRuns.map((detail) => {
                      const context = contextByRunId.get(detail.run.id) ?? {};
                      return (
                        <CircuitRunCard
                          key={detail.run.id}
                          detail={detail}
                          context={context}
                          reviewCircuit={reviewCircuitForRun(detail, reviewCircuit)}
                          nodeIndex={nodeIndex}
                          agentName={agentName}
                          onFocusAgent={handleFocusAgent}
                          openingAgentId={openingAgentId}
                          focused={highlightRunId === detail.run.id}
                          capacity={capacity}
                          expanded={runExpandOverrides[detail.run.id] ?? false}
                          onToggleExpanded={() => toggleRunExpanded(detail.run.id)}
                          busy={busy}
                          onPause={() => runAction(() => pauseCircuitRun(detail.run.id))}
                          onResume={() => runAction(() => resumeCircuitRun(detail.run.id))}
                          onReviewRoundLimitChange={(limit) => runAction(() => setCircuitReviewRoundLimit(detail.run.id, limit))}
                          onContinueReview={(additionalRounds) => runAction(async () => {
                            const meshId = activeMeshIdRef.current;
                            const nextRunId = await continueCircuitReview(detail.run.id, additionalRounds);
                            if (mountedRef.current && activeMeshIdRef.current === meshId) {
                              resource.invalidate();
                              useUIStore.getState().focusCircuitRun(nextRunId);
                            }
                          })}
                          onCancel={() => runAction(() => cancelCircuitRun(detail.run.id))}
                          onApprove={(nodeId) =>
                            runAction(() => approveCircuitStep(detail.run.id, nodeId))
                          }
                        />
                      );
                    })}
                  </ul>
                )}
              </li>
              );
            })}
          </ul>
        ))}
      </ProbeViewTabPanel>
    </div>
  );
}
