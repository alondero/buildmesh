import type { RegenerateSelection } from '../../lib/regenerate';
import { useRef, useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { focusNode, revealRun } from '../../lib/navigation';
import { useMeshStore } from '../../stores/meshStore';
import { useUIStore } from '../../stores/uiStore';
import { BuildRunDropdown } from '../BuildRun/BuildRunDropdown';
import { PrPill } from './PrPill';
import { useGitSummary } from '../../hooks/useGitSummary';
import { useOpenPr } from '../../hooks/useOpenPr';
import { useResizeWidth } from '../../hooks/useResizeWidth';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useProviderList } from '../../hooks/useProviderList';
import { useRegenerateAction } from '../../hooks/useRegenerateAction';
import { useSubmenu, focusWithoutScroll } from '../../hooks/useSubmenu';
import { useAriaMenu } from '../../hooks/useAriaMenu';
import { useAnchoredPosition } from '../../hooks/useAnchoredPosition';
import { getNodeGitPath } from '../../lib/paths';
import { nodeIdentity } from '../../lib/nodeIdentity';
import { NodeIdentityBranch, NodeIdentityDetails } from '../shared/NodeIdentityMeta';
import { getNodeStatusConfig, hasLimitedLiveStatus, isSignalHealthProblem, isStartingStatus, signalCapabilitiesForNode, signalHealthNote } from '../../lib/status';
import { canResumeSuspendedNode, hasLostConversation } from '../../lib/suspended';
import { MissingSessionIdBadge } from '../shared/MissingSessionIdBadge';
import { SignalHealthBadge } from '../shared/SignalHealthBadge';
import { StalledInputBadge } from '../shared/StalledInputBadge';
import type { SpawnOption } from '../../lib/groups';
import { getMeshColor } from '../../lib/meshColors';
import type { CircuitAgentOwnership } from '../../types/generated/CircuitAgentOwnership';
import { ProviderIcon } from '../Providers/ProviderIcon';
import { RegenerateProviderMenu } from '../Providers/RegenerateProviderMenu';
import { InlineEditableText } from '../shared/InlineEditableText';
import { FolderOpenIcon } from '../shared/FolderOpenIcon';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { openInFileManager } from '../../lib/tauri';
import { formatError } from '../../lib/errorUtils';
import { isMac } from '../../lib/platform';
import { AgentReviewButton } from './AgentReviewButton';
import type { ActivityStatus } from '../../lib/nodeActivities';
import { getCircuitNodePresentation, hasActiveCircuitOwnership, type CircuitIndicatorTone, type CircuitOutcome } from '../../lib/circuitNodePresentation';
import { CircuitIndicatorGlyph } from '../shared/CircuitNodeIndicator';
import { NodeStatusGlyph } from '../shared/NodeStatusGlyph';
import { PinIcon, PinnedNodeMarker } from '../shared/PinIcon';
import { useMuseSessionTelemetry } from '../../hooks/useMuseSessionTelemetry';
import { ObservedSessionTelemetry } from './ObservedSessionTelemetry';
import { NodeTokenUseSummary } from './NodeTokenUseSummary';
import { nodeProviderHoverTitle } from '../../lib/nodeLaunchHover';
import type { AgentNode } from '../../types/generated/AgentNode';

interface GridNodeHeaderProps {
  /// Issue #1384 — pass the id only; the header subscribes to
  /// `state.nodesById[nodeId]` directly. Resolving the node here means
  /// the parent doesn't have to ship a fresh object reference on every
  /// fetch, and unrelated attention events on other nodes no longer
  /// re-render this header.
  nodeId: number;
  titleNodeId?: number;
  activity?: ActivityStatus;
  /// Card-level attention outcome covering every member that needs a human
  /// (aggregated by `resolveCircuitOutcome`, which describes the focused
  /// session and exposes the rest for cycling). Null/absent renders no chip.
  /// Replaces the old bare "N needs attention" count, which named neither the
  /// outcome nor the action required.
  attentionOutcome?: CircuitOutcome | null;
  /// Focus the next attention session; the card owns cycling through every
  /// member the chip aggregates.
  onReveal?: () => void;
  onBuildRun: (nodeId: number, mode: 'build' | 'run' | 'terminal') => void;
  /// dnd-kit drag listeners/attributes that turn the whole title bar into the
  /// reorder/swap drag handle. Undefined when dragging is disabled (e.g. the
  /// maximized solo view, or in isolation tests).
  dragHandleProps?: Record<string, unknown>;
}

