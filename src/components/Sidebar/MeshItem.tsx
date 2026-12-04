import { memo, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { Mesh } from '../../stores/meshStore';
import { useAgentNodeStore, type AgentNode } from '../../stores/agentNodeStore';
import { getMeshColor } from '../../lib/meshColors';
import { enterMesh } from '../../lib/navigation';
import { PROBE_TAB_DEFINITIONS } from '../../lib/probeContext';
import { LayoutGridIcon } from '../Probe/probeIcons';
import { TOOL_DISCOVERY_TILES } from '../CommandOmnibar/toolDiscovery';
import { openInFileManager, type MeshHealth } from '../../lib/tauri';
import { runMeshSync, useMeshSyncCompletion } from '../../lib/meshSyncFeedback';
import { addToast, useToastStore } from '../../stores/toastStore';
import {
  concernsMeshPath,
  subscribeMeshSyncWarnings,
} from '../../lib/streams/meshSyncWarningStream';
import { useGitBranchStatus } from '../../hooks/useGitBranchStatus';
import { useMeshHealth } from '../../hooks/useMeshHealth';
import { useMeshGitHubUrl } from '../../hooks/useMeshGitHubUrl';
import { useElementVisibility } from '../../hooks/useElementVisibility';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useAriaMenu } from '../../hooks/useAriaMenu';
import { focusWithoutScroll, useSubmenu } from '../../hooks/useSubmenu';
import { dropdownId } from '../../lib/dropdownId';
import { getNodeStatusConfig, needsAgentAttention } from '../../lib/status';
import { NodeCluster } from './NodeCluster';
import type { NodeActivityCluster } from '../../lib/nodeActivities';
import { NodeCreationForm } from './NodeCreationForm';
import { useUIStore } from '../../stores/uiStore';
import { MeshRecolorModal } from '../Mesh/MeshRecolorModal';
import type { SpawnOption } from '../../lib/groups';
import { OpenExternalIcon } from '../shared/OpenExternalIcon';
import { FolderOpenIcon } from '../shared/FolderOpenIcon';
import { formatError } from '../../lib/errorUtils';
import {
  effectiveRootBuildCommand,
  effectiveRootRunCommand,
  launchMeshRootAction,
  meshRootActionLabel,
  type MeshRootCommandAction,
} from '../../lib/meshCommands';

const MESH_TOOL_TABS = TOOL_DISCOVERY_TILES.map(tile => tile.tab).filter(tab =>
  PROBE_TAB_DEFINITIONS[tab].lens === 'mesh' || tab === 'sessions',
);
const MENU_ROW_CLASS = 'w-full text-left px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover flex items-center gap-2';
const MENU_ICON_CLASS = 'size-3.5 shrink-0';

/// Build the tooltip text for the sidebar drift `!` badge. Lists the
/// reasons in priority order — hostage first (it blocks a restore), then
/// drift, then dirty / unpushed. Mirrors the issue spec's "what to fix
/// first" priority.
function buildDriftTooltip(health: MeshHealth): string {
  const lines: string[] = [];
  if (health.base_branch_holder) {
    const h = health.base_branch_holder;
    const localBase = health.local_base_branch ?? 'main';
    lines.push(`${localBase} held by ${h.name} — click to fix`);
  }
  if (health.is_drifted) {
    const localBase = health.local_base_branch ?? 'base';
    const current = health.current_branch ?? `detached @ ${health.current_short_sha}`;
    lines.push(`Root on ${current}, base is ${localBase}`);
  }
  if (health.is_dirty) lines.push('uncommitted changes');
  if (health.unpushed_ahead > 0) {
    lines.push(`${health.unpushed_ahead} unpushed commit${health.unpushed_ahead === 1 ? '' : 's'}`);
  }
  return lines.join('\n');
}

interface MeshItemProps {
  mesh: Mesh;
  isSelected: boolean;
  isDropdownOpen: boolean;
  /** A spawn for this mesh is in flight — the `+ ▾` cluster shows
   *  "Spawning…" and disables to prevent duplicate nodes. */
  isSpawning: boolean;
  /** Issue #1939 — the mesh sits in the sidebar's inactive band (no open
   *  nodes). Presentational only: dimmed text with the colour bar
   *  suppressed. Structure, height, and every affordance (spawn, reorder,
   *  context menu) are unchanged. Optional so existing call sites are
   *  unaffected; absent means active. */
  dimmed?: boolean;
  providerList: SpawnOption[];
  onSelectMesh: (id: number) => void;
  onNewNode: (mesh: Mesh) => void;
  onSelectProvider: (mesh: Mesh, providerId: string, useWorktree?: boolean, configurationId?: string, loginId?: string) => void;
  /** Paired agents share one Node Activity card, and the sidebar clusters them
   *  under a connector rail so the pairing is visible here too. Derived in
   *  `Sidebar` from the same `activityRootId` resolver the grid uses (via
   *  `clusterActivityNodes`), so the two surfaces cannot disagree about
   *  membership. Replaces the flat `meshNodes` list; each cluster carries its
   *  own ordered members. */
  nodeClusters: NodeActivityCluster[];
  onActivateNode: (id: number) => void;
  onDeleteNode: (e: React.MouseEvent, nodeId: number) => void;
  getDefaultProvider: (meshId: number) => Promise<string>;
  /**
   * Issue #767 — the drift `!` badge routes to the 🌳 Worktree Manager
   * tab (where the HealthBlock + Restore/Free actions live), not to
   * the ⚙️ Properties tab. The Properties tab is purely configuration
   * and has no recovery controls.
   */
  onOpenWorktreesProbe: (meshId: number) => void;
}

