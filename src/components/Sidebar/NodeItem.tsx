import type { RegenerateSelection } from '../../lib/regenerate';
import { memo, useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { SignalHealthBadge } from '../shared/SignalHealthBadge';
import { getNodeStatusConfig, hasLimitedLiveStatus, isSignalHealthProblem, signalCapabilitiesForNode } from '../../lib/status';
import { canResumeSuspendedNode, hasLostConversation } from '../../lib/suspended';
import { MissingSessionIdBadge } from '../shared/MissingSessionIdBadge';
import { getMeshColor } from '../../lib/meshColors';
import type { SpawnOption } from '../../lib/groups';
import { isPageNode, useBrowserStore } from '../../stores/browserStore';
import { BrowserIcon } from '../shared/BrowserIcon';
import { ProviderIcon } from '../Providers/ProviderIcon';
import { RegenerateProviderMenu } from '../Providers/RegenerateProviderMenu';
import { InlineEditableText } from '../shared/InlineEditableText';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { useContextMenu } from '../../hooks/useContextMenu';
import { useRegenerateAction } from '../../hooks/useRegenerateAction';
import { useSubmenu } from '../../hooks/useSubmenu';
import { dropdownId } from '../../lib/dropdownId';
import { addToast } from '../../stores/toastStore';
import { formatError } from '../../lib/errorUtils';
import { getCircuitNodePresentation, hasActiveCircuitOwnership } from '../../lib/circuitNodePresentation';
import { NodeStatusGlyph } from '../shared/NodeStatusGlyph';
import { PinIcon, PinnedNodeMarker } from '../shared/PinIcon';
import { NodeGlanceHoverCard } from '../shared/NodeGlanceCard';
import { useNodeGlance } from '../../hooks/useNodeGlance';
import { getNodeGlance } from '../../lib/tauri/agentNode';
import { nodeProviderHoverTitle } from '../../lib/nodeLaunchHover';
import { nodeIdentity } from '../../lib/nodeIdentity';
import { copyIdentityValue } from '../shared/CopyValueButton';
import type { AgentNode } from '../../types/generated/AgentNode';

// Issue #776 — Regenerate is the entry point for the new "restart this
// node" flow wired up in ticket 03 of #774. We disable it (rather than
// hide it) for statuses where a fresh `spawn_agent` IPC would race the
// in-flight spawn or the backend would reject it. Greyed-out is more
// discoverable than hidden and lets the tooltip explain *why* the
// action is unavailable. `suspended` was removed from this list when
// user-driven recovery for Suspended nodes shipped — the Regenerate
// picker now reuses the existing `decide_resume` rule (same harness
// + `cli_session_id` → resume; else fresh), and the orchestrator
// branches on `should_skip_kill_for_regenerate` to avoid the
// unconditional `on_idle` tail clobbering Suspended→Idle.
//
// The gate itself, the confirm state machine (#778), and the IPC
// dispatch all live in `useRegenerateAction` (shared with
// `GridNodeHeader`, issue #1502) so the two surfaces stay in lockstep.

interface NodeItemProps {
  node: AgentNode;
  meshColor: ReturnType<typeof getMeshColor>;
  /**
   * Issue #774 / ticket 03 — the Spawn Options available on this mesh.
   * Issue #1502 — the Regenerate submenu renders this list INCLUDING
   * the node's current provider (pinned on top as `Current (<label>)`
   * for in-place kick-start); absent or empty means the submenu has
   * nothing to offer and the parent Regenerate row stays visible but
   * greyed-out (the user can still see the affordance exists).
   */
  providerList?: SpawnOption[];
  // Issue #1748 — id-keyed stable handlers (not per-row closures), so the
  // memo comparator below can cover every function prop by reference.
  onSelectNode: (nodeId: number, meshId: number, focusTerminal?: boolean) => void;
  onDeleteNode: (e: React.MouseEvent, nodeId: number) => void;
  overlapMarker?: string | null;
}

/// Issue #1748 — every sidebar row re-rendered on every node update because
/// `NodeItem` was a plain component receiving fresh per-row closures from
/// `MeshItem` on each pass. The comparator below covers every prop by
/// reference: the node entity itself (the store's shallow reconciliation in
/// issue #1384 preserves the reference for untouched nodes), the row
/// visuals (`meshColor`), the Regenerate menu targets (`providerList`), and
/// the id-keyed handlers (`onSelectNode`/`onDeleteNode`, stable because
/// `MeshItem` binds ids at most once via `useCallback` and forwards the
/// delete action unchanged). Active styling is NOT a prop — the row
/// subscribes to its own active bit below, so flipping the active node
/// re-renders only the two affected rows instead of every memo in the list.
function areNodeItemPropsEqual(previous: NodeItemProps, next: NodeItemProps): boolean {
  return (
    previous.node === next.node
    && previous.meshColor === next.meshColor
    && previous.providerList === next.providerList
    && previous.onSelectNode === next.onSelectNode
    && previous.onDeleteNode === next.onDeleteNode
    && previous.overlapMarker === next.overlapMarker
  );
}

export const NodeItem = memo(NodeItemView, areNodeItemPropsEqual);

/** Hover dwell before a row's Node Glance opens, and grace before it closes. */
const GLANCE_OPEN_DELAY_MS = 500;
const GLANCE_CLOSE_DELAY_MS = 150;

function NodeItemView({ node, providerList, onSelectNode, onDeleteNode, overlapMarker }: NodeItemProps) {
  const identity = nodeIdentity(node);
  const worktreeBranchSlug = identity.isWorktree ? identity.worktreeSlug : null;
  const signalCapabilities = signalCapabilitiesForNode(node, providerList);
  const limitedLiveStatus = hasLimitedLiveStatus(signalCapabilities);
  const providerHoverTitle = nodeProviderHoverTitle(node);
  const config = getNodeStatusConfig(node, signalCapabilities);
  // Issue #1748 — the row owns its active bit (a per-id boolean) instead of
  // receiving `isActive` through `MeshItem`. Flipping the active node then
  // re-renders only the rows whose bit actually changed; every other row's
  // selector result is identical and zustand skips the render.
  const isActive = useAgentNodeStore((s) => s.activeNodeId === node.id);
  const showsOnlyPage = useBrowserStore((s) => isPageNode(node.id, s));
  const circuitOwnership = useAgentNodeStore((s) => s.circuitOwnerships[node.id]);
  const circuitPresentation = getCircuitNodePresentation(node, circuitOwnership);
  const isCircuitManaged = hasActiveCircuitOwnership(circuitOwnership);
  const lostConversation = hasLostConversation(node, isCircuitManaged);
  const renameAgentNode = useAgentNodeStore((s) => s.renameAgentNode);
  const spawnAgent = useAgentNodeStore((s) => s.spawnAgent);
  // Issue #1306 — "Start Fresh" escape hatch for error nodes with stale session IDs.
  const restartFreshAgent = useAgentNodeStore((s) => s.restartFreshAgent);
  // Pin/Unpin (wayfinder #982 / #985) — the shared store action is the
  // sole mutation path; `node.is_pinned` drives this item's label/icon.
  const toggleNodePinned = useAgentNodeStore((s) => s.toggleNodePinned);
  // Closing a node first runs a worktree safety check that can take seconds on
  // a large repo; until it resolves the row stays on screen, so show a spinner
  // (and stop reacting to clicks) rather than letting the click look ignored.
  const isClosing = useAgentNodeStore((s) => s.closingNodeIds.has(node.id));
  // 'error' is the false-positive status the app-exit / post-pump race
  // leaves behind (see agent/spawn.rs:419-438 vs lib.rs:247-253) — the
  // user never got a chance to actually use the node, so the
  // meaningful action is "retry the spawn", not "delete". The store's
  // spawnAgent passes `cli_session_id` as the resume argument, so a
  // click re-attempts the same --resume the failed auto-resume tried.
  const showRestart = node.status === 'error';
  // Issue #1306 — "Start Fresh" affordance: shown alongside Restart when
  // the node is in Error AND has a cli_session_id (i.e. the session that
  // caused the failure is actually captured). Without cli_session_id the
  // Restart button already starts fresh; the extra button would be a no-op.
  const showStartFresh = node.status === 'error' && node.cli_session_id != null;

  // Same status (`Suspended`) covers two cases that need different
  // affordances:
  //   1. Crash-recovery resume — the agent DID run, captured a
  //      `cli_session_id`, and was parked by `recover_from_crash`
  //      (`session_lifecycle.rs`). The Resume button re-attempts the
  //      resume via `spawn_agent`.
  //   2. Circuit compatibility gate — the node was parked at creation,
  //      no agent ever ran, so `cli_session_id` is NULL. The Circuit's
  //      "Approve Sandbox Run" action is the recovery surface; a generic
  //      Resume click here would surface "no CLI session ID is
  //      stored" as a toast.
  // The data column (`cli_session_id`) is the disambiguator — see the
  // shared `canResumeSuspendedNode` helper for the predicate source of
  // truth (used by both `NodeItem` and `GridNodeHeader`).
  const showResume = canResumeSuspendedNode(node);

  const triggerRef = useRef<HTMLDivElement>(null);
  // Issue #774 / ticket 03 + #1502 — Regenerate picker submenu state and
  // keyboard contract live in the shared `useSubmenu` hook (same hook
  // drives the header kebab submenu): hover/click opens via `setOpen`,
  // ArrowRight opens-and-focuses via `openViaKeyboard`, ArrowLeft closes,
  // ArrowDown/Up wraps via `step`. The hook also owns the #1293 arm
  // gate (pointerover precedes mouseenter) and the diagonal-cursor
  // hover-leave delay — the wrapper just binds the four hover handlers
  // it returns, so the sidebar and kebab pickers never diverge. The
  // picker itself renders the node's current provider pinned on top
  // (`Current (<label>)`, in-place kick-start) followed by alternates
  // grouped by `group_key`.
  const regen = useRegenerateAction(node, providerList);
  const { isRegenerateDisabled, hasRegenerateTargets } = regen;
  const regenSubmenu = useSubmenu({
    disabled: isRegenerateDisabled,
    itemCount: (providerList ?? []).length,
  });

  const contextMenu = useContextMenu({
    surface: 'node',
    id: node.id,
    returnFocusRef: triggerRef,
    submenu: regenSubmenu,
  });

  type ContextMenuAction = 'regenerate' | 'startFresh' | 'pin' | 'copyBranch';
  const menuActions: ContextMenuAction[] = useMemo(
    () => [
      'regenerate',
      ...(showStartFresh ? (['startFresh'] as const) : []),
      'pin',
      ...(worktreeBranchSlug ? (['copyBranch'] as const) : []),
    ],
    [showStartFresh, worktreeBranchSlug],
  );

  // Issue #774 — invoke `regenerate_agent_node` with the chosen
  // provider and close the menu. The disabled gate mirrors the trigger
  // so a programmatic `.click()` can't bypass it; the confirm state
  // machine and IPC dispatch live in `useRegenerateAction`.
  const pickProvider = (providerId: string, providerLabel: string, selection?: RegenerateSelection) => {
    if (isRegenerateDisabled || !hasRegenerateTargets) return;
    contextMenu.close();
    regen.pickRegenerateProvider(providerId, providerLabel, selection);
  };

  // Node Glance: hovering a row for a moment shows what the agent is doing
  // without opening its terminal. Nothing is read until the card opens.
  const [glanceOpen, setGlanceOpen] = useState(false);
  const glanceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const glance = useNodeGlance(node.id, glanceOpen, getNodeGlance);
  const scheduleGlance = (open: boolean) => {
    clearTimeout(glanceTimer.current);
    glanceTimer.current = setTimeout(() => setGlanceOpen(open), open ? GLANCE_OPEN_DELAY_MS : GLANCE_CLOSE_DELAY_MS);
  };
  const closeGlance = () => {
    clearTimeout(glanceTimer.current);
    setGlanceOpen(false);
  };
  useEffect(() => () => clearTimeout(glanceTimer.current), []);
  // Issue #1748 — bind the row's ids here, inside the body that already
  // executes per render, so `MeshItem` can pass the id-keyed handlers
  // straight through without allocating per-row closures of its own.
  const handleSelect = (focusTerminal = true) => onSelectNode(node.id, node.mesh_id, focusTerminal);
  const handleDelete = (e: React.MouseEvent) => onDeleteNode(e, node.id);

  return (
    <div
      ref={triggerRef}
      data-session-item
      data-session-id={node.id}
      // `tabIndex={-1}` makes the row programmatically focusable so
      // the menu can return focus to its trigger on Escape, without
      // putting the row in the natural Tab order.
      tabIndex={-1}
      onClick={isClosing ? undefined : () => { closeGlance(); handleSelect(); }}
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') scheduleGlance(true); }}
      onPointerLeave={() => scheduleGlance(false)}
      aria-describedby={glanceOpen ? `node-glance-${node.id}` : undefined}
      onContextMenu={(e) => {
        closeGlance();
        contextMenu.openAt(e);
      }}
      aria-busy={isClosing}
      className={`
        pl-3 pr-1 py-1.5 rounded-md text-meta mb-0.5 flex items-center gap-2 group/node
        ${isClosing ? 'opacity-50 pointer-events-none cursor-default' : 'cursor-pointer'}
        ${isActive ? 'bg-bg-selection text-text-primary' : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}
      `}
    >
      <NodeStatusGlyph
        shape={config.glyph}
        colorClass={config.color}
        statusLabel={config.label}
        statusTitle={config.title}
        circuit={circuitPresentation}
      />
      {/* Issue #1364 §3 — node-level status-reporting fault (see GridNodeHeader). */}
      {isSignalHealthProblem(node.signal_health, signalCapabilities) && <SignalHealthBadge compact health={node.signal_health} capabilities={signalCapabilities} />}
      {showsOnlyPage
        ? <BrowserIcon title="Web page" className="h-3 w-3 opacity-90" />
        : <ProviderIcon providerId={node.provider} title={limitedLiveStatus ? `${providerHoverTitle}: limited live status` : providerHoverTitle} className="h-3 w-3 opacity-90" />}
      <div className="min-w-0 flex-1 flex flex-col">
      <InlineEditableText
        // `id` anchors the menu's `aria-labelledby` to a name-only
        // span (not the whole row, whose textContent would include
        // icons + the inline menu). Mirrors MeshItem's
        // `mesh-item-name-${id}` (issue #735).
        id={`node-item-name-${node.id}`}
        value={node.name}
        ariaLabel={`Rename ${node.name}`}
        onActivate={() => { closeGlance(); handleSelect(false); }}
        onCommit={(next) => {
          renameAgentNode(node.id, next).catch((err) => {
            addToast('Rename failed', formatError(err), 'error');
          });
        }}
        className="min-w-0 truncate text-text-primary font-sans text-left text-label"
      />
      </div>
      {overlapMarker && (
        <span
          role="img"
          aria-label={overlapMarker}
          title={overlapMarker}
          data-testid="node-overlap-marker"
          className="shrink-0 rounded-full border border-status-warning/50 bg-status-warning/15 px-1 text-micro font-bold leading-[14px] text-status-warning"
        >
          !
        </span>
      )}
      {node.is_pinned && <PinnedNodeMarker onMeshTint />}
      {lostConversation && <MissingSessionIdBadge compact />}
      {showRestart && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            spawnAgent(node.id, node.provider).catch((err) => {
              addToast('Restart failed', formatError(err), 'error');
            });
          }}
          className="h-[24px] w-[24px] shrink-0 flex items-center justify-center rounded-md text-text-secondary hover:text-status-warning hover:bg-bg-card-hover text-micro transition-colors"
          title={
            node.cli_session_id != null
              ? 'Retry resume with existing session'
              : 'Restart agent'
          }
          aria-label={
            node.cli_session_id != null
              ? `Retry resume for ${node.name}`
              : `Restart ${node.name}`
          }
          data-testid="restart-button"
        >
          ↻
        </button>
      )}
      {showResume && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            // `spawnAgent` reads `cli_session_id` from the store row and
            // passes it as the `resume` arg. For adapters that don't
            // support resume (OpenCode, Terminal) the backend now falls
            // through to Fresh (spawn.rs:supports_resume fall-through)
            // instead of erroring; for adapters that DO, the captured
            // `cli_session_id` is honoured.
            spawnAgent(node.id, node.provider).catch((err) => {
              addToast('Resume failed', formatError(err), 'error');
            });
          }}
          className="h-[24px] w-[24px] shrink-0 flex items-center justify-center rounded-md text-text-secondary hover:text-accent-violet-strong hover:bg-bg-card-hover text-micro transition-colors"
          title="Resume agent"
          aria-label={`Resume ${node.name}`}
          data-testid="resume-button"
        >
          ↻
        </button>
      )}
      {isClosing ? (
        <span
          className="h-[24px] w-[24px] shrink-0 text-text-secondary text-micro flex items-center justify-center"
          title="Closing…"
          aria-label="Closing"
        >
          <span className="inline-block h-3 w-3 animate-spin rounded-full border border-current border-t-transparent" />
        </span>
      ) : (
        <button
          type="button"
          onClick={handleDelete}
          className="h-[24px] w-[24px] shrink-0 flex items-center justify-center rounded-md text-text-secondary hover:text-status-error hover:bg-bg-card-hover transition-colors"
          title="Delete node"
          aria-label={`Delete ${node.name}`}
        >
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M3 3l6 6M9 3l-6 6" />
          </svg>
        </button>
      )}

      {/* Issue #776 — context menu (Regenerate entry point).
          `onMouseDown stopPropagation` keeps row clicks from bubbling
          to the document-level close handler when the user clicks an
          item (otherwise the click would close the menu AND fire the
          row's `onSelect`).
          Portaled to `document.body` so `position:fixed` stays in
          viewport coordinates. Issue #1293 also fixed the row's
          `hover:brightness-125` (a CSS `filter` that creates a
          containing block for `fixed` descendants) — the row now
          uses CSS-variable hover backgrounds. */}
      {contextMenu.isOpen && createPortal(
        <div
          {...contextMenu.menuProps}
          aria-labelledby={`node-item-name-${node.id}`}
          className="fixed bg-bg-overlay border border-border-default rounded-md shadow-md animate-scale-in origin-top-left z-[100] py-1 min-w-[180px]"
        >
          {/* Issue #774 — Regenerate submenu container. The wrapper
              div binds the shared `useSubmenu` hover handlers so the
              cursor can move from the parent button into the submenu
              (positioned to the right) without the L-shaped hit-area
              gap triggering a close. Hovering opens the picker;
              clicking the parent opens it (tap/touch parity, and the
              only way to open on a keyboard `ArrowRight`).

              Issue #1293 — the hook's `onMouseEnter` only opens when
              the cursor crossed into the wrapper (armed via the
              preceding `onPointerOver`), so a synchronous
              mount-time `mouseenter` from Chromium under an existing
              cursor is ignored. Click and `ArrowRight` stay
              immediate because they don't go through `mouseenter`.

              PR #1796 (diagonal-cursor UX) — `onMouseLeave` arms a
              cancellable 120 ms close delay (configurable on the
              hook); the wider `-ml-2` overlap on the picker below
              shrinks the L-shaped gap so most diagonal cursor paths
              never trip `mouseleave` in the first place. */}
          <div
            role="presentation"
            className="relative"
            onPointerOver={regenSubmenu.onPointerOver}
            onMouseEnter={regenSubmenu.onMouseEnter}
            onMouseLeave={regenSubmenu.onMouseLeave}
          >
            <button
              // Roving tabindex — only the active item is in the Tab
              // order. The Regenerate item is disabled for the
              // "race-the-spawn / backend-rejects" statuses (see
              // `REGENERATE_DISABLED_STATUSES`) AND when the picker
              // has no providers at all to offer. The click handler
              // short-circuits as a second guard so a programmatic
              // .click() can't bypass the disabled state.
              role="menuitem"
              aria-haspopup="dialog"
              aria-expanded={regenSubmenu.submenuOpen}
              tabIndex={menuActions[contextMenu.activeIndex] === 'regenerate' ? 0 : -1}
              disabled={isRegenerateDisabled || !hasRegenerateTargets}
              onClick={() => {
                if (isRegenerateDisabled || !hasRegenerateTargets) return;
                // Always open — never toggle. The submenu also opens
                // on hover via the wrapper's `onMouseEnter`; toggling
                // here would close the picker the moment a real user
                // (or `userEvent.click` in tests) clicks the row
                // they just hovered. To close, the user moves the
                // cursor away (`onMouseLeave`) or presses Escape.
                regenSubmenu.setSubmenuOpen(true);
              }}
              title={
                isRegenerateDisabled
                  // Use the raw status name rather than `config.label`
                  // so the tooltip stays lowercase and consistent with the
                  // other machine status names (e.g. "while suspended").
                  ? `Regenerate unavailable while ${node.status}`
                  : !hasRegenerateTargets
                    ? 'No providers are available on this mesh'
                    : regenSubmenu.submenuOpen
                      ? 'Hide provider picker'
                      : 'Pick a Model Provider for this node (including current to kick-start)'
              }
              data-testid="regenerate-trigger"
              className="w-full text-left px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/>
                <path d="M21 3v5h-5"/>
                <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/>
                <path d="M3 21v-5h5"/>
              </svg>
              Regenerate
              {/* ▸ marks this as a submenu entry point — the picker
                  opens on hover / ArrowRight / click. Spacer pushes
                  the glyph to the right edge to match the WAI-ARIA
                  pattern. */}
              <span aria-hidden="true" className="ml-auto">▸</span>
            </button>
            {/* Issue #774 — provider picker submenu. Positioned
                absolutely to the right of the parent (-ml-2 overlaps
                by 2px so a shallow horizontal cursor wobble from the
                trigger into the picker stays inside the wrapper's hit
                area). The dialog contains the search field and browse menu.
                Rows render via the shared
                `RegenerateProviderMenu` (current pinned on top for
                in-place kick-start, then alternates grouped by
                harness) so the sidebar and `GridNodeHeader` pickers
                never drift.

                PR #1796 (diagonal-cursor UX) — the wider overlap
                (`-ml-2`, 8 px) plus the 120 ms cancellable
                hover-leave delay in `useSubmenu` is the entire fix.
                The earlier L-shaped-gap bridge element from the
                first revision was removed after review: JSDOM
                doesn't enforce CSS hit-testing so the bridge's
                tests passed without ever proving it helped in a
                real browser, and the timer + overlap is the
                standard, sufficient answer. `onMouseDown
                stopPropagation` mirrors the parent menu — without
                it, a click inside the submenu bubbles to the
                document-level mousedown handler and the menu
                closes BEFORE the button's onClick fires. */}
            {regenSubmenu.submenuOpen && (
              <div
                ref={regenSubmenu.submenuRef}
                role="dialog"
                aria-label="Choose a launch option to regenerate"
                data-testid="regenerate-submenu"
                // Issue #814 — same scoped attribute as the parent menu
                // so `useClickOutside` treats clicks inside the
                // submenu as "inside" (closing on a sub-internal click
                // would make the picker un-clickable).
                // Issue #1264 — same surface prefix as the parent
                // menu so the `useClickOutside` selector resolves
                // across both the parent and submenu.
                data-dropdown-for={dropdownId('node', node.id)}
                className="absolute left-full top-0 -ml-2 min-w-[200px] bg-bg-overlay border border-border-default rounded-md shadow-md py-1 z-[101]"
                onMouseDown={(e) => e.stopPropagation()}
              >
                <RegenerateProviderMenu
                  providers={providerList ?? []}
                  currentProviderId={node.launch_configuration?.id ?? node.provider}
                  currentConfiguration={node.launch_configuration}
                  onClose={contextMenu.close}
                  onPick={pickProvider}
                />
              </div>
            )}
          </div>
          {/* Issue #1306 — "Start Fresh" context menu action: available when
              the node is in Error status and has a captured cli_session_id.
              Allows the user to explicitly discard the dead session ID and boot
              fresh without having to delete the node or switch providers. */}
          {showStartFresh && (
            <button
              type="button"
              role="menuitem"
              tabIndex={menuActions[contextMenu.activeIndex] === 'startFresh' ? 0 : -1}
              onClick={() => {
                contextMenu.close();
                restartFreshAgent(node.id).catch((err) => {
                  addToast('Start Fresh failed', formatError(err), 'error');
                });
              }}
              title="Discard stale session and boot a fresh agent"
              data-testid="context-start-fresh"
              className="w-full text-left px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover flex items-center gap-2"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
              Start Fresh
            </button>
          )}
          {/* Pin/Unpin (wayfinder #982 / #985) — one conditional top-level
              action next to Regenerate; label and icon reflect the node's
              current is_pinned rather than rendering two items. Same menu
              contract as Regenerate: role=menuitem, roving tabindex,
              close-and-return-focus on activation. */}
          <button
            type="button"
            role="menuitem"
            aria-pressed={node.is_pinned}
            tabIndex={menuActions[contextMenu.activeIndex] === 'pin' ? 0 : -1}
            onClick={(event) => {
              event.stopPropagation();
              contextMenu.close();
              toggleNodePinned(node.id).catch((err) => {
                addToast('Pin toggle failed', formatError(err), 'error');
              });
            }}
            title={node.is_pinned ? 'Remove this node from the Pinned grid' : 'Keep this node in the Pinned grid'}
            data-testid="pin-toggle"
            className="w-full text-left px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover flex items-center gap-2"
          >
            <PinIcon size={14} filled={node.is_pinned} />
            {node.is_pinned ? 'Unpin node' : 'Pin node'}
          </button>
          {worktreeBranchSlug && (
            <button
              type="button"
              role="menuitem"
              tabIndex={menuActions[contextMenu.activeIndex] === 'copyBranch' ? 0 : -1}
              onClick={(event) => {
                event.stopPropagation();
                contextMenu.close();
                void copyIdentityValue(worktreeBranchSlug, 'branch name');
              }}
              title="Copy the immutable branch name of this worktree"
              data-testid="context-copy-branch"
              className="w-full text-left px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover flex items-center gap-2"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="8" y="8" width="12" height="12" rx="2" />
                <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
              </svg>
              Copy branch name
            </button>
          )}
        </div>,
        document.body,
      )}

      {glanceOpen && !contextMenu.isOpen && triggerRef.current && (
        <NodeGlanceHoverCard
          anchor={triggerRef.current}
          id={`node-glance-${node.id}`}
          name={node.name}
          nodeId={node.id}
          identity={identity}
          state={glance}
          onPointerEnter={() => clearTimeout(glanceTimer.current)}
          onPointerLeave={() => scheduleGlance(false)}
        />
      )}

      {/* Issue #778 — confirmation dialog for running-node Regenerate.
          State lives in `useRegenerateAction` (shared with the header);
          both Confirm and Cancel clear it, so the Modal's window-level
          Escape listener arms/unarms with the dialog itself (no
          Escape-stealing risk against agent CLIs). */}
      {regen.pendingRegenerate && (
        <ConfirmDialog
          title="Regenerate this node?"
          message={`Agent is currently working. Regenerate with ${regen.pendingRegenerate.providerLabel}?`}
          confirmLabel="Regenerate"
          onConfirm={regen.confirmRegenerate}
          onCancel={regen.cancelRegenerate}
        />
      )}
    </div>
  );
}