const CIRCUIT_OUTCOME_CLASSES: Record<CircuitIndicatorTone, string> = {
  // The automation chip is violet text on a violet wash, over a Mesh-tinted
  // header — the graphic accent measures 2.93:1 there (issue #2737), so the
  // label uses the text-safe violet step. The ring stays the graphic accent.
  automation: 'bg-accent-violet/15 text-accent-violet-strong ring-accent-violet/40',
  warning: 'bg-accent-amber/15 text-accent-amber ring-accent-amber/40',
  success: 'bg-accent-green/10 text-accent-green ring-accent-green/30',
  error: 'bg-status-error-bg text-status-error ring-status-error/40',
};

function getCircuitPillDetails(node: AgentNode, ownership: CircuitAgentOwnership) {
  const presentation = getCircuitNodePresentation(node, ownership);
  const tone: CircuitIndicatorTone = presentation?.tone
    ?? (ownership.state === 'cancelled' ? 'warning' : 'error');
  const stateLabel = ownership.state.replace(/_/g, ' ');
  return {
    label: `${ownership.circuit_name} · #${ownership.run_id}`,
    title: `Circuit run #${ownership.run_id} (${stateLabel}): ${presentation?.detail ?? 'historical ownership retained for inspection.'}`,
    className: CIRCUIT_OUTCOME_CLASSES[tone],
  };
}

/** Width contracts for the compact header. Keep layout decisions named so a
 * pane resize cannot quietly grow a collection of unrelated magic numbers. */
export const HEADER_TIER_BREAKPOINTS = {
  compact: 380,
  attentionLabel: 500,
  /** The review button names itself in text; narrower headers keep the icon. */
  reviewLabel: 500,
  menuWidth: 240,
} as const;