/// Issue #1748 — the sidebar re-rendered every row on every node update:
/// `Sidebar` maps all meshes on each store change, so without memo every
/// `MeshItem` (and through it every `NodeItem`) re-rendered on any node
/// patch. The comparator below bails out unless this mesh's own data
/// changed. `nodeClusters` is compared element-wise (not by array identity):
/// `Sidebar`'s grouped map rebuilds the per-mesh arrays on each store
/// update while the store's shallow reconciliation (issue #1384) preserves
/// per-node references, so identical member references mean "nothing in
/// this mesh changed". All callbacks come from `Sidebar`'s `useCallback`
/// set, so reference equality on them holds in the steady state.
function sameClusterLists(left: NodeActivityCluster[], right: NodeActivityCluster[]): boolean {
  return left.length === right.length && left.every((cluster, index) => {
    const other = right[index];
    return cluster.root === other.root
      && cluster.paired === other.paired
      && cluster.handGrouped === other.handGrouped
      && cluster.members.length === other.members.length
      && cluster.members.every((node, memberIndex) => node === other.members[memberIndex]);
  });
}

function areMeshItemPropsEqual(previous: MeshItemProps, next: MeshItemProps): boolean {
  return (
    previous.mesh === next.mesh
    && previous.isSelected === next.isSelected
    && previous.isDropdownOpen === next.isDropdownOpen
    && previous.isSpawning === next.isSpawning
    && previous.dimmed === next.dimmed
    && previous.providerList === next.providerList
    && sameClusterLists(previous.nodeClusters, next.nodeClusters)
    && previous.onSelectMesh === next.onSelectMesh
    && previous.onNewNode === next.onNewNode
    && previous.onSelectProvider === next.onSelectProvider
    && previous.onOpenWorktreesProbe === next.onOpenWorktreesProbe
    && previous.onActivateNode === next.onActivateNode
    && previous.onDeleteNode === next.onDeleteNode
    && previous.getDefaultProvider === next.getDefaultProvider
  );
}

export const MeshItem = memo(MeshItemView, areMeshItemPropsEqual);

/// A mesh counts as hot when any member needs the user or errored.
function isHotMesh(nodes: readonly AgentNode[]): boolean {
  return nodes.some((node) => needsAgentAttention(node.status) || node.status === 'error');
}

