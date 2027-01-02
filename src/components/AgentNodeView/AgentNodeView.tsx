import { GridScrollViewport } from './GridScrollViewport';
import { Fragment, Suspense, useEffect, useMemo, useState, useRef } from 'react';
import {
  DndContext, DragOverlay, PointerSensor, useSensor, useSensors, pointerWithin,
  type DragStartEvent, type DragMoveEvent, type DragEndEvent,
} from '@dnd-kit/core';
import { useAgentNodeStore, useAllAgentNodes } from '../../stores/agentNodeStore';
import { useUIStore } from '../../stores/uiStore';
import { terminalManager } from '../Terminal/Terminal';
import { watchAgentNode, unwatchAgentNode } from '../../lib/tauri';
import { GridSplitter } from './GridSplitter';
import { deriveVisibleNodes } from './gridFilterSort';
import { useScope } from '../../hooks/useScope';
import { CenterDiffOverlay } from './CenterDiffOverlay';
import { LazyCircuitEditorOverlay } from '../lazySurfaces';
import { MeshChat } from '../Mesh/MeshChat';
import { NodeCard } from './NodeCard';
import { activityMemberIds, activityRootId, indexAgentNodes } from '../../lib/nodeActivities';
import { focusNode } from '../../lib/navigation';
import { pruneBrowserTabs } from '../../lib/browserTabs';
import { useUplinkStore } from '../../stores/uplinkStore';
import { useNodeActivityStore, type UtilityMode } from '../../stores/nodeActivityStore';
import { DropIntentContext, NodeDragPreview, computeDropIntent, type DropIntent } from './nodeDrag';
import { equalSizes, minimumGridSize } from '../../hooks/useGridLayout';
import { useResizable, SPLITTER_HANDLE_WIDTH } from '../../hooks/useResizable';
import { clampResizeAdjacentPair, minPanePercent } from './paneResize';
import { Separator } from '../shared/Separator';
import { CanvasEmptyStateContainer } from './CanvasEmptyStateContainer';
import { ActiveGridFilters } from '../TitleBar/ActiveGridFilters';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useActiveCardScroll } from './useActiveCardScroll';
import { useGridResizeFloor } from './useGridResizeFloor';
import type { AgentNode } from '../../types/generated/AgentNode';

function activateActivity(nodeId: number, utility?: boolean, utilityMode?: UtilityMode, focusTerminal?: boolean): void {
  focusNode(nodeId, { utility, utilityMode, focusTerminal });
}

interface ResizablePanesProps {
  nodes: readonly AgentNode[];
  activityMembersByRoot: Readonly<Record<number, readonly number[]>>;
  // Pinned Grid mode disables card drag-reorder (wayfinder #982 / #986).
  draggable?: boolean;
  soloNodeId?: number | null;
}