export function GridNodeHeader({ nodeId, titleNodeId = nodeId, activity, attentionOutcome, onReveal, onBuildRun, dragHandleProps }: GridNodeHeaderProps) {
  const node = useAgentNodeStore(s => s.nodesById[nodeId]);
  const titleNode = useAgentNodeStore(s => s.nodesById[titleNodeId]);
  const renameAgentNode = useAgentNodeStore(s => s.renameAgentNode);
  const deleteAgentNode = useAgentNodeStore(s => s.deleteAgentNode);
  const toggleNodePinned = useAgentNodeStore(s => s.toggleNodePinned);
  const spawnAgent = useAgentNodeStore(s => s.spawnAgent);
  const circuitOwnership = useAgentNodeStore(s => s.circuitOwnerships[nodeId]);
  // Issue #1530 — stalled input is tracked per node, so this header reads only
  // its own entry and can never show (or hide) another node's stall.
  const stall = useAgentNodeStore(s => s.stalledInputs[nodeId] ?? null);
  const meshesById = useMeshStore(s => s.meshesById);
  const isSingleMode = useUIStore(s => s.viewMode === 'single');
  const exitSingleMode = useUIStore(s => s.exitSingleMode);
  const [width, headerRef] = useResizeWidth<HTMLDivElement>();
  const providerList = useProviderList();
  const regen = useRegenerateAction(node, providerList);
  const gitPath = node ? getNodeGitPath(node) : null;
  const { summary, error: summaryError, stale: summaryStale, unavailable: summaryUnavailable } = useGitSummary(gitPath, { starting: isStartingStatus(node?.status) });
  const { pr: openPr } = useOpenPr(nodeId, gitPath);
  const museTelemetry = useMuseSessionTelemetry(nodeId, node?.provider ?? '');
  if (!node || !titleNode) return null;

  const titleIdentity = nodeIdentity(titleNode);
  const selectedIdentity = nodeIdentity(node);
  const showTitleIdentity = titleIdentity.isWorktree && titleIdentity.displayDiffersFromSlug;
  const mesh = meshesById.get(titleNode.mesh_id);
  const meshColor = getMeshColor(titleNode.mesh_id, mesh?.color);
  const canResume = canResumeSuspendedNode(node);
  const lostConversation = hasLostConversation(node, hasActiveCircuitOwnership(circuitOwnership));
  const circuitPresentation = getCircuitNodePresentation(node, circuitOwnership);
  const circuitPill = circuitOwnership ? getCircuitPillDetails(node, circuitOwnership) : null;
  const signalCapabilities = signalCapabilitiesForNode(node, providerList);
  const limitedLiveStatus = hasLimitedLiveStatus(signalCapabilities);
  const providerHoverTitle = nodeProviderHoverTitle(node);
  const signalUnavailable = isSignalHealthProblem(node.signal_health, signalCapabilities);
  // The dot's tooltip is the only place an unproven signal can surface, since
  // `unverified` deliberately earns no badge (DESIGN.md principle 6). The
  // activity label still wins the visible text, so only the note is appended.
  const healthNote = signalHealthNote(node.signal_health, signalCapabilities);
  const statusGlyphLabel = activity?.label ?? getNodeStatusConfig(node).label;
  const statusGlyphTitle = healthNote ? `${statusGlyphLabel}. ${healthNote}` : statusGlyphLabel;
  // Card-level activity tones recolour the circle, but the shape stays the
  // title node's own status. The only tones that override the shape are
  // 'error' and 'warning': they label the card 'Needs attention' or 'Needs
  // input', and an idle ring or a thin archived ring would contradict that
  // copy. 'active' tones (Running, Starting, Waiting for background work,
  // Implementing, Reviewing) keep the title-node shape so a grouped pending
  // member still draws the dashed pulsing circle that DESIGN.md documents.
  const statusConfig = getNodeStatusConfig(titleNode);
  const statusGlyphShape = activity?.tone === 'error' || activity?.tone === 'warning'
    ? 'solid'
    : statusConfig.glyph;
  const statusGlyphColor = activity?.tone === 'error' ? 'text-status-error'
    : activity?.tone === 'warning' ? 'text-status-warning'
    : activity?.tone === 'active' ? 'text-accent-cyan'
    : statusConfig.color;
  const compactHeader = width < HEADER_TIER_BREAKPOINTS.compact;
  const toggleShortcutHint = `${isMac ? '⌘' : 'Alt'}+G`;
  const handleToggleSolo = () => {
    if (isSingleMode) exitSingleMode();
    else focusNode(node.id, { view: 'single', scope: 'current' });
  };
  const handleClose = async (event: React.MouseEvent) => {
    event.stopPropagation();
    await deleteAgentNode(node.id);
  };
  const handleTogglePin = (event: React.MouseEvent) => {
    event.stopPropagation();
    void toggleNodePinned(node.id).catch(() => {});
  };
  const handleResume = (event: React.MouseEvent) => {
    event.stopPropagation();
    void spawnAgent(node.id, node.provider).catch(() => {});
  };
  const handleOpenInExplorer = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!gitPath) return;
    try { await openInFileManager(gitPath); }
    catch (error) { console.error('Failed to open folder in file manager:', error); }
  };
  const showDetails = () => { focusNode(node.id, { probeTab: 'properties' }); };
  const showChanges = () => { focusNode(node.id, { probeTab: 'review' }); };
  const showMeshTokenUse = () => { focusNode(node.id, { probeTab: 'tokens' }); };
  // Scope the mesh-scoped Probe to this node's mesh before focusing, so the run
  // is present in the snapshot the tab loads (the grid can show nodes from
  // several meshes). Shared by the menu row and the title-bar glyph.
  const openCircuitRun = (runId: number) => {
    revealRun(node.mesh_id, runId);
  };
  // A glyph with a Circuit ring backed by ownership is the quick link to that
  // run in the Circuits Probe.
  const circuitRunAction = circuitPresentation && circuitOwnership
    ? { label: 'Open this Circuit run in the Circuits Probe.', onActivate: () => openCircuitRun(circuitOwnership.run_id) }
    : undefined;
  const outcomeCount = attentionOutcome?.nodeIds.length ?? 0;

  return (
    <div {...dragHandleProps} ref={headerRef} data-testid="grid-node-header" data-node-id={node.id}
      onDoubleClick={handleToggleSolo}
      title={`Double-click or press ${toggleShortcutHint} to ${isSingleMode ? 'restore grid' : 'maximize'}`}
      className={`flex shrink-0 min-w-0 overflow-hidden items-center gap-1.5 border-b border-border-default px-2 py-0.5 ${dragHandleProps ? 'touch-none cursor-grab active:cursor-grabbing' : ''}`}
      style={{ backgroundColor: `${meshColor.hex}14` }}>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <NodeStatusGlyph shape={statusGlyphShape} colorClass={statusGlyphColor}
          statusLabel={statusGlyphLabel} statusTitle={statusGlyphTitle}
          circuit={circuitPresentation} action={circuitRunAction} />
        {!activity && <ProviderIcon providerId={node.provider} title={limitedLiveStatus ? `${providerHoverTitle}: limited live status` : providerHoverTitle} className="h-3.5 w-3.5 shrink-0" />}
        <span onPointerDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
          title={titleNode.name} className="min-w-0 truncate text-label font-semibold text-text-primary">
          <InlineEditableText value={titleNode.name} onCommit={next => { void renameAgentNode(titleNode.id, next).catch(() => {}); }}
            className="text-label font-semibold text-text-primary" />
        </span>
        {showTitleIdentity && (
          <span
            onPointerDown={event => event.stopPropagation()}
            onDoubleClick={event => event.stopPropagation()}
            className="flex min-w-0 items-center"
          >
            <NodeIdentityBranch
              identity={titleIdentity}
              copyable
              showRoot={false}
              testId="grid-node-identity"
              copyButtonTestId="grid-node-identity-copy-branch"
              className="max-w-48 rounded-sm bg-bg-base/60 px-1 py-0.5"
            />
          </span>
        )}
        {titleNode.is_pinned && <PinnedNodeMarker />}
        {lostConversation && <MissingSessionIdBadge compact={compactHeader} />}
        {signalUnavailable && <SignalHealthBadge compact={compactHeader} health={node.signal_health} capabilities={signalCapabilities} />}
        {stall && <StalledInputBadge compact={compactHeader} stall={stall} />}
      </div>
        {attentionOutcome && <button type="button" onPointerDown={event => event.stopPropagation()}
        onClick={event => { event.stopPropagation(); onReveal?.(); }}
        aria-label={`${attentionOutcome.label}${outcomeCount > 1 ? ` (${outcomeCount} sessions)` : ''}. ${attentionOutcome.detail} ${outcomeCount > 1 ? 'Show next session.' : 'Show this session.'}`}
        title={attentionOutcome.detail}
        data-testid="circuit-outcome-chip" data-outcome={attentionOutcome.kind}
        // Issue #2774 — `h-6` is 24px (the spacing scale is fixed in px, not
        // rem), but the WIDTH was only ~21.75px: the 12px glyph plus
        // `px-1.5`, which falls back to the rem-based 4.875px a side because
        // `--spacing-1.5` is not part of the fixed 1–6 / 8 scale. Height
        // alone therefore did not establish the 24x24 minimum target, so
        // the chip now carries an explicit minimum width too.
        className={`flex h-6 min-w-[24px] shrink-0 items-center gap-1 rounded-full px-1.5 text-micro font-medium ring-1 ${CIRCUIT_OUTCOME_CLASSES[attentionOutcome.tone]}`}>
        <CircuitIndicatorGlyph phase={attentionOutcome.phase} tone={attentionOutcome.tone} className="h-3 w-3 shrink-0" />
        {width >= HEADER_TIER_BREAKPOINTS.attentionLabel && <span className="truncate">{attentionOutcome.label}</span>}
        {outcomeCount > 1 && <span aria-hidden="true" className="tabular-nums">{outcomeCount}</span>}
      </button>}
      <div className="flex shrink-0 items-center gap-0.5" onPointerDown={event => event.stopPropagation()}
        onDoubleClick={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
        {openPr && <PrPill nodeId={node.id} meshId={node.mesh_id} gitPath={gitPath} openPr={openPr} providers={providerList} compact={compactHeader} />}
        <BuildRunDropdown node={node} onBuildRun={onBuildRun} />
        <AgentReviewButton node={node} providerList={providerList}
          label={width >= HEADER_TIER_BREAKPOINTS.reviewLabel ? 'Review' : undefined} />
        {canResume && <button type="button" onClick={handleResume} aria-label="Resume agent" title="Resume agent"
          data-testid="grid-resume-button" className="flex h-6 w-6 items-center justify-center rounded-md text-accent-violet-strong hover:bg-accent-violet/10">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
            <path d="M21 3v5h-5" />
          </svg>
        </button>}
        <KebabActions key={node.id} isPinned={node.is_pinned} onTogglePin={handleTogglePin}
          onOpenInExplorer={handleOpenInExplorer} node={node} providerList={providerList}
          isRegenerateDisabled={regen.isRegenerateDisabled} hasRegenerateTargets={regen.hasRegenerateTargets}
          onPickRegenerate={regen.pickRegenerateProvider} onDetails={showDetails} onChanges={showChanges}
          onOpenCircuitRun={openCircuitRun}
          circuitRun={circuitPill && circuitOwnership
            ? { ...circuitPill, runId: circuitOwnership.run_id }
            : null}
          details={<>
            <div className="truncate text-label font-medium text-text-primary" title={node.name}>{node.name}</div>
            <div className="mt-1 text-text-muted">{mesh?.name} · #{node.id} · {node.provider}</div>
            <NodeIdentityDetails
              identity={selectedIdentity}
              includeBaseRef
              testId="grid-node-details-identity"
              className="mt-1 border-t border-border-subtle pt-1"
            />
            {/* Issue #2328 — the kebab details is the header's only git-summary
                surface, so it has to name the difference between "observed
                clean" (nothing rendered, correct) and "the status fetch is
                broken" (one muted line, never a confident zero). The
                failure text rides on `title` so a 240px card keeps its
                layout while the reason stays reachable. */}
            {summary && <div data-testid="git-summary-details" className="mt-1 text-text-muted"
              title={summaryStale ? 'Latest refresh failed — these counts are the last known.' : undefined}>
              <span>{summary.total} changed files{summaryStale ? ' (last known)' : ''} · </span>
              <span className={summary.added ? 'text-accent-green' : 'text-text-muted'}>+{summary.added}</span>{' '}
              <span className={summary.modified ? 'text-accent-amber' : 'text-text-muted'}>~{summary.modified}</span>{' '}
              <span className={summary.deleted ? 'text-accent-red' : 'text-text-muted'}>-{summary.deleted}</span>
            </div>}
            {summaryUnavailable && <div data-testid="git-summary-unavailable" className="mt-1 text-text-muted truncate"
              title={summaryError ? formatError(summaryError) : undefined}>
              Change status unavailable
            </div>}
            {museTelemetry && <ObservedSessionTelemetry telemetry={museTelemetry} />}
            <NodeTokenUseSummary nodeId={node.id} onOpenMesh={showMeshTokenUse} />
          </>} />
        <button type="button" onClick={handleToggleSolo} aria-label={isSingleMode ? 'Restore grid layout' : 'Maximize agent node'}
          title={`${isSingleMode ? 'Restore grid' : 'Maximize'} (${toggleShortcutHint})`}
          className="flex h-6 w-6 items-center justify-center rounded-md text-text-muted hover:bg-bg-base hover:text-text-primary">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={isSingleMode ? 'M9 3v6H3m12 12v-6h6M9 9 3 3m12 12 6 6' : 'M15 3h6v6m0-6-7 7M9 21H3v-6m0 6 7-7'} />
          </svg>
        </button>
        <button type="button" onClick={handleClose} aria-label="Close agent node" title="Close agent node"
          className="flex h-6 w-6 items-center justify-center rounded-md text-text-muted hover:bg-status-error-bg hover:text-status-error transition-colors">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </div>
      {regen.pendingRegenerate && <ConfirmDialog title="Regenerate this node?"
        message={`Agent is currently working. Regenerate with ${regen.pendingRegenerate.providerLabel}?`}
        confirmLabel="Regenerate" onConfirm={regen.confirmRegenerate} onCancel={regen.cancelRegenerate} />}
    </div>
  );
}