function MeshItemView({
  mesh,
  isSelected,
  isDropdownOpen,
  isSpawning,
  dimmed = false,
  providerList,
  onSelectMesh,
  onNewNode,
  onSelectProvider,
  nodeClusters,
  onActivateNode,
  onDeleteNode,
  getDefaultProvider,
  onOpenWorktreesProbe,
}: MeshItemProps) {
  const chatActive = useUIStore(s => isSelected && s.viewMode === 'chat');
  // The colour bar IS the reorder handle (click = picker, drag = reorder)
  // through the same dnd-kit context the sidebar provides. The 5px
  // pointer-sensor grace in `Sidebar` lets clicks pass through; the
  // press-position guard in `handleBarClick` swallows the stray click a
  // real drag leaves behind.
  const {
    setNodeRef,
    transform,
    transition,
    isDragging,
    attributes,
    listeners,
  } = useSortable({ id: mesh.id });
  // Click-vs-drag on the bar: AT-style activation (`detail === 0`, no pointer
  // sequence) always opens the picker, so a stale press record can never
  // affect it; a mouse release within 5px of the recorded press is a picker
  // click; anything further travelled means a drag just ran and the trailing
  // click is swallowed. The record needs no clearing: the next pointerdown
  // always overwrites it, and a bar click with no recorded press cannot be a
  // drag remnant (a real press always precedes it). Every branch stops
  // propagation — the swallowed branch must not bubble up and select the mesh.
  // (jsdom + userEvent cannot drive clicks through attached dnd-kit
  // activators, so the click path is covered by fireEvent-sequence tests here
  // and by a real CDP click in the dev-view steps.)
  const pressPos = useRef<{ x: number; y: number } | null>(null);

  const handleBarClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (e.detail === 0) {
      setRecolorOpen(true);
      return;
    }
    const start = pressPos.current;
    pressPos.current = null;
    if (!start) {
      setRecolorOpen(true);
      return;
    }
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) <= 5) {
      setRecolorOpen(true);
    }
  };
  // Keyboard parity for the merged bar. dnd-kit's KeyboardSensor claims
  // Enter and Space as its pickup keys, so Enter is intercepted here to
  // open the picker (what the pre-merge round swatch button did) and every
  // other key is chained straight to the sensor activator — Space still
  // picks the row up for keyboard reordering.
  const handleBarKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      setRecolorOpen(true);
      return;
    }
    listeners?.onKeyDown?.(e);
  };
  const meshColor = useMemo(() => getMeshColor(mesh.id, mesh.color), [mesh.id, mesh.color]);
  const [recolorOpen, setRecolorOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const cardVisible = useElementVisibility(cardRef);
  const setCardRef = useCallback((element: HTMLDivElement | null) => {
    cardRef.current = element;
    setNodeRef(element);
  }, [setNodeRef]);
  const gitPath = cardVisible ? mesh.path : null;
  const gitMeshId = cardVisible ? mesh.id : null;
  const { branchStatus, refresh: refreshBranchStatus } = useGitBranchStatus(gitPath);
  const { health } = useMeshHealth(gitMeshId, gitPath);
  const behind = branchStatus?.behind ?? 0;

  // Flat, de-duplicated member list across clusters (a node appears once —
  // as root or member — but dedupe by id so future cluster shapes stay safe).
  const members = useMemo(() => {
    const seen = new Set<number>();
    const out: AgentNode[] = [];
    for (const cluster of nodeClusters) {
      for (const node of cluster.members) {
        if (!seen.has(node.id)) {
          seen.add(node.id);
          out.push(node);
        }
      }
    }
    return out;
  }, [nodeClusters]);

  // Hot meshes (attention or error) start expanded; quiet ones start as one
  // line. Nodes often arrive after first mount (store hydration), so heat is
  // tracked continuously until the user touches the toggle — afterwards the
  // toggle owns the state and heat changes never fight the user.
  const [expanded, setExpanded] = useState(() => isHotMesh(members));
  const userToggled = useRef(false);
  useEffect(() => {
    if (!userToggled.current && isHotMesh(members)) setExpanded(true);
  }, [members]);
  const toggleExpanded = useCallback(() => {
    userToggled.current = true;
    setExpanded((v) => !v);
  }, []);

  // What the user currently has open, as this row sees it: the id of the
  // active agent when that agent lives in this mesh, else nothing. The row
  // owns this bit instead of taking it from `Sidebar` as a prop — the same
  // seam `NodeItem` uses for its own `isActive` — so activating an agent
  // re-renders only the two affected rows rather than every memo in the
  // list. The selector returns an id or `null`, so zustand skips the render
  // for the rows that hold no open agent.
  const openNodeId = useAgentNodeStore((s) => {
    const id = s.activeNodeId;
    return id !== null && s.nodesById[id]?.mesh_id === mesh.id ? id : null;
  });

  // Opening a mesh or one of its agents reveals the row. Both signals are
  // read on the RISING EDGE — a newly opened agent, or a mesh that just
  // became the selected one — so the row also opens when the app mounts with
  // a mesh or agent already open (both refs start empty), while a deliberate
  // collapse of the row the user is already looking at survives every later
  // re-render instead of springing open again. `userToggled` is left alone:
  // opening something is not the user taking the row over, so a collapse
  // they made still outweighs the heat effect above.
  const lastOpenNodeRef = useRef<number | null>(null);
  useEffect(() => {
    if (openNodeId === null) {
      lastOpenNodeRef.current = null;
      return;
    }
    if (openNodeId === lastOpenNodeRef.current) return;
    lastOpenNodeRef.current = openNodeId;
    setExpanded(true);
  }, [openNodeId]);
  const wasSelectedRef = useRef(false);
  useEffect(() => {
    if (isSelected && !wasSelectedRef.current) setExpanded(true);
    wasSelectedRef.current = isSelected;
  }, [isSelected]);

  // Failure-only sync indicator (no always-on button): syncs are automatic
  // (background sync per ADR 0020 + spawn-time auto-sync), so a permanent
  // header button duplicated the Regenerate icon for an action the user
  // rarely needs. The badge appears ONLY when this mesh's sync state is
  // unresolved — it may be going stale — and the card has no textual status
  // line, so the badge is itself the retry affordance.
  //
  // Two independent sources light it, and it is the UNION of both:
  //   - `spawnSyncFailed`: a `mesh-sync-warning` event from the automatic
  //     spawn-time sync (local state, this component's own event subscription);
  //   - `syncAttention`: an unresolved "Needs attention" item for this mesh.
  // The second is read from the store rather than held locally because the
  // user can now retry from the Notifications probe. A sync the row did not
  // start still resolves that item, and a purely local flag would leave the
  // badge lit next to a mesh that is demonstrably in sync.
  const [spawnSyncFailed, setSpawnSyncFailed] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const syncAttention = useToastStore(s => s.notifications.some(n =>
    n.action?.kind === 'mesh-sync-failure' && n.action.path === mesh.path && !n.action.resolution));
  const syncFailed = spawnSyncFailed || syncAttention;

  // Light the failure icon only for THIS mesh: the event is app-global and
  // carries the mesh path that failed, so the owner module
  // (`lib/streams/meshSyncWarningStream`) matches it through the same
  // path-normalisation helper every other mesh-scoped subscriber uses
  // (slash/case/worktree-aware). A successful sync below clears it.
  useEffect(() => subscribeMeshSyncWarnings((warning) => {
    if (concernsMeshPath(warning, mesh.path)) {
      setSpawnSyncFailed(true);
    }
  }), [mesh.path]);

  // A sync can be run from two places this row does not control — the
  // Notifications probe's Retry button and the omnibar's bulk command — and
  // both of the things this row owns are component-local: the spawn-warning
  // flag above, and the behind-count cached by `useGitBranchStatus`. Reacting
  // to the published outcome is what keeps a retry from the card from leaving
  // a mesh that has moved showing a stale count, or a mesh that is in sync
  // still showing a lit badge. The row's own retries publish the same outcome,
  // so this is the only place either update happens.
  //
  // The two signals are applied separately on purpose. Verification ends the
  // problem: it clears the badge. "The refs may have changed" ends staleness:
  // it re-reads the behind-count. That one is deliberately pessimistic rather
  // than a claim about what ran — a failed sync cannot say whether `git fetch`
  // reached upstream, failed mid-flight, or was never spawned at all, and the
  // manual fetch runs without `--atomic`, so a failure can leave some
  // remote-tracking refs updated. Re-reading costs one IPC call; the ref this
  // count is measured against having moved silently costs the user the truth.
  // Only a provable no-fetch — a mesh with no remote — skips the
  // refresh.
  const completion = useMeshSyncCompletion(s => s.completions[mesh.path]);
  const lastHandled = useRef(0);
  const pendingBranchStatusRefresh = useRef(false);
  useEffect(() => {
    const revision = completion?.revision ?? 0;
    if (revision !== lastHandled.current) {
      lastHandled.current = revision;
      if (completion?.verified) setSpawnSyncFailed(false);
      if (completion?.refsMayHaveChanged) pendingBranchStatusRefresh.current = true;
    }
    if (!cardVisible || !pendingBranchStatusRefresh.current) return;
    pendingBranchStatusRefresh.current = false;
    refreshBranchStatus();
  }, [cardVisible, completion, refreshBranchStatus]);

  // One sync path behind both entry points: the failure badge in the header
  // and "Force sync from upstream" in the context menu. Both now report the
  // outcome: `git_sync`'s result carries a status, so a toast always says what
  // happened and a sync that left the mesh unresolved also raises a "Needs
  // attention" item, which `syncAttention` above reads.
  //
  // This handler applies nothing itself. `runMeshSync` publishes the outcome and
  // the completion effect above owns both the badge and the behind-count, so a
  // retry started here and one started from the Notifications probe take the
  // identical path — and a mesh with no remote, which publishes no completion,
  // correctly costs no branch-status read.
  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await runMeshSync({ name: mesh.name, path: mesh.path });
    } finally {
      setSyncing(false);
    }
  };

  const handleSelectNode = useCallback((nodeId: number) => {
    onActivateNode(nodeId);
  }, [onActivateNode]);

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  // Issue #735 — the menu container ref lets us measure its rendered size
  // for clamping.
  //
  // Issue #837 — keyboard nav (Escape/Tab/Arrow/Home/End + auto-focus on
  // open) is the shared `useAriaMenu` hook below.
  const menuRef = useRef<HTMLDivElement>(null);
  // Issue #2464 — the mesh title is the row's keyboard-selectable control,
  // so it is also where the context menu returns focus. The header div it
  // replaced carried `tabIndex={-1}`: focusable, but inert — Enter and
  // Space on it had no effect, which is the trap the issue reports.
  const meshTitleRef = useRef<HTMLButtonElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const toolsTriggerRef = useRef<HTMLButtonElement>(null);
  const toolsMenuId = `mesh-tools-${mesh.id}`;
  const tools = useSubmenu({ disabled: false, itemCount: MESH_TOOL_TABS.length });
  const { submenuOpen, submenuRef } = tools;
  const { url: githubUrl } = useMeshGitHubUrl(gitMeshId, gitPath);
  const [menuGithubUrl, setMenuGithubUrl] = useState<string | null>(null);
  useEffect(() => {
    if (contextMenu && githubUrl) setMenuGithubUrl(githubUrl);
  }, [contextMenu, githubUrl]);

  const rootActions = useMemo<MeshRootCommandAction[]>(() => {
    const actions: MeshRootCommandAction[] = [{ kind: 'terminal' }];
    if (effectiveRootBuildCommand(mesh)) actions.push({ kind: 'build' });
    if (effectiveRootRunCommand(mesh)) actions.push({ kind: 'run' });
    for (const command of mesh.custom_commands ?? []) actions.push({ kind: 'custom', command });
    return actions;
  }, [mesh]);
  const manageCommandsIndex = 1 + rootActions.length;
  const toolsMenuIndex = manageCommandsIndex + 1;
  const syncMenuIndex = toolsMenuIndex + 1;
  const githubMenuIndex = syncMenuIndex + 1;

  const runRootAction = async (action: MeshRootCommandAction) => {
    closeContextMenu();
    try {
      await launchMeshRootAction(mesh, action);
    } catch (error) {
      addToast('Mesh command', `Could not start ${meshRootActionLabel(action)}. ${formatError(error)}`);
    }
  };

  // Issue #735 — close the menu and return focus to the row. Used by
  // Escape and any menuitem click so the user's focus stays predictable
  // across menu interactions. The `requestAnimationFrame` runs after the
  // unmount so the title ref is still attached when the focus() lands.
  //
  // Issue #2464 — focus lands on the mesh title, the one control in the
  // row that a keyboard user can actually activate, so the user can carry
  // straight on from the menu instead of sitting on a focusable-but-inert
  // row.
  const closeContextMenu = () => {
    const trigger = meshTitleRef.current;
    tools.closeSubmenu();
    setContextMenu(null);
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  };

  const closeTools = () => {
    tools.closeSubmenu();
    focusWithoutScroll(toolsTriggerRef.current);
  };

  const handleToolsKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case 'ArrowLeft':
      case 'Escape':
        closeTools();
        break;
      case 'ArrowDown':
      case 'ArrowUp':
        tools.stepSubmenuFocus(event.key === 'ArrowDown' ? 1 : -1);
        break;
      case 'Home':
      case 'End': {
        const items = submenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
        if (items) focusWithoutScroll(items[event.key === 'Home' ? 0 : items.length - 1]);
        break;
      }
      default:
        return;
    }
    if (tools.submenuContainsFocus()) document.activeElement?.scrollIntoView?.({ block: 'nearest' });
    event.preventDefault();
    event.stopPropagation();
  };

  const openMeshFolder = async () => {
    closeContextMenu();
    try {
      await openInFileManager(mesh.path);
    } catch (error) {
      addToast('Mesh', `Could not open the folder for ${mesh.name}. ${String(error)}`);
    }
  };

  // Issue #837 — the WAI-ARIA keyboard handler + auto-focus on open
  // are the shared `useAriaMenu` hook. The hook attaches the
  // document-level keydown listener only while `enabled` is true
  // (gated on `contextMenu` being open) and re-runs the auto-focus
  // layout effect on every open flip — so `closeContextMenu()`'s
  // trigger-focus return is the only thing left here.
  useAriaMenu({
    rootRef: menuRef,
    itemSelector: ':scope > [role="menuitem"], :scope > [role="presentation"] > [role="menuitem"]',
    activeIndex,
    setActiveIndex,
    onClose: closeContextMenu,
    enabled: !!contextMenu,
    // Force-sync remains visible while a sync is running, but shouldn't
    // take focus or interrupt arrow navigation during that interval.
    skipDisabled: true,
  });

  // Issue #814 — outside-mousedown close goes through the shared
  // `useClickOutside` hook. `mesh.id` scopes the selector so two
  // sidebar meshes with open context menus don't interfere.
  //
  // Issue #1264 — prefix the selector with the surface tag so a
  // mesh-keyed context menu can't collide with a node-keyed context
  // menu on the same numeric id (both autoincrement from the same
  // SQLite sequence, so collisions are routine). Mirrors the prefix
  // applied in `NodeItem` and the Terminal context menu.
  useClickOutside<string>(contextMenu ? dropdownId('mesh', mesh.id) : null, () => closeContextMenu());

  // Issue #735 — viewport clamping. Runs after the menu mounts so we can
  // read its rendered size; pushes the position back into state if it
  // would overflow the right or bottom edge. `useLayoutEffect` keeps the
  // adjustment off-screen so the user never sees the over-large position.
  //
  // Issue #837 — this `setState` repositioning shape is OUT OF SCOPE for
  // the shared `useViewportClamp` hook (which only handles `translateY`).
  // The mesh context menu is anchored at the right-click point (not at a
  // trigger), so a `transform` doesn't help — we need to rewrite the
  // `{x, y}` state object. Leaving it alone keeps the behaviour
  // identical to pre-#837.
  useLayoutEffect(() => {
    if (!contextMenu) return;
    const el = menuRef.current;
    if (!el) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const MARGIN = 4;
    const nextX = Math.max(MARGIN, Math.min(contextMenu.x, vw - el.offsetWidth - MARGIN));
    const nextY = Math.max(MARGIN, Math.min(contextMenu.y, vh - el.offsetHeight - MARGIN));
    if (nextX === contextMenu.x && nextY === contextMenu.y) return;
    setContextMenu({ x: nextX, y: nextY });
  }, [contextMenu, menuGithubUrl]);

  useLayoutEffect(() => {
    const submenu = submenuRef.current;
    const wrapper = toolsTriggerRef.current?.parentElement;
    const menu = menuRef.current;
    if (!contextMenu || !submenu || !wrapper || !menu) return;

    const position = () => {
      const margin = 4;
      const x = contextMenu.x + menu.clientLeft + wrapper.offsetLeft;
      const y = contextMenu.y + menu.clientTop + wrapper.offsetTop;
      const maxX = window.innerWidth - submenu.offsetWidth - margin;
      const maxY = window.innerHeight - submenu.offsetHeight - margin;
      const right = x + wrapper.offsetWidth;
      const preferredX = right <= maxX ? right : x - submenu.offsetWidth;
      submenu.style.left = `${Math.max(margin, Math.min(preferredX, maxX)) - x}px`;
      submenu.style.top = `${Math.max(margin, Math.min(y, maxY)) - y}px`;
    };
    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [contextMenu, menuGithubUrl, submenuOpen, submenuRef]);

  const dotSummary = useMemo(() => {
    if (members.length === 0) return 'No agents yet';
    const labels = members.map((node) => getNodeStatusConfig(node).label);
    return `${members.length} agent${members.length === 1 ? '' : 's'}: ${labels.join(', ')}`;
  }, [members]);

  const drifted = !!health && (health.is_drifted || health.base_branch_holder !== null);

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  return (
    <div
      ref={setCardRef}
      style={style}
      // Stable seam for the sidebar's row-level tests and e2e steps.
      data-mesh-card={mesh.id}
      className={`mb-1.5 rounded-lg border bg-bg-card/60 ${drifted ? 'border-status-warning/40' : 'border-border-subtle'}`}
    >
      {/* Two-line header. Line 1 is identity + actions; line 2 is status
          (dots + count, no textual labels) and doubles as the expand toggle,
          so no chevron takes up horizontal space. */}
      {/* Header is a plain clickable container like the pre-merge row
          (issue #735) and it carries no role, so the bar/dots/drift/sync/
          spawn buttons nested inside are valid interactive descendants.
          Issue #2464 — it also carries no tabindex: the old `tabIndex={-1}`
          made the header a focusable-but-inert stop (Enter and Space on it
          had no effect), and the keyboard-selectable control is the mesh
          title below. */}
      <div
        onClick={() => onSelectMesh(mesh.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          tools.closeSubmenu();
          setMenuGithubUrl(githubUrl);
          setContextMenu({ x: e.clientX, y: e.clientY });
        }}
        className={`rounded-lg px-1.5 pt-1.5 pb-1 cursor-pointer transition-colors ${
          isSelected ? 'bg-bg-card' : 'hover:bg-bg-card-hover/60'
        }`}
      >
        <div className="flex items-stretch gap-2">
          {/* The vertical bar is picker AND reorder handle: click opens the
              colour picker, drag reorders the mesh. Hover fattens the bar and
              shows the grab cursor so the handle reads with no extra chrome. */}
          <button
            type="button"
            {...attributes}
            {...listeners}
            onPointerDown={(e) => {
              // Chain the sensor activator, then record the press for the
              // click-vs-drag guard in `handleBarClick`.
              listeners?.onPointerDown?.(e);
              pressPos.current = { x: e.clientX, y: e.clientY };
            }}
            onKeyDown={handleBarKeyDown}
            onClick={handleBarClick}
            title={`Drag to reorder ${mesh.name} · click or Enter to change mesh colour`}
            aria-label={`Change mesh colour for ${mesh.name} — Enter to open, Space to pick up for reordering`}
            // Issue #727, same documented trade as the pre-merge drag
            // handle: announce the bar as "sortable" (a positional item that
            // can be reordered) rather than dnd-kit's default "draggable".
            aria-roledescription="sortable"
            className="group/bar flex w-[24px] shrink-0 cursor-grab active:cursor-grabbing items-center justify-center rounded-md hover:bg-bg-card-hover self-stretch"
          >
            <span
              aria-hidden="true"
              style={{ backgroundColor: dimmed ? 'transparent' : meshColor.hex }}
              className={`w-[3px] self-stretch rounded-sm border border-border-strong transition-[width] group-hover/bar:w-[6px] ${dimmed ? 'opacity-30' : ''}`}
            />
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              {/* Issue #2464 — the mesh title IS the row's select control.
                  It used to be a non-focusable span, so the row had no
                  keyboard-reachable way to invoke `onSelectMesh`: Tab
                  visited the bar, the badges and the spawn button and
                  skipped selection entirely. As a button it takes focus in
                  the Tab order, activates on Enter and Space, and carries
                  `aria-current` while its mesh is the selected one.
                  `stopPropagation` keeps the header's own click handler
                  from selecting the mesh a second time. The `id` stays the
                  context menu's `aria-labelledby` anchor. */}
              <button
                type="button"
                id={`mesh-item-name-${mesh.id}`}
                ref={meshTitleRef}
                onClick={(e) => { e.stopPropagation(); onSelectMesh(mesh.id); }}
                aria-current={isSelected ? 'true' : undefined}
                // Issue #2774 — this button IS the row's select control, so it
                // carries the desktop 24x24 CSS-pixel minimum hit area in
                // BOTH dimensions. `text-label` is 13px at 1.45 line-height
                // (18.85px), so the old inline button was 18.84px high and
                // easy to miss. The name moved into a span because a flex
                // button does not `truncate` its own text: the ellipsis needs
                // a block child with `min-w-0` inside the button's content
                // box. The hover wash stays on the header row, so hovering
                // the title leaves the selected fill in place.
                className={`flex min-h-[24px] min-w-[24px] flex-1 items-center text-left cursor-pointer font-sans font-semibold text-label ${dimmed ? 'text-text-muted' : 'text-text-primary'}`}
              >
                <span className="min-w-0 truncate">{mesh.name}</span>
              </button>
              {drifted && (
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); onOpenWorktreesProbe(mesh.id); }}
                  title={buildDriftTooltip(health!)}
                  aria-label={`Mesh health issue for ${mesh.name}`}
                  className="text-micro font-bold text-status-warning bg-status-warning/15 hover:bg-status-warning/30 rounded-md px-1.5 leading-[18px] transition-colors shrink-0"
                >
                  !
                </button>
              )}
              {behind > 0 && (
                <span
                  title={`${behind} commit${behind === 1 ? '' : 's'} behind upstream`}
                  className="text-micro font-semibold text-status-warning leading-none tabular-nums shrink-0"
                >
                  ↓{behind}
                </span>
              )}
              {syncFailed && (
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); void handleSync(); }}
                  disabled={syncing}
                  title="Last sync from upstream failed — click to retry."
                  aria-label={`Sync failed for ${mesh.name} — click to retry`}
                  className="text-status-error hover:text-text-primary transition-colors shrink-0 disabled:opacity-50"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={syncing ? 'animate-spin' : ''}>
                    <polyline points="23 4 23 10 17 10" />
                    <polyline points="1 20 1 14 7 14" />
                    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10" />
                    <path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14" />
                  </svg>
                </button>
              )}
            </div>
            {/* Status subtitle: smaller dots + count, and the whole line
                toggles expansion. */}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); toggleExpanded(); }}
              aria-expanded={expanded}
              aria-label={expanded ? `Hide agents for ${mesh.name}` : `Show agents for ${mesh.name}`}
              title={expanded ? `Hide agents for ${mesh.name}` : `Show agents for ${mesh.name}`}
              // Issue #2774 — the expansion toggle is a compact desktop
              // control, so it carries the same 24x24 CSS-pixel minimum as
              // the title above it. `text-micro` is 10px at 1.4 line-height
              // (14px) plus the two 1px paddings = 16px high, which is why
              // it was easy to activate by accident. `mt-1` (4px) replaces
              // the old `mt-px`, so the two adjacent hit areas are visibly
              // separated rather than one pixel apart.
              className="mt-1 flex min-h-[24px] min-w-[24px] w-full items-center gap-1 rounded-md pr-1 text-left hover:bg-bg-card-hover/60 transition-colors"
            >
              {members.length > 0 ? (
                <span role="img" aria-label={dotSummary} className="inline-flex items-center gap-[3px]">
                  {members.map((node) => {
                    const config = getNodeStatusConfig(node);
                    return (
                      <span
                        key={node.id}
                        aria-hidden="true"
                        title={`${node.name} — ${config.title}`}
                        className={`h-1.5 w-1.5 rounded-full ${config.bgColor}`}
                      />
                    );
                  })}
                </span>
              ) : (
                <span className="min-w-0 truncate text-micro text-text-muted" title="No agents yet">No agents yet</span>
              )}
              {members.length > 0 && (
                <span className="text-micro text-text-muted tabular-nums">{members.length}</span>
              )}
              <span aria-hidden="true" className={`inline-block shrink-0 text-2xs text-text-muted transition-transform ${expanded ? 'rotate-90' : ''}`}>▸</span>
            </button>
          </div>
          <div className="flex min-w-0 max-w-1/2 shrink-0 flex-col items-end justify-center">
            <button type="button" title={`Open mesh chat for ${mesh.name}`} aria-label={`Open mesh chat for ${mesh.name}`}
              aria-pressed={chatActive}
              onClick={e => { e.stopPropagation(); enterMesh(mesh.id, { view: 'chat' }); }}
              className={`grid min-h-[24px] min-w-[24px] shrink-0 place-items-center rounded-md hover:bg-bg-card-hover hover:text-accent-cyan ${chatActive ? 'text-accent-cyan' : 'text-text-secondary'}`}>
              <svg aria-hidden width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                <path d="M20 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3z" /><path d="M8 8h8M8 12h6" />
              </svg>
            </button>
            <NodeCreationForm
              mesh={mesh}
              isDropdownOpen={isDropdownOpen}
              isSpawning={isSpawning}
              providers={providerList}
              onToggleDropdown={onNewNode}
              onSelectProvider={onSelectProvider}
              getDefaultProvider={getDefaultProvider}
            />
          </div>
        </div>
      </div>

      {/* Agent nodes within this mesh, clustered by Node Activity so paired
          agents read as one card with sub-agents. A lone node renders as a
          bare row with no rail. Enclosed in this mesh's own card and shown
          only while expanded (the dots line above toggles it). */}
      {expanded && members.length > 0 && (
        <div className="mx-2 mb-1.5 border-t border-border-subtle pt-1.5">
          {nodeClusters.map((cluster) => (
            <NodeCluster
              key={cluster.root.id}
              cluster={cluster}
              meshColor={meshColor}
              providerList={providerList}
              onSelectNode={handleSelectNode}
              onDeleteNode={onDeleteNode}
            />
          ))}
        </div>
      )}

      {recolorOpen && (
        <MeshRecolorModal
          meshId={mesh.id}
          meshName={mesh.name}
          currentColor={meshColor.hex}
          onClose={() => setRecolorOpen(false)}
        />
      )}

      {/* Context menu — periphery actions.
          Portaled to `document.body` so `position:fixed` is not
          retargeted by this row's dnd-kit `transform` (sortable
          containing block). */}
      {contextMenu && createPortal(
        <div
          ref={menuRef}
          // Issue #814 — scoped attribute for `useClickOutside`. `mesh.id`
          // ensures sibling meshes' menus don't satisfy this menu's
          // "inside" check.
          // Issue #1264 — prefix with the surface tag so a mesh-keyed
          // menu can't collide with a node- or terminal-keyed menu that
          // shares the same numeric id.
          data-dropdown-for={dropdownId('mesh', mesh.id)}
          // Issue #735 — WAI-ARIA `menu` role; `aria-labelledby` points at
          // the mesh-name span added above so screen readers can announce
          // the menu's accessible name. Viewport clamping happens in the
          // `useLayoutEffect` above; `style={{ top, left }}` reflects the
          // potentially-repositioned coordinates.
          role="menu"
          aria-labelledby={`mesh-item-name-${mesh.id}`}
          className="fixed bg-bg-overlay border border-border-default rounded-md shadow-md animate-scale-in origin-top-left z-[100] py-1 min-w-[180px] max-w-[calc(100vw-8px)]"
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onFocus={(e) => {
            if (!toolsTriggerRef.current?.parentElement?.contains(e.target)) tools.closeSubmenu();
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
        >
          <button
            role="menuitem"
            tabIndex={activeIndex === 0 ? 0 : -1}
            onClick={() => void openMeshFolder()}
            className={MENU_ROW_CLASS}
          >
            <FolderOpenIcon className={MENU_ICON_CLASS} />
            Open Folder in File Explorer
          </button>
          {rootActions.map((action, index) => (
            <button
              key={`${action.kind}:${action.kind === 'custom' ? action.command.name : index}`}
              role="menuitem"
              tabIndex={activeIndex === index + 1 ? 0 : -1}
              onClick={() => void runRootAction(action)}
              className={MENU_ROW_CLASS}
            >
              <span aria-hidden="true" className={`${MENU_ICON_CLASS} text-center`}>›</span>
              {action.kind === 'terminal' ? 'Open terminal at mesh root' : meshRootActionLabel(action)}
            </button>
          ))}
          <button
            role="menuitem"
            tabIndex={activeIndex === manageCommandsIndex ? 0 : -1}
            onClick={() => {
              closeContextMenu();
              enterMesh(mesh.id, { probeTab: 'properties' });
            }}
            className={MENU_ROW_CLASS}
          >
            <span aria-hidden="true" className={`${MENU_ICON_CLASS} text-center`}>⋯</span>
            Manage commands…
          </button>
          <div
            role="presentation"
            className="relative"
            onPointerOver={tools.onPointerOver}
            onMouseEnter={tools.onMouseEnter}
            onMouseLeave={() => {
              if (!tools.submenuContainsFocus()) tools.onMouseLeave();
            }}
          >
            <button
              ref={toolsTriggerRef}
              id={`${toolsMenuId}-trigger`}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={submenuOpen}
              aria-controls={submenuOpen ? toolsMenuId : undefined}
              tabIndex={activeIndex === toolsMenuIndex ? 0 : -1}
              onFocus={() => setActiveIndex(toolsMenuIndex)}
              onClick={tools.openSubmenuViaKeyboard}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  tools.openSubmenuViaKeyboard();
                } else if (e.key === 'ArrowLeft' && submenuOpen) {
                  e.preventDefault();
                  closeTools();
                }
              }}
              className={MENU_ROW_CLASS}
            >
              <LayoutGridIcon className={MENU_ICON_CLASS} />
              Tools
              <span aria-hidden="true" className="ml-auto">▸</span>
            </button>
            {submenuOpen && (
              <div
                ref={submenuRef}
                id={toolsMenuId}
                role="menu"
                aria-labelledby={`${toolsMenuId}-trigger`}
                onKeyDown={handleToolsKeys}
                className="absolute z-10 w-max max-w-[calc(100vw-8px)] max-h-[calc(100vh-8px)] overflow-y-auto bg-bg-overlay border border-border-default rounded-md shadow-md py-1"
              >
                {MESH_TOOL_TABS.map(tab => {
                  const { icon: Icon, label } = PROBE_TAB_DEFINITIONS[tab];
                  return (
                    <button
                      key={tab}
                      role="menuitem"
                      tabIndex={-1}
                      className={MENU_ROW_CLASS}
                      onClick={() => { closeContextMenu(); enterMesh(mesh.id, { probeTab: tab }); }}
                    >
                      <Icon className={MENU_ICON_CLASS} />
                      {label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <button
            role="menuitem"
            tabIndex={activeIndex === syncMenuIndex ? 0 : -1}
            onClick={() => { closeContextMenu(); void handleSync(); }}
            disabled={syncing}
            className={`${MENU_ROW_CLASS} disabled:opacity-50`}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={syncing ? 'animate-spin' : ''}>
              <polyline points="23 4 23 10 17 10"/>
              <polyline points="1 20 1 14 7 14"/>
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10"/>
              <path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14"/>
            </svg>
            {syncing ? 'Syncing…' : 'Force sync from upstream'}
          </button>
          {menuGithubUrl && (
            <button
              role="menuitem"
              tabIndex={activeIndex === githubMenuIndex ? 0 : -1}
              onClick={() => {
                closeContextMenu();
                openUrl(menuGithubUrl).catch(console.error);
              }}
              className={MENU_ROW_CLASS}
            >
              <OpenExternalIcon className={MENU_ICON_CLASS} />
              View on GitHub
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