function ResizablePanes({ nodes, activityMembersByRoot, draggable = true, soloNodeId = null }: ResizablePanesProps) {
  const [widths, setWidths] = useState(() => equalSizes(nodes.length));
  // `idxRef` records which separator the user clicked, since the shared
  // `useResizable` hook fires `handleMouseDown` without knowing which divider
  // it came from. The ref is read inside the `compute` callback on every
  // mousemove. `containerRef` is the flex row's own div — used to
  // measure width on demand inside the compute, no `getElementById` lookup.
  const idxRef = useRef<number>(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const { floor, capture } = useGridResizeFloor(viewportRef, String(nodes.length));
  const dragWidthRef = useRef(0);

  // The container's width, measured continuously (issue #2424). The
  // keyboard path needs it to turn a pixel step into the percentage the
  // layout stores and to announce the separator's range in the same
  // pixels the floor is expressed in. `1000` stands in until the first
  // measurement lands — and in environments without a ResizeObserver.
  const [containerWidth, setContainerWidth] = useState(1000);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const Observer = (globalThis as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    if (!Observer) return;
    const observer = new Observer(([entry]) => {
      const w = entry.contentRect.width;
      if (w <= 0) return;
      setContainerWidth(prev => (prev === w ? prev : w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setWidths(equalSizes(nodes.length));
  }, [nodes.length]);

  // `compute` is called by the shared hook on every mousemove. The hook has
  // already snapshotted the baseline `widths` at mousedown and the signed
  // pointer delta along the col axis — we only need to apply the MIN clamp
  // and copy out a new array. The same-value short-circuit (`prev[i] ===
  // newLeft`) moves into the onChange wrapper so React still skips the
  // re-render when the divider hasn't moved a renderable amount.
  const { handleMouseDown } = useResizable<number[]>({
    value: widths,
    axis: 'col',
    throttle: 'sync',
    lockBody: true,
    compute: (baseline, deltaPx) => {
      const containerWidth = dragWidthRef.current;
      if (!containerWidth) return baseline;
      const deltaPercent = (deltaPx / containerWidth) * 100;
      return clampResizeAdjacentPair(
        baseline,
        idxRef.current,
        deltaPercent,
        minPanePercent(baseline.length, containerWidth),
      );
    },
    onChange: (next: number[]) => setWidths((prev) => {
      const i = idxRef.current;
      if (prev[i] === next[i]) return prev; // identical — skip the render.
      return next;
    }),
    onEnd: () => terminalManager.fitAll(),
  });

  const onHandleMouseDown = (e: React.MouseEvent, index: number) => {
    idxRef.current = index;
    capture('width', containerRef.current);
    dragWidthRef.current = (containerRef.current?.clientWidth ?? 8) - 8;
    handleMouseDown(e);
  };

  /**
   * Keyboard resize (issue #2424). The separator controls the width of the
   * pane in FRONT of it (the left pane of the pair), so ArrowRight grows
   * it — the direction the handle travels when it is dragged. The pixel
   * floor is the same one the drag enforces, and the terminals are refit
   * when the resize commits so their content survives the new size.
   */
  const resizeByKeyboard = (index: number, nextPx: number) => {
    const baseline = widths;
    if (!baseline[index] || !containerWidth) return;
    const currentPx = (baseline[index] / 100) * containerWidth;
    const deltaPercent = ((nextPx - currentPx) / containerWidth) * 100;
    const next = clampResizeAdjacentPair(
      baseline,
      index,
      deltaPercent,
      minPanePercent(baseline.length, containerWidth),
    );
    setWidths(next);
    terminalManager.fitAll();
  };

  const activeNodeId = useAgentNodeStore(state => state.activeNodeId);
  const activateNode = activateActivity;
  const isMultiPane = nodes.length > 1;
  const soloActive = soloNodeId !== null && nodes.some(node => node.id === soloNodeId);

  // The announced range of the pane separator (issue #2424): the same
  // minimum pane size the drag enforces, expressed in the container's
  // pixels, and the largest the pane may take while its neighbour keeps
  // that minimum.
  const paneMinPx = (minPanePercent(nodes.length, containerWidth) / 100) * containerWidth;
  const paneMaxPx = Math.max(paneMinPx, containerWidth - paneMinPx);

  useActiveCardScroll(containerRef, activeNodeId);

  return (
    <GridScrollViewport viewportRef={viewportRef}>
    <div
      ref={containerRef}
      id="grid-panes-container"
      className={`flex h-full ${isMultiPane ? 'p-1 bg-bg-surface' : 'flex-col'}`}
      style={{ minWidth: isMultiPane && !soloActive ? Math.max(floor.width, minimumGridSize(widths, SPLITTER_HANDLE_WIDTH) + 8) : undefined }}
    >
      {nodes.map((node, idx) => {
        return (
          <Fragment key={node.id}>
            <div
              className="flex flex-col overflow-hidden"
              style={soloActive
                ? (node.id === soloNodeId ? { flex: '1 1 0%', minWidth: 0 } : { display: 'none' })
                : isMultiPane ? { width: `calc(${widths[idx]}% - ${(nodes.length - 1) * SPLITTER_HANDLE_WIDTH / nodes.length}px)`, flex: '0 0 auto' } : { flex: '1 1 0%' }}
            >
              <NodeCard
                nodeId={node.id}
                memberIds={activityMembersByRoot[node.id] ?? [node.id]}
                isActive={node.id === activeNodeId}
                onActivate={activateNode}
                draggable={draggable && !soloActive}
                terminalVisible={!soloActive || node.id === soloNodeId}
              />
            </div>
            {isMultiPane && idx < nodes.length - 1 && (
              /* Pane separator — issue #2424 made it operable by keyboard.
                 The shared `Separator` primitive carries the role,
                 orientation, name, range and the arrow-key key map;
                 `resizeByKeyboard` applies the same minimum pane size
                 the drag enforces and refits the terminals when the
                 resize commits. */
              <Separator
                label={`Resize pane ${idx + 1} of ${nodes.length}`}
                orientation="vertical"
                value={(widths[idx] / 100) * containerWidth}
                min={paneMinPx}
                max={paneMaxPx}
                onResize={next => resizeByKeyboard(idx, next)}
                onMouseDown={(e) => onHandleMouseDown(e, idx)}
                className="relative z-10 before:absolute before:inset-y-0 before:-inset-x-[2.5px] cursor-col-resize hover:bg-accent-cyan/30 active:bg-accent-cyan/50 transition-colors shrink-0 self-stretch rounded-sm"
                style={{ width: SPLITTER_HANDLE_WIDTH, display: soloActive ? 'none' : undefined }}
              />
            )}
          </Fragment>
        );
      })}
    </div>
    </GridScrollViewport>
  );
}

// The legacy `NoNodesSplash` ("Add Mesh" splash), `gridEmptyState` mode
// dispatcher (issues #986 / #1609), `FilteredEmptyState` (the #1609 Filtered mode's empty state, now the `filters-exclude-all` branch), and
// standalone `PinnedEmptyState` (wayfinder #982) were all removed in
// issue #1536 and replaced by the context-aware `CanvasEmptyState`'s
// five branches. The dedicated `tests/unit/pinned-empty-state.test.tsx`
// was deleted alongside — `CanvasEmptyState`'s pinned-empty branch is
// covered by `tests/unit/canvas-empty-state.test.tsx`.


export function AgentNodeView() {
  // Granular selectors: subscribing to the whole store (useAgentNodeStore())
  // re-rendered the view on every unrelated change — including each
  // attention status flip — even though only agentNodes/activeNodeId affect
  // this view. Issue #1384 — `useAllAgentNodes` is the canonical derived
  // selector (useShallow over the nodeIds + nodesById pair). Children that
  // consume a single node (`GridNodeHeader`, `AgentTerminal`) already
  // subscribe to `state.nodesById[id]` directly, so this view's own
  // re-render no longer cascades into them when an unrelated node
  // changes.
  const agentNodes = useAllAgentNodes();
  const activeNodeId = useAgentNodeStore(state => state.activeNodeId);
  const activeNode = useAgentNodeStore(state =>
    state.activeNodeId === null ? null : (state.nodesById[state.activeNodeId] ?? null));
  const nodesById = useMemo(() => indexAgentNodes(agentNodes), [agentNodes]);
  const ownerships = useAgentNodeStore(state => state.circuitOwnerships);
  const groups = useNodeActivityStore(state => state.groups);
  const activeRootId = activeNodeId === null ? null : activityRootId(activeNodeId, nodesById, ownerships, groups);
  const activityMembersByRoot = useMemo(
    () => activityMemberIds(agentNodes, ownerships, groups),
    [agentNodes, ownerships, groups],
  );
  useEffect(() => {
    const live = new Set(agentNodes.filter(node => node.status !== 'archived').map(node => node.id));
    useNodeActivityStore.getState().prune(live);
    useUplinkStore.getState().prune(live);
    pruneBrowserTabs(live);
  }, [agentNodes]);
  const activateNode = activateActivity;
  const reorderAgentNode = useAgentNodeStore(state => state.reorderAgentNode);
  const swapAgentNodes = useAgentNodeStore(state => state.swapAgentNodes);

  // View Modes (wayfinder #982): 'single' solos the active node (it subsumes
  // the old maximizedNodeId). The grid modes and the Single fallback come
  // from `useScope`, which delegates to the pure helpers keyboard traversal
  // reads through `readScope` (#987, #2529).
  const scope = useScope();
  const viewMode = scope.viewMode;
  const selectedMeshId = scope.selectedMeshId;
  const exitSingleMode = useUIStore(state => state.exitSingleMode);
  const probeOpen = useUIStore(state => state.probeOpen);
  const activeDiffFile = useUIStore(state => state.diffShell === 'workspace' ? state.activeDiffFile : null);
  const circuitEditorOpen = useUIStore(state => state.activeCircuitEditorId !== null);
  const gridSearchQuery = useUIStore(state => state.gridSearchQuery);
  const gridProviderFilter = useUIStore(state => state.gridProviderFilter);
  const gridStatusFilter = useUIStore(state => state.gridStatusFilter);
  const gridSortBy = useUIStore(state => state.gridSortBy);
  const gridSortDirection = useUIStore(state => state.gridSortDirection);

  // The ordered nodes the active grid mode renders. 'single' is not a grid
  // mode — it renders `singleNode` below instead, so its list stays empty.
  const visibleNodes = useMemo(
    () => deriveVisibleNodes(
      scope,
      agentNodes,
      { gridSearchQuery, gridProviderFilter, gridStatusFilter, gridSortBy, gridSortDirection },
      ownerships,
      groups,
    ),
    [
      scope,
      agentNodes,
      gridSearchQuery,
      gridProviderFilter,
      gridStatusFilter,
      gridSortBy,
      gridSortDirection,
      ownerships,
      groups,
    ],
  );

  // `useScope` already applied the Single fallback. This only lifts a grouped
  // member to its activity root so the solo card shows the group.
  const singleNode = useMemo(
    () => {
      const resolved = scope.currentNode;
      if (resolved === null) return null;
      return nodesById[activityRootId(resolved.id, nodesById, ownerships, groups)] ?? resolved;
    },
    [scope.currentNode, nodesById, ownerships, groups],
  );

  const singleGridNodes = useMemo(
    () => viewMode === 'single'
      ? deriveVisibleNodes(
        { ...scope, viewMode: scope.gridMode },
        agentNodes,
        { gridSearchQuery, gridProviderFilter, gridStatusFilter, gridSortBy, gridSortDirection },
        ownerships,
        groups,
      )
      : [],
    [
      viewMode,
      scope,
      agentNodes,
      gridSearchQuery,
      gridProviderFilter,
      gridStatusFilter,
      gridSortBy,
      gridSortDirection,
      ownerships,
      groups,
    ],
  );
  const preservedSingleNode = viewMode === 'single' && singleNode !== null
    && singleGridNodes.some(node => node.id === singleNode.id)
    ? singleNode
    : null;
  const gridRenderNodes = viewMode === 'single' ? singleGridNodes : visibleNodes;

  useEffect(() => {
    if (!activeNode) return;
    watchAgentNode(activeNode.id).catch(console.error);
    return () => {
      unwatchAgentNode(activeNode.id).catch(console.error);
    };
  // cli_session_id is set after spawn — re-watch so the watcher picks up the newly created worktree
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the body only reads `activeNode.id` and `activeNode.cli_session_id`; listing the whole `activeNode` would re-run the effect on every other field mutation (status flips, attention toggles) and tear down + re-install the watcher.
  }, [activeNode?.id, activeNode?.cli_session_id]);

  // Grid-mode invariant (ticket #986): the active node is always one of the
  // visible nodes — switching mesh, or unpinning the active node in Pinned
  // mode, auto-selects the first visible node so focus/highlight/watch never
  // strand on an off-grid node. Single mode is exempt: it derives FROM the
  // active node rather than constraining it.
  useEffect(() => {
    if (viewMode === 'single') return;
    if (visibleNodes.length > 0 && activeNode && !visibleNodes.find(s => s.id === activeRootId)) {
      activateNode(visibleNodes[0].id);
    }
  }, [viewMode, visibleNodes, activeNode, activeRootId, activateNode]);

  // Fit terminal when active node changes (e.g. container might have resized)
  useEffect(() => {
    if (activeNode) {
      terminalManager.fit(activeNode.id);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- effects re-key only on `activeNode?.id`. `terminalManager` is a module-level singleton (stable identity) and adding `activeNode` itself would re-fire on every status flip / attention toggle.
  }, [activeNode?.id]);

  // Escape exits Single mode. Issue #649 review: only `viewMode === 'single'`
  // belongs in `enabled` — the LIFO stack owned by `useEscapeKey` already
  // guarantees that the most-recently-mounted surface (Center Diff Overlay,
  // Circuit Editor, etc.) is on top of the stack and handles Escape before
  // us. Toggling `enabled` based on overlay state was redundant: when an
  // overlay opens, it pushes onto the stack above us; when it closes, it
  // pops, and we're back on top. Re-binding the listener on every overlay
  // state change was both coupling and churn.
  useEscapeKey(
    () => exitSingleMode(),
    viewMode === 'single',
  );

  // Reflow the terminal grid on every mode transition: switching modes
  // changes which (and how many) NodeCards mount, and entering/leaving
  // Single grows/shrinks the soloed terminal. fitAll covers all directions.
  // Never dispose — the singleton survives this.
  useEffect(() => {
    terminalManager.fitAll();
  }, [viewMode, singleNode?.id]);

  // Refit when the Probe Panel expands/collapses: it shrinks/grows this view's
  // width via the App flex row, but xterm doesn't re-measure on flex reflow on
  // its own, so terminals would keep a stale column count (#374). Same
  // never-dispose contract as the mode-switch refit above.
  useEffect(() => {
    terminalManager.fitAll();
  }, [probeOpen]);

  // After a drag reorder/swap, nodes move into slots that may be a different
  // size, so refit. Keyed on the id sequence so it fires only when order
  // actually changes (status flips reuse ids → no refit). Never disposes.
  const orderKey = useMemo(() => visibleNodes.map(n => n.id).join(','), [visibleNodes]);
  useEffect(() => {
    terminalManager.fitAll();
  }, [orderKey]);

  const activeFilterBarVisible = viewMode !== 'single' && viewMode !== 'chat'
    && (gridSearchQuery.trim() !== '' || gridProviderFilter !== null || gridStatusFilter !== null
      || gridSortBy !== 'custom' || gridSortDirection !== 'asc');
  useEffect(() => {
    terminalManager.fitAll();
  }, [activeFilterBarVisible]);

  // --- Drag-to-reorder / swap -------------------------------------------------
  // The title bar is the drag handle; collision is pointer-based (pointerWithin)
  // so the xterm canvas in a node body never blocks a drop. Drop intent (insert
  // vs swap) is decided from where the pointer sits across the target node.
  const [activeDragNodeId, setActiveDragNodeId] = useState<number | null>(null);
  const [dropIntent, setDropIntent] = useState<DropIntent>(null);
  const activatorXRef = useRef(0);
  const activatorYRef = useRef(0);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );

  const activeDragNode = useAgentNodeStore(state =>
    activeDragNodeId == null ? null : (state.nodesById[activeDragNodeId] ?? null));
  const dragEnabled = viewMode !== 'pinned' && gridSortBy === 'custom';

  const intentFromEvent = (e: DragMoveEvent | DragEndEvent): DropIntent => {
    const data = e.active.data.current as { nodeId: number; meshId: number } | undefined;
    if (!data) return null;
    const overData = e.over?.data.current as { nodeId: number; meshId: number } | undefined;
    return computeDropIntent({
      overNodeId: overData?.nodeId ?? null,
      overMeshId: overData?.meshId ?? null,
      overRectLeft: e.over?.rect.left ?? 0,
      overRectWidth: e.over?.rect.width ?? 0,
      pointerX: activatorXRef.current + e.delta.x,
      overRectTop: e.over?.rect.top ?? 0,
      overRectHeight: e.over?.rect.height ?? 0,
      pointerY: activatorYRef.current + e.delta.y,
      draggedId: data.nodeId,
      draggedMeshId: data.meshId,
    });
  };

  const handleDragStart = (e: DragStartEvent) => {
    if (!dragEnabled) return;
    const data = e.active.data.current as { nodeId: number; meshId: number } | undefined;
    if (!data) return;
    activatorXRef.current = (e.activatorEvent as PointerEvent).clientX ?? 0;
    activatorYRef.current = (e.activatorEvent as PointerEvent).clientY ?? 0;
    setActiveDragNodeId(data.nodeId);
    setDropIntent(null);
  };

  const handleDragMove = (e: DragMoveEvent) => {
    if (!dragEnabled) {
      setDropIntent(null);
      return;
    }
    setDropIntent(intentFromEvent(e));
  };

  const handleDragEnd = (e: DragEndEvent) => {
    const data = e.active.data.current as { nodeId: number; meshId: number } | undefined;
    const intent = intentFromEvent(e);
    setActiveDragNodeId(null);
    setDropIntent(null);
    if (!dragEnabled) return;
    if (!data || !intent) return;
    if (intent.kind === 'group') {
      useNodeActivityStore.getState().groupNodes(data.nodeId, intent.targetNodeId);
      return;
    }
    if (intent.kind === 'swap') {
      swapAgentNodes(data.nodeId, intent.targetNodeId);
      return;
    }
    // Issue #1384 — iterate `nodeIds` and dereference through `nodesById`
    // rather than reading the (now-removed) `agentNodes` array. The
    // imperative read inside the drag handler is the only place we touch
    // the ordered list directly; React state subscriptions above go
    // through the same normalized shape.
    const dragState = useAgentNodeStore.getState();
    const meshNodes: AgentNode[] = [];
    for (const id of dragState.nodeIds) {
      const n = dragState.nodesById[id];
      if (n && n.mesh_id === data.meshId) meshNodes.push(n);
    }
    meshNodes.sort((a, b) => a.position - b.position);
    const targetIdx = meshNodes.findIndex(n => n.id === intent.targetNodeId);
    if (targetIdx === -1) return;
    reorderAgentNode(data.nodeId, intent.kind === 'insert-before' ? targetIdx : targetIdx + 1);
  };

  const handleDragCancel = () => {
    setActiveDragNodeId(null);
    setDropIntent(null);
  };

  // The empty-state container owns the empty-state-only store
  // subscriptions (provider list, harness readiness, mesh count, the
  // canvas empty-state callbacks). Mounting it ONLY when the canvas
  // is actually empty keeps the active terminal view free of those
  // subscriptions — every provider-list invalidation or harness
  // change would re-render `AgentNodeView` and cascade into the
  // NodeCard / Terminal tree the user is typing into. Senior-review
  // finding. The container reads its own inputs from the store so
  // the closed-canvas render is identical to the pre-#1536 single
  // subscription count.
  const showEmptyState = viewMode === 'single'
    ? singleNode === null
    : visibleNodes.length === 0;

  return (
    <div className="relative flex-1 flex flex-col h-full bg-bg-base overflow-hidden">
      {activeDiffFile && <CenterDiffOverlay diff={activeDiffFile} />}
      {circuitEditorOpen && (
        <Suspense fallback={null}>
          <LazyCircuitEditorOverlay />
        </Suspense>
      )}
      <ActiveGridFilters />
      {viewMode === 'chat' ? <MeshChat /> : <div className="flex-1 flex overflow-hidden">
        <DndContext
          sensors={sensors}
          collisionDetection={pointerWithin}
          onDragStart={handleDragStart}
          onDragMove={handleDragMove}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
        <DropIntentContext.Provider value={dropIntent}>
        <div className="flex-1 flex overflow-hidden">
          {showEmptyState ? (
            // The container owns every empty-state-only subscription
            // (provider list, harness readiness, mesh count, the five
            // CTA callbacks). Mounting it here — rather than at the
            // `AgentNodeView` root — keeps the active terminal grid
            // free of those subscriptions; provider-list invalidations
            // and harness changes no longer cascade into NodeCard /
            // Terminal re-renders while the user is typing. Senior-
            // review finding: reactivity pollution.
            <CanvasEmptyStateContainer
              selectedMeshId={selectedMeshId}
              agentNodes={agentNodes}
              scope={scope}
            />
          ) : viewMode === 'single' && preservedSingleNode === null ? (
            singleNode ? (
              <div className="flex-1 flex flex-col p-1 bg-bg-surface overflow-hidden">
                <NodeCard
                  nodeId={singleNode.id}
                  memberIds={activityMembersByRoot[singleNode.id] ?? [singleNode.id]}
                  isActive={singleNode.id === activeNodeId}
                  onActivate={activateNode}
                  draggable={false}
                />
              </div>
            ) : null
          ) : gridRenderNodes.length <= 2 ? (
            <ResizablePanes
              nodes={gridRenderNodes}
              activityMembersByRoot={activityMembersByRoot}
              draggable={dragEnabled}
              soloNodeId={preservedSingleNode?.id ?? null}
            />
          ) : (
            <GridSplitter
              nodes={gridRenderNodes}
              activityMembersByRoot={activityMembersByRoot}
              draggable={dragEnabled}
              soloNodeId={preservedSingleNode?.id ?? null}
            />
          )}
        </div>
        </DropIntentContext.Provider>
        <DragOverlay dropAnimation={null}>
          {activeDragNode ? <NodeDragPreview node={activeDragNode} /> : null}
        </DragOverlay>
        </DndContext>
      </div>}
    </div>
  );
}