/**
 * Compact kebab menu for the right-side header actions. Single-use
 * component — the agent-node header is the only call site, so we
 * inline it here instead of elevating a generic KebabMenu primitive to
 * `src/components/shared/`. If a second consumer ever wants the same
 * shape, lift it then; pattern-match first.
 *
 * Closes on Escape, outside click, or item activation. Reuses the same
 * WAI-ARIA conventions the sidebar's MeshItem menu applies (issue #735):
 * role=menu / role=menuitem / aria-labelledby on the trigger, focus
 * returns to the trigger on close.
 *
 * Why `fixed` positioning rather than `absolute`? The kebab lives
 * inside `<NodeCard>` whose `overflow-hidden` would clip a popover
 * that escapes the card (e.g. when the menu needs to drop *below*
 * the bottom edge of the row). Fixed coordinates are viewport-scoped
 * and unaffected by ancestor overflow. Anchor to the trigger by
 * snapshotting its `getBoundingClientRect` on the toggle click.
 *
 * Issue #1291 — the menu is portaled to `document.body` for the same
 * reason the sidebar's NodeItem/MeshItem menus were in #1290: the
 * GridNodeHeader row nests inside a flex container that can carry a
 * CSS `filter` (the inactive-row brightness hover state on adjacent
 * rows) and inside the GridSplitter, both of which become containing
 * blocks for `position:fixed`. Portaling keeps `top`/`left` anchored
 * to the viewport so the menu renders where the trigger rect says it
 * should, even when the row above is hovered. The `useAnchoredPosition`
 * math above stays the same — viewport pixels are still the right
 * unit because the menu now lives at body level.
 */
