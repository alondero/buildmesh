import { canAskForTask } from '../../lib/nodeTask';
import { useNodeView } from '../../hooks/useNodeView';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import { memo, Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useMeshStore } from '../../stores/meshStore';
import { selectedActivityMember } from '../../hooks/useScope';
import { activityRootId, activityStatus, indexAgentNodes } from '../../lib/nodeActivities';
import { resolveCircuitOutcome } from '../../lib/circuitNodePresentation';
import { useNodeActivityStore, type UtilityMode } from '../../stores/nodeActivityStore';
import { isPageNode, useBrowserStore, type BrowserTab } from '../../stores/browserStore';
import type { ProjectSettingsView } from '../../stores/uiStore';
import { closeBrowserTab, openBrowserTab } from '../../lib/browserTabs';
import { AgentTerminal } from '../Terminal/Terminal';
import { GridNodeHeader } from './GridNodeHeader';
import { NodeDropCue } from './nodeDrag';
import { SemanticTurnBanner } from './SemanticTurnBanner';
import { MeshSetupProposalBanner } from './MeshSetupProposalBanner';
import { AgentWindowsNotice } from './AgentWindowsNotice';
import { usePendingMeshSetupChanges } from '../../stores/meshSetupProposalStore';
import { NodeActivityTabs } from './NodeActivityTabs';
import { NodeTaskCard } from './NodeTaskCard';
import { NodeTerminalOverlay, isOverlayStatus } from './NodeTerminalOverlay';
import { focusNode } from '../../lib/navigation';
import { buildRunTerminalManager } from '../Terminal/BuildRunTerminalRegistry';
import { useCircuitRunOverview } from '../Circuits/useCircuitRunOverview';
import { overviewNeedsYou } from '../Circuits/runOverviewModel';
import { overviewTabStatus } from './overviewTabStatus';
import { openAgentNode } from '../../lib/focusAgentNode';
import { useUplinkStore } from '../../stores/uplinkStore';
import { UplinkTerminalBar } from '../Uplink/UplinkTerminalBar';
import { nodeIdentity } from '../../lib/nodeIdentity';

// Keep the utility terminal's second xterm registry out of the initial bundle.
const BuildRunTerminal = lazy(() => import('../Terminal/BuildRunTerminal').then((m) => ({ default: m.BuildRunTerminal })));
// The Overview shares the Probe's run components; loading it on first open keeps
// them out of the first-paint bundle (#1568).
const CircuitRunOverview = lazy(() => import('../Circuits/CircuitRunOverview').then((m) => ({ default: m.CircuitRunOverview })));

const UplinkPane = lazy(() => import('../Uplink/UplinkPane'));

const BrowserPane = lazy(() => import('../Browser/BrowserPane').then((m) => ({ default: m.BrowserPane })));

function browserTabLabel(tab: BrowserTab): string {
  if (tab.title) return tab.title;
  try {
    const url = new URL(tab.url);
    return url.host || decodeURIComponent(url.pathname.split('/').pop() ?? '');
  } catch { return ''; }
}

interface NodeCardProps {
  nodeId: number;
  memberIds?: readonly number[];
  isActive: boolean;
  onActivate: (nodeId: number, utility?: boolean, utilityMode?: UtilityMode, focusTerminal?: boolean) => void;
  /// When false (e.g. the maximized solo view), the card is not a drag target
  /// or handle — there's nothing to reorder against.
  draggable?: boolean;
  terminalVisible?: boolean;
}