interface KebabActionsProps {
  isPinned: boolean;
  onTogglePin: (e: React.MouseEvent) => void;
  onOpenInExplorer: (e: React.MouseEvent) => void;
  node: Pick<AgentNode, 'provider' | 'launch_configuration'>;
  details: React.ReactNode;
  onDetails: () => void;
  onChanges: () => void;
  providerList: SpawnOption[];
  isRegenerateDisabled: boolean;
  hasRegenerateTargets: boolean;
  onPickRegenerate: (providerId: string, providerLabel: string, selection?: RegenerateSelection) => void;
  /** Circuit-owned row: the run to open in the Circuits Probe, or null. */
  circuitRun: { label: string; title: string; className: string; runId: number } | null;
  /** Opens `circuitRun` in the Circuits Probe, scoped to this node's mesh. */
  onOpenCircuitRun: (runId: number) => void;
}

const KEBAB_MIN_WIDTH = 160;

function KebabActions({ isPinned, onTogglePin, onOpenInExplorer, node, providerList, isRegenerateDisabled, hasRegenerateTargets, onPickRegenerate, details, onDetails, onChanges, circuitRun, onOpenCircuitRun }: KebabActionsProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  // Issue #1502 — Regenerate picker submenu via the shared `useSubmenu`
  // hook (same hook drives the sidebar `NodeItem` picker): hover/click
  // opens, ArrowRight opens-and-focuses, ArrowLeft closes, ArrowDown/Up
  // wraps. PR #1796 folded the #1293 arm gate and the diagonal-cursor
  // hover-leave delay into the hook so the kebab and sidebar pickers
  // can't drift on either — the wrapper just binds the four hover
  // handlers it returns. No local submenu state, refs, or modulo
  // loops.
  const regenSubmenu = useSubmenu({
    disabled: isRegenerateDisabled,
    itemCount: (providerList ?? []).length,
  });
  const regenDisabled = isRegenerateDisabled || !hasRegenerateTargets;
  // Stable id linking the trigger to the menu for the WAI-ARIA
  // disclosure pattern (aria-controls). Each header instance owns one
  // kebab, so a module-scoped counter is enough.
  const menuIdRef = useRef(`grid-node-kebab-menu-${Math.random().toString(36).slice(2, 9)}`);
  const menuId = menuIdRef.current;
  const closeAndReturnFocus = () => {
    const trigger = triggerRef.current;
    regenSubmenu.closeSubmenu();
    setOpen(false);
    requestAnimationFrame(() => trigger?.focus());
  };

  const handleToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    regenSubmenu.closeSubmenu();
    setOpen((o) => !o);
  };

  const handleRegenPick = (providerId: string, providerLabel: string, selection?: RegenerateSelection) => {
    regenSubmenu.closeSubmenu();
    closeAndReturnFocus();
    onPickRegenerate(providerId, providerLabel, selection);
  };

  // Issue #814 — converged on the shared `useClickOutside` hook
  // (#492) for the outside-mousedown close path. The hook scopes by
  // `[data-dropdown-for="<menuId>"]` and `menuId` is per-instance
  // (one kebab per agent node), so two open kebabs on different
  // nodes don't interfere. Place `data-dropdown-for={menuId}` on the
  // menu root AND the regenerate submenu so clicks inside either
  // subtree count as "inside" (mirrors `NodeItem`'s parent+submenu
  // scoping, issue #814).
  useClickOutside<string>(open ? menuId : null, () => {
    regenSubmenu.closeSubmenu();
    setOpen(false);
  });

  useAriaMenu({
    rootRef: menuRef,
    activeIndex,
    setActiveIndex,
    onClose: closeAndReturnFocus,
    enabled: open && !regenSubmenu.submenuOpen,
    itemSelector: '[data-aria-menu-item]',
    skipDisabled: true,
  });

  // The shared menu hook owns Escape, Tab, and roving Arrow/Home/End focus.
  // This listener only handles the regenerate submenu's horizontal arrows.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const menu = menuRef.current;
      const active = document.activeElement;
      const inMenu = menu && active instanceof Node && menu.contains(active);
      const inSubmenu = regenSubmenu.submenuContainsFocus();
      if (!inMenu && !inSubmenu) return;
      if (e.key === 'ArrowRight' && inMenu && !inSubmenu) {
        if (active?.getAttribute('aria-haspopup') !== 'dialog') return;
        e.preventDefault();
        regenSubmenu.openSubmenuViaKeyboard();
        return;
      }
      if (e.key === 'ArrowLeft' && (inSubmenu || (inMenu && regenSubmenu.isSubmenuOpen()))) {
        e.preventDefault();
        regenSubmenu.closeSubmenu();
        const trigger = menu?.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
        if (trigger) focusWithoutScroll(trigger);
        return;
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, regenSubmenu]);

  // Fixed-menu anchoring, viewport clamping, and scroll tracking are shared
  // with the PR pill so both title-bar menus follow the same positioning rules.
  useAnchoredPosition(triggerRef, popoverRef, open, { align: 'end' });


  return (
    <>
      <button
        ref={triggerRef}
        data-dropdown-for={menuId}
        type="button"
        onClick={handleToggle}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label="Agent node actions"
        title="Agent node actions"
        className="w-6 h-6 flex items-center justify-center rounded-md text-text-muted hover:text-text-primary hover:bg-bg-base transition-[color,background-color]"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="5" r="1.2" fill="currentColor" />
          <circle cx="12" cy="12" r="1.2" fill="currentColor" />
          <circle cx="12" cy="19" r="1.2" fill="currentColor" />
        </svg>
      </button>
      {open && createPortal(
        <div
          ref={popoverRef}
          id={menuId}
          // Issue #814 — scoped attribute for `useClickOutside`. The
          // menu's per-instance `menuId` ensures sibling kebabs (one per
          // agent node in the grid) don't share the selector.
          data-dropdown-for={menuId}
          className="fixed bg-bg-overlay border border-border-default rounded-md shadow-md animate-scale-in origin-top-right z-[100] py-1"
          style={{ top: 0, left: 0, minWidth: KEBAB_MIN_WIDTH, width: HEADER_TIER_BREAKPOINTS.menuWidth, maxWidth: 'calc(100vw - 16px)' }}
        >
          <div data-testid="grid-node-details" className="mb-1 border-b border-border-subtle px-3 py-2 text-meta">{details}</div>
          <div ref={menuRef} role="menu" aria-label="Agent node actions">
          {/* Issue #1502 — Regenerate row (first, mirrors the sidebar
              context-menu order). Hover or ArrowRight/click opens the
              provider picker submenu pinned with `Current (<label>)` on
              top for in-place kick-start. The submenu opens to the LEFT
              (`right-full`) so it does not cover Maximize/Close on the
              trailing edge. Same `data-dropdown-for` scoping as the parent so
              `useClickOutside` treats both as "inside".

              PR #1796 (diagonal-cursor UX) — the wrapper binds the
              shared `useSubmenu` hover handlers (arm gate + 120 ms
              cancellable close delay) and the picker below uses a
              wider `-mr-2` overlap (mirror of the sidebar's `-ml-2`)
              so a diagonal cursor path into a higher picker row
              rarely trips `mouseleave` in the first place. The
              earlier bridge element was removed after review. */}
          <div
            role="presentation"
            className="relative"
            onPointerOver={regenSubmenu.onPointerOver}
            onMouseEnter={regenSubmenu.onMouseEnter}
            onMouseLeave={regenSubmenu.onMouseLeave}
          >
            <button
              role="menuitem" data-aria-menu-item
              aria-haspopup="dialog"
              aria-expanded={regenSubmenu.submenuOpen}
              disabled={regenDisabled}
              onClick={() => {
                if (regenDisabled) return;
                regenSubmenu.setSubmenuOpen(true);
              }}
              title={
                isRegenerateDisabled
                  ? 'Regenerate unavailable while node is in this state'
                  : !hasRegenerateTargets
                    ? 'No providers are available on this mesh'
                    : 'Pick a Model Provider for this node (including current to kick-start)'
              }
              data-testid="grid-regenerate-trigger"
              className="w-full text-left px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                <path d="M21 3v5h-5" />
                <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                <path d="M3 21v-5h5" />
              </svg>
              Regenerate
              <span aria-hidden="true" className="ml-auto">▸</span>
            </button>
            {regenSubmenu.submenuOpen && (
              <div
                ref={regenSubmenu.submenuRef}
                role="dialog"
                aria-label="Choose a launch option to regenerate"
                data-testid="grid-regenerate-submenu"
                data-dropdown-for={menuId}
                // PR #1796 — wider overlap (`-mr-2`, 8 px) absorbs a
                // shallow horizontal cursor wobble from the trigger
                // into the picker without crossing the wrapper's
                // hit-area edge. Mirror of the sidebar picker's
                // `-ml-2`. Negative margin-right pulls the picker's
                // right edge 8 px to the RIGHT of `right-full`, into
                // the trigger's area.
                className="absolute right-full top-0 -mr-2 min-w-[200px] bg-bg-overlay border border-border-default rounded-md shadow-md py-1 z-[101]"
                onMouseDown={(e) => e.stopPropagation()}
              >
                <RegenerateProviderMenu
                  providers={providerList}
                  currentProviderId={node.launch_configuration?.id ?? node.provider}
                  currentConfiguration={node.launch_configuration}
                  onClose={closeAndReturnFocus}
                  onPick={handleRegenPick}
                  submenuTestId="grid-regenerate-submenu"
                />
              </div>
            )}
          </div>
          <button
            role="menuitem" data-aria-menu-item
            onClick={(e) => { closeAndReturnFocus(); onOpenInExplorer(e); }}
            className="w-full text-left px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover flex items-center gap-2"
          >
            <FolderOpenIcon className="w-3 h-3" />
            Open in file explorer
          </button>
          <button
            role="menuitem" data-aria-menu-item
            aria-pressed={isPinned}
            onClick={(e) => { closeAndReturnFocus(); onTogglePin(e); }}
            className="w-full text-left px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover flex items-center gap-2"
          >
            <PinIcon filled={isPinned} />
            {isPinned ? 'Unpin node' : 'Pin node'}
          </button>
          <button type="button" role="menuitem" data-aria-menu-item
            onClick={() => { closeAndReturnFocus(); onDetails(); }}
            className="w-full border-t border-border-subtle px-3 py-1.5 text-left text-label text-text-secondary hover:bg-bg-card-hover">Agent node details</button>
          <button type="button" role="menuitem" data-aria-menu-item
            onClick={() => { closeAndReturnFocus(); onChanges(); }}
            className="w-full px-3 py-1.5 text-left text-label text-text-secondary hover:bg-bg-card-hover">View changes</button>
          {/* Circuit ownership link: opens the Circuits Probe on this exact
              run. Rendered as a menu item (not the old static pill)
              so it is keyboard-reachable and closes the menu on activation. */}
          {circuitRun !== null && (
            <button type="button" role="menuitem" data-aria-menu-item
              data-testid="circuit-run-pill"
              title={circuitRun.title}
              onClick={() => {
                closeAndReturnFocus();
                onOpenCircuitRun(circuitRun.runId);
              }}
              className={`w-full border-t border-border-subtle px-3 py-1.5 text-left text-label hover:bg-bg-card-hover ${circuitRun.className}`}
            >
              {circuitRun.label}
            </button>
          )}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