/// The single source of truth for an agent node's card: tinted header + agent
/// terminal and activity tabs. Shared by the 1–2 node pane view, the
/// 3+ node grid, and the maximized/solo view (#65) so all three stay in lockstep.
///
/// Issue #1384 — `NodeCard` now subscribes to its specific node via
/// `state.nodesById[nodeId]` instead of receiving the full node as a prop.
/// The store's shallow reconciliation (see `agentNodeStore.ts`) keeps the
/// same object reference for unchanged nodes, so this selector only fires
/// a re-render when THIS specific node changes (status flip, rename, pin,
/// etc.). Other nodes' attention events no longer cascade into this card —
/// satisfying the spec's "Updating or polling node A does NOT trigger
/// re-renders in components subscribed to node B" acceptance criterion
/// directly at the card level, not just at the terminal level.
///
/// Related agents use a shallow member selector; the active agent determines
/// which member's terminal and controls the card presents.
///
/// When `draggable`, the title bar is a dnd-kit drag handle and the whole card
/// is a drop target; collision is rect/pointer-based, so the xterm canvas in
/// the body never blocks a drop. We deliberately ignore the draggable transform
/// (a DragOverlay renders the moving preview) and just dim the source instead.
function NodeCardView({ nodeId, memberIds: memberIdsProp, isActive, onActivate, draggable = true, terminalVisible = true }: NodeCardProps) {
  const [keyboardSelection, setKeyboardSelection] = useState<{ nodeId: number; utility: boolean } | null>(null);
  const [dismissedOverlayKey, setDismissedOverlayKey] = useState<string | null>(null);
  const memberIds = memberIdsProp ?? [nodeId];
  const memberIdKey = memberIds.join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `memberIdKey` is the stable serialization of `memberIds`; keying the memo on the joined string instead of the array reference gives "stable identity when contents are equal" semantics. Re-keying on the raw `memberIds` would hand a new array reference to every consumer on every render and defeat the purpose of this memo.
  const stableMemberIds = useMemo(() => memberIds, [memberIdKey]);
  const members = useAgentNodeStore(useShallow(s => stableMemberIds
    .map(id => s.nodesById[id])
    .filter((node): node is NonNullable<typeof node> => !!node && node.status !== 'archived')));
  const activeNodeId = useAgentNodeStore(s => s.activeNodeId);
  const selection = useNodeActivityStore(s => s.selections[nodeId]);
  const utilityModes = useNodeActivityStore(useShallow(s => stableMemberIds.map(id => s.utilities[id])));
  const utilities = useMemo(
    () => new Map(stableMemberIds.map((id, index) => [id, utilityModes[index]] as const)),
    [stableMemberIds, utilityModes],
  );
  const browserLabels = useBrowserStore(useShallow(s => stableMemberIds.map(id => {
    const tab = s.tabs[id];
    return tab ? browserTabLabel(tab) : undefined;
  })));
  const browsers = useMemo(() => new Map(stableMemberIds.flatMap((id, index) => {
    const label = browserLabels[index];
    return label === undefined ? [] : [[id, label] as const];
  })), [stableMemberIds, browserLabels]);
  const pageMembers = useBrowserStore(useShallow(s => stableMemberIds.map(id => isPageNode(id, s))));
  const pageNodeIds = useMemo(
    () => new Set(stableMemberIds.filter((_, index) => pageMembers[index])),
    [stableMemberIds, pageMembers],
  );
  const showBrowser = useNodeActivityStore(s => s.showBrowser);
  const closeUtility = useNodeActivityStore(s => s.closeUtility);
  const showOverview = useNodeActivityStore(s => s.showOverview);
  const ungroupNode = useNodeActivityStore(s => s.ungroupNode);
  const activeMember = members.find(n => n.id === activeNodeId);
  // Member choice lives in `selectedActivityMember`. This card still reads
  // its own selection so a utility toggle does not re-render every card.
  const selectedId = selectedActivityMember(members, activeNodeId, selection?.nodeId, nodeId);
  const selectedUtilityMode = utilities.get(selectedId);
  const showingUtility = selection?.nodeId === selectedId && !!selection?.utility && !!selectedUtilityMode;
  const showingBrowser = browsers.has(selectedId) && !showingUtility
    && (pageNodeIds.has(selectedId) || (selection?.nodeId === selectedId && !!selection?.browser));
  const focusRequest = useNodeActivityStore(s => {
    const request = s.terminalFocusRequests[selectedId];
    return request !== undefined && request.sequence > (s.consumedTerminalFocusRequests[selectedId] ?? 0) ? request : null;
  });
  const focusOnAttach = keyboardSelection?.nodeId !== selectedId || keyboardSelection.utility !== showingUtility;
  const cardActive = isActive || !!activeMember;
  // Per-id subscription — see component docstring.
  const root = useAgentNodeStore((s) => s.nodesById[nodeId]);
  const node = useAgentNodeStore((s) => s.nodesById[selectedId]);
  // All hooks below MUST run unconditionally (Rules of Hooks). The
  // `node?.id` guard handles the not-yet-loaded case; the JSX section
  // uses `if (!node) return null` once all hooks have run.
  const isClosing = useAgentNodeStore((s) => s.closingNodeIds.has(selectedId));
  // Semantic attention (Y/N/Enter keyboard shortcuts) — main added this
  // for the attention UX work; kept as a per-id subscription so unrelated
  // nodes' semantic-turn state doesn't cascade into this card.
  const semanticTurn = useAgentNodeStore((s) => s.semanticTurns[selectedId]);
  // Per-member satellite state for the header outcome chip. Selecting the
  // member ids' entries (not the whole map) keeps unrelated nodes' Circuit
  // writes from re-rendering this card — same intent as the per-id node
  // subscription above.
  const memberCircuitOwnerships = useAgentNodeStore(useShallow(s => stableMemberIds.map(id => s.circuitOwnerships[id])));
  const memberSemanticTurns = useAgentNodeStore(useShallow(s => stableMemberIds.map(id => s.semanticTurns[id])));
  const outcomeSources = useMemo(() => ({
    circuitOwnerships: toIdRecord(stableMemberIds, memberCircuitOwnerships),
    semanticTurns: toIdRecord(stableMemberIds, memberSemanticTurns),
  }), [stableMemberIds, memberCircuitOwnerships, memberSemanticTurns]);
  const attentionOutcome = useMemo(
    () => resolveCircuitOutcome(members, outcomeSources, selectedId),
    [members, outcomeSources, selectedId],
  );
  // The card's Circuit Run: the root's own, else the first member's. Members
  // of one card share their run (circuit lineage is what grouped them).
  const circuitOwnership = memberCircuitOwnerships[stableMemberIds.indexOf(nodeId)]
    ?? memberCircuitOwnerships.find(ownership => ownership !== undefined);
  const runId = circuitOwnership?.run_id ?? null;
  const runOverview = useCircuitRunOverview(runId);
  const showingOverview = runId !== null && !!selection?.overview;
  const writeToAgent = useAgentNodeStore((s) => s.writeToAgent);
  const clearAttention = useAgentNodeStore((s) => s.clearAttention);
  const spawnAgent = useAgentNodeStore((s) => s.spawnAgent);
  const restartFreshAgent = useAgentNodeStore((s) => s.restartFreshAgent);
  const taskRequested = useAgentNodeStore((s) => s.taskRequests[selectedId] === true)
    && !!node && canAskForTask(node);
  const cancelTaskRequest = useAgentNodeStore((s) => s.cancelTaskRequest);
  const nodeError = useAgentNodeStore((s) => s.nodeErrors[selectedId]);
  const nodeView = useNodeView(node);
  const showingUplink = nodeView.view === 'uplink' && !taskRequested;
  const openPanel = useUplinkStore(s => s.panels[node?.id ?? selectedId]);
  const uplinkPanel = showingUplink ? openPanel : undefined;
  const pendingSetupChanges = usePendingMeshSetupChanges(node?.mesh_id, selectedId);
  useEffect(() => {
    if (dismissedOverlayKey !== null && (!node || !isOverlayStatus(node.status))) {
      setDismissedOverlayKey(null);
    }
  }, [dismissedOverlayKey, node]);
  // dnd-kit hooks (useDraggable / useDroppable) MUST run unconditionally.
  // They internally call React hooks; placing them after the early-return
  // would skip them on the re-render where the node was just removed
  // (e.g. after `deleteAgentNode` removes the row from `nodesById`),
  // tripping React's "rendered fewer hooks than expected" assertion.
  // We always run them but only consume their `listeners`/`attributes`/
  // ref setters when the node is loaded — they're no-ops otherwise.
  const dragData = { nodeId, meshId: node?.mesh_id ?? 0 };
  const { setNodeRef: setDragRef, listeners, isDragging } = useDraggable({
    id: `node-drag-${nodeId}`,
    data: dragData,
    disabled: !draggable,
  });
  const { setNodeRef: setDropRef } = useDroppable({
    id: `node-drop-${nodeId}`,
    data: dragData,
    disabled: !draggable,
  });
  const setRefs = (el: HTMLDivElement | null) => { setDragRef(el); setDropRef(el); };

  if (!node || !root) return null;
  const memberIndex = indexAgentNodes(members);
  const grouped = new Set(members.map(member => activityRootId(member.id,
    memberIndex, outcomeSources.circuitOwnerships))).size > 1;
  const hasTabs = members.length > 1 || members.some(n => utilities.get(n.id) || (browsers.has(n.id) && !pageNodeIds.has(n.id))) || runId !== null;
  const choose = (id: number, utility = false, focusTerminal = true) => {
    setKeyboardSelection(focusTerminal ? null : { nodeId: id, utility });
    // activateNode owns the cross-store transition. The terminal receives a
    // monotonically changing focus request; it focuses itself once mounted,
    // so a cold lazy utility attach cannot lose a request in an animation
    // frame race.
    onActivate(id, utility, undefined, focusTerminal);
  };
  const relaunch = async (launch: () => Promise<void>) => {
    onActivate(selectedId, false, undefined, false);
    await launch();
    const focused = document.activeElement;
    const nowhereElse = focused === null || focused === document.body
      || focused.closest(`[data-node-card-id="${nodeId}"] [data-testid="node-terminal-overlay"]`) !== null;
    const now = useNodeActivityStore.getState().selections[nodeId];
    const onAgentView = !now || (now.nodeId === selectedId && !now.utility && !now.browser && !now.overview);
    if (nowhereElse && onAgentView && useAgentNodeStore.getState().activeNodeId === selectedId) choose(selectedId);
  };
  const status = activityStatus(root, members, grouped);
  const openAgent = async (id: number) => {
    if (members.some(member => member.id === id)) choose(id);
    else await openAgentNode(id);
  };
  const revealAttention = () => {
    if (!attentionOutcome) return;
    const ids = attentionOutcome.nodeIds;
    const index = ids.indexOf(selectedId);
    const target = showingUtility && index >= 0 ? ids[index] : ids[(index + 1) % ids.length];
    if (target != null) choose(target);
  };
  const closeTab = (id: number) => {
    const member = members.find(candidate => candidate.id === id);
    const mode = utilities.get(id);
    if (!member || !mode) return;
    void buildRunTerminalManager.dispose(id, mode, member.use_worktree); // allow-dispose — explicit utility-tab close, never a session switch
    closeUtility(nodeId, id);
  };

  const openProjectSettings = (projectSettingsView: ProjectSettingsView, utility?: boolean) => {
    const meshes = useMeshStore.getState();
    if (meshes.selectedMeshId !== null && meshes.selectedMeshId !== node.mesh_id) meshes.selectMesh(node.mesh_id);
    focusNode(node.id, { projectSettingsView, utility });
  };

  const needsAttention = members.some(n => n.status === 'awaiting_input');
  const borderClass = cardActive
    ? 'border border-accent-cyan'
    : needsAttention
      ? 'border border-status-warning'
      : 'border border-border-default hover:border-border-strong';

  return (
    <div
      ref={setRefs}
      data-node-card-id={nodeId}
      onClick={() => {
        if (cardActive) return;
        const current = useNodeActivityStore.getState().selections[nodeId];
        if (current?.overview && runId !== null) showOverview(nodeId, selectedId);
        else if (showingBrowser) showBrowser(selectedId);
        else if (current && members.some(n => n.id === current.nodeId)) choose(current.nodeId, current.utility);
        else choose(selectedId, showingUtility);
      }}
      className={`relative flex-1 flex flex-col bg-bg-card rounded-sm overflow-hidden group transition-[color,background-color,border-color,opacity] ${borderClass} ${isDragging ? 'opacity-40' : ''}`}
    >
      <GridNodeHeader
        nodeId={selectedId}
        titleNodeId={nodeId}
        activity={hasTabs ? status : undefined}
        attentionOutcome={attentionOutcome}
        onReveal={revealAttention}
        onBuildRun={(id, mode) => {
          setKeyboardSelection(null);
          onActivate(id, true, mode, true);
          void buildRunTerminalManager.relaunch(id, mode, node.use_worktree);
        }}
        onOpenBrowser={openBrowserTab}
        dragHandleProps={draggable ? { ...listeners } : undefined}
      />
      {needsAttention && (
        <span aria-hidden="true" data-testid="node-card-attention-edge"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[2px] bg-status-warning" />
      )}
      {hasTabs && (
        <NodeActivityTabs rootId={nodeId} members={members} utilities={utilities}
          selectedId={selectedId} showingUtility={showingUtility} onSelect={choose} onClose={closeTab}
          browsers={browsers} pageNodeIds={pageNodeIds} showingBrowser={showingBrowser} onSelectBrowser={showBrowser} onCloseBrowser={closeBrowserTab}
          grouped={grouped} onUngroup={ungroupNode}
          overview={runId === null ? undefined : {
            selected: showingOverview,
            needsYou: runOverview.overview !== null && overviewNeedsYou(runOverview.overview),
            status: overviewTabStatus(circuitOwnership, runOverview),
            onSelect: () => showOverview(nodeId, selectedId),
          }} />
      )}
      {!showingUtility && !showingBrowser && !showingUplink && node.status === 'awaiting_input' && semanticTurn && (
        <SemanticTurnBanner
          turn={semanticTurn}
          isActive={cardActive}
          onResolve={(data) => writeToAgent(node.id, data)}
          onFinish={() => clearAttention(node.id)}
        />
      )}
      {members.map(member => <AgentWindowsNotice key={member.id} nodeId={member.id} />)}
      {pendingSetupChanges > 0 && (
        <MeshSetupProposalBanner changes={pendingSetupChanges}
          onReview={() => openProjectSettings('general')} />
      )}
      <div role={hasTabs ? 'tabpanel' : undefined} id={`activity-panel-${nodeId}`}
        aria-labelledby={hasTabs ? (showingOverview ? `activity-${nodeId}-overview` : `activity-${nodeId}-${showingUtility ? 'utility' : showingBrowser ? 'browser' : 'agent'}-${selectedId}`) : undefined}
        className="relative min-h-0 flex-1 flex flex-col overflow-hidden bg-bg-base">
        {showingOverview ? (
          <Suspense fallback={<span className="flex-1 bg-bg-card p-3 text-micro text-text-muted">Loading the circuit run…</span>}>
            <CircuitRunOverview overview={runOverview.overview} error={runOverview.error}
              onRefresh={runOverview.refresh}
              onChanged={() => { void useAgentNodeStore.getState().fetchAgentNodes(); }}
              onOpenAgent={openAgent}
              agentName={id => useAgentNodeStore.getState().nodesById[id]?.name ?? null}
              agentIdentity={id => {
                const record = useAgentNodeStore.getState().nodesById[id];
                return record ? nodeIdentity(record) : null;
              }} />
          </Suspense>
        ) : showingUtility && selectedUtilityMode ? (
          <Suspense fallback={<span className="p-2 text-text-muted">Loading terminal…</span>}>
            <BuildRunTerminal key={`${node.id}-${selectedUtilityMode}`} sessionId={node.id}
              mode={selectedUtilityMode} useWorktree={node.use_worktree} focusOnAttach={focusOnAttach}
              focusRequest={focusRequest?.sequence ?? 0} focusRequestTarget={focusRequest?.target ?? null} terminalVisible={terminalVisible}
              onManageCommands={() => openProjectSettings('commands', true)} />
          </Suspense>
        ) : showingBrowser ? (
          <Suspense fallback={<span className="p-2 text-text-muted">Loading browser…</span>}>
            <BrowserPane key={node.id} nodeId={node.id} meshId={node.mesh_id} visible={terminalVisible && !isClosing} />
          </Suspense>
        ) : (
          <>
            <div style={uplinkPanel && { height: '45%' }} className={uplinkPanel ? 'flex shrink-0 flex-col overflow-hidden border-t border-border-default' : showingUplink ? 'invisible contents' : 'contents'}>
              {uplinkPanel && <UplinkTerminalBar nodeId={node.id} panel={uplinkPanel} />}
              <div className={uplinkPanel ? 'relative min-h-0 flex-1' : 'contents'}><AgentTerminal key={node.id} nodeId={node.id} provider={node.provider} focusOnAttach={focusOnAttach && !showingUplink}
                focusRequest={showingUplink ? 0 : focusRequest?.sequence ?? 0} focusRequestTarget={focusRequest?.target ?? null} terminalVisible={terminalVisible && (!showingUplink || uplinkPanel !== undefined)} /></div>
            </div>
            {showingUplink && (
              <Suspense fallback={<span className="absolute inset-0 z-0 bg-bg-base p-3 text-meta text-text-muted">Opening…</span>}>
                <UplinkPane key={`uplink-${node.id}`} node={node} visible={terminalVisible && !isClosing}
                  takeFocus={focusOnAttach && activeNodeId === node.id} focusRequest={focusRequest?.sequence ?? 0}
                  onTerminal={() => nodeView.show('terminal')} />
              </Suspense>
            )}
            {!isClosing && taskRequested && (
              <NodeTaskCard
                key={`task-${node.id}`}
                node={node}
                takeFocus={activeNodeId === node.id}
                onStart={(task) => relaunch(() => spawnAgent(node.id, node.provider, { prefill: task }))}
                onCancel={node.status === 'idle' ? undefined : () => cancelTaskRequest(node.id)}
              />
            )}
            {!isClosing && !taskRequested && isOverlayStatus(node.status) && dismissedOverlayKey !== `${node.id}:${node.status}` && (
              <NodeTerminalOverlay
                node={node}
                errorMessage={nodeError}
                onResume={() => relaunch(() => spawnAgent(node.id, node.provider))}
                onRestartFresh={() => relaunch(() => restartFreshAgent(node.id))}
                onDetails={() => focusNode(node.id, { probeTab: 'properties' })}
                onDismiss={() => setDismissedOverlayKey(`${node.id}:${node.status}`)}
              />
            )}
          </>
        )}
      </div>
      {draggable && <NodeDropCue nodeId={nodeId} />}
      {isClosing && (
        <div
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-bg-card/90"
          aria-busy="true"
        >
          <span className="inline-block h-8 w-8 animate-spin rounded-full border-2 border-text-muted border-t-transparent" />
          <span className="text-text-secondary text-meta font-sans">Closing…</span>
        </div>
      )}
    </div>
  );
}

function sameMemberIds(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/// Rebuild `{ id: value }` from the parallel arrays the shallow member
/// selectors return, dropping absent entries so the resolver sees gaps as
/// "no satellite state" rather than `undefined` keys.
function toIdRecord<T>(ids: readonly number[], values: readonly (T | undefined)[]): Record<number, T> {
  const record: Record<number, T> = {};
  ids.forEach((id, index) => {
    const value = values[index];
    if (value !== undefined) record[id] = value;
  });
  return record;
}

export const NodeCard = memo(NodeCardView, (previous, next) =>
  previous.nodeId === next.nodeId
  && previous.isActive === next.isActive
  && previous.draggable === next.draggable
  && (previous.terminalVisible ?? true) === (next.terminalVisible ?? true)
  && previous.onActivate === next.onActivate
  && sameMemberIds(previous.memberIds ?? [previous.nodeId], next.memberIds ?? [next.nodeId]));
