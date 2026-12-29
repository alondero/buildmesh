/**
 * Execution layer for the Command Omnibar (wayfinder #1371, task #1411).
 *
 * The indexers (#1410) emit stable item ids — `node:12`, `mesh:3`,
 * `command:open-settings`, `spawn:<option>:<mesh>`, `issue:<mesh>:<n>`,
 * `pull:<mesh>:<n>`, `probe-in-mesh:<tab>:<mesh>` — and this module is the
 * single place that maps an id to the app action it stands for. Keeping
 * the routing out of the component makes it unit-testable without
 * rendering React and keeps the palette a pure "search + select" surface.
 *
 * Every Mesh-scoped route — the "Go to Mesh: <name>" entry (#2077) and the
 * destination routes — enters Mesh scope through the navigation intent
 * `navigation.enterMesh`, so a palette action that names a Mesh always
 * resolves the same scope the sidebar and the title-bar picker do. Ordering
 * still matters for the destination routes: the scope is entered BEFORE the
 * destination opens, because a Mesh-lens destination resolves its subject
 * from `selectedMeshId`. Opening first would leave it reading the Mesh the
 * user did not ask for.
 *
 * Modal opens go through `uiStore` (`cheatsheetOpen` / `appSettingsOpen` /
 * `remoteAccessOpen`), the same source of truth App's `?` key and TitleBar's
 * header buttons already use — no window-event side channel.
 */
import { openLink } from '../../lib/openLink';
import type { Mesh } from '../../types/generated/Mesh';
import type { ViewMode } from '../../stores/uiStore';
import type { SpawnOption } from '../../lib/groups';
import { currentTheme, setTheme, type ThemeName } from '../../lib/theme';
import { mapBackendProviders } from '../../lib/groups';
import { addToast } from '../../stores/toastStore';
import { classifySyncResult, noteSyncOutcome, outcomeOf, raiseSyncAttention, reportSyncError, SYNC_PROVIDER } from '../../lib/meshSyncFeedback';
import * as api from '../../lib/tauri';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { enterMesh, enterMeshChat, focusNode } from '../../lib/navigation';
import { useUIStore } from '../../stores/uiStore';
import {
  PROBE_TAB_DEFINITIONS,
  PROBE_TAB_ORDER,
  type ProbeTab,
} from '../../lib/probeContext';
import { requestIssueNavigation } from '../../lib/omnibar/issueNavigation';
import { enterMeshGrid } from '../../lib/gridShortcuts';
import { startTemporaryMesh } from '../../lib/temporaryMesh';
import { TROUBLESHOOTING_URL, USER_GUIDE_URL } from '../../lib/helpSupport';

/** Everything `executeOmnibarItem` needs beyond the stores themselves. */
export interface OmnibarActionContext {
  /** The live mesh list — needed to resolve spawn and git-sync targets. */
  meshes: Mesh[];
  /** The live spawn options (harnesses) — needed to resolve spawn targets. */
  spawnOptions: SpawnOption[];
  setViewMode: (mode: ViewMode) => void;
  openProbeTab: (tab: ProbeTab) => void;
  /** Optional first-turn prompt for a spawn item (issue #1413). */
  initialPrompt?: string;
}

/**
 * Run the built-in command behind a `command:<id>` item. Returns false for
 * an unknown id (a catalog/store drift the tests pin) so callers can ignore
 * it deliberately rather than silently.
 */
export function runOmnibarCommand(id: string, ctx: OmnibarActionContext): boolean {
  switch (id) {
    case 'toggle-theme':
      setTheme((currentTheme() === 'light' ? 'dark' : 'light') as ThemeName);
      return true;
    case 'view-single':
    case 'view-pinned':
    // #1609 — no view-mode command needs a sidebar round-trip: each one is
    // the plain setViewMode path, and the "jump to the search box" gesture
    // belongs to the focus-grid-search shortcut, not the palette.
    // `view-all` falls through here too — setViewMode('all') enforces the
    // All Nodes invariant (issue #1002), so the omnibar doesn't need its
    // own special case.
    case 'view-all':
      ctx.setViewMode(id.slice('view-'.length) as ViewMode);
      useUIStore.getState().diveFromRelay();
      return true;
    case 'shell-relay':
      useUIStore.getState().setShellMode('relay');
      return true;
    case 'shell-workspace':
      useUIStore.getState().setShellMode('workspace');
      return true;
    case 'view-chat':
      enterMeshChat();
      return true;
    case 'view-mesh': {
      // #2070 review — this case used to re-inline the Mesh fallback chain
      // #2071 deleted (focused node's Mesh, else the first loaded Mesh), so
      // the palette could put the canvas in a scope nobody chose.
      //
      // #2081 review — it then re-inlined the "enter Mesh Grid, and ask when
      // nothing is selected" rule as well. `enterMeshGrid` is now the single
      // definition of that gesture, shared with the Mesh Grid segment and the
      // Ctrl+Alt+G cycle: a chosen Mesh enters its scope (never a guess), and
      // nothing chosen means nothing selected — the mode flips to the honest
      // "no Mesh selected" state and the picker is asked to open.
      enterMeshGrid();
      return true;
    }
    case 'new-temporary-mesh':
      void startTemporaryMesh();
      return true;
    case 'new-temporary-clone':
      useUIStore.getState().openTemporaryClone();
      return true;
    case 'open-settings':
      useUIStore.getState().openAppSettings();
      return true;
    case 'open-remote-access':
      useUIStore.getState().openRemoteAccess();
      return true;
    case 'open-help-support':
      focusHelpReturnTrigger();
      useUIStore.getState().openHelpSupport();
      return true;
    case 'report-problem':
      focusHelpReturnTrigger();
      useUIStore.getState().openHelpSupport('report');
      return true;
    case 'open-user-guide':
      openLink(USER_GUIDE_URL);
      return true;
    case 'open-troubleshooting':
      openLink(TROUBLESHOOTING_URL);
      return true;
    case 'show-cheatsheet':
      useUIStore.getState().openCheatsheet();
      return true;
    case 'git-sync':
      void gitSyncAllMeshes(ctx.meshes);
      return true;
    default:
      if (id.startsWith('probe-')) {
        ctx.openProbeTab(id.slice('probe-'.length) as ProbeTab);
        return true;
      }
      return false;
  }
}

function focusHelpReturnTrigger(): void {
  document.querySelector<HTMLElement>('[data-testid="titlebar-command-search"]')?.focus();
}

/**
 * "Git sync" command — fetch and pull every mesh (issue #1410 §1). Runs the
 * `git_sync` IPC SEQUENTIALLY (issue #1411 review): each sync is a real git
 * fetch/pull on the mesh's worktree, and launching a dozen of them in
 * parallel floods the backend and the disk. Failures are collected, don't
 * abort the remaining meshes, and surface as one summary toast.
 *
 * The per-mesh outcomes are classified the same way the sidebar's
 * "Force sync from upstream" classifies them, so a `Partial` result — commits
 * fetched but the fast-forward did not apply — is reported as a problem rather
 * than counted as success.
 *
 * Because N meshes can produce N problems, the per-mesh problems are recorded
 * SILENTLY (they land in Needs attention and nowhere else) and this function
 * adds exactly ONE summary toast. N problem toasts would overflow the
 * three-toast stack, so the meshes the user most needs to know about would be
 * the ones whose toast had already expired.
 */
export async function gitSyncAllMeshes(meshes: Mesh[]): Promise<void> {
  // Nothing to sync is not a result. Reporting "Synced 0 meshes" would put a
  // success toast on screen for a run that never touched a repository.
  if (meshes.length === 0) return;
  const SILENT = { silent: true };
  const failed: string[] = [];
  // Left behind or unknown — the states that earn a Needs-attention card.
  const unresolved: string[] = [];
  // Two different non-failures, kept apart because they are different facts:
  // no remote means nothing was ever fetched; no upstream means a fetch ran
  // and there was nothing to compare it against. Reporting either as the
  // other would tell a user their mesh has no remote when it has one.
  const noRemote: string[] = [];
  const noComparison: string[] = [];
  let synced = 0;
  for (const mesh of meshes) {
    const target = { name: mesh.name, path: mesh.path };
    try {
      const result = await api.gitSync(mesh.path);
      const feedback = classifySyncResult(result);
      // Publish for every outcome except a provable no-fetch, in one place, so
      // this loop cannot drift from the single-mesh path: a no_upstream mesh
      // fetched without being compared and its row still has to re-read the
      // behind-count, and a failed fetch may have moved a ref before it failed.
      if (result.status !== 'skipped') noteSyncOutcome(target, outcomeOf(result));
      if (feedback.unresolved) {
        (result.status === 'failed' ? failed : unresolved).push(mesh.name);
        raiseSyncAttention(target, result, SILENT);
        continue;
      }
      // Neither synced nor a problem: say which of the two it is.
      if (!feedback.verified) {
        (result.status === 'skipped' ? noRemote : noComparison).push(mesh.name);
        continue;
      }
      synced += 1;
    } catch (error) {
      failed.push(mesh.name);
      // The thrown reason goes into the card, not just the summary: "sync
      // failed" is not actionable and "could not resolve host" is.
      reportSyncError(target, error, SILENT);
    }
  }
  const problems = [...failed, ...unresolved];
  // One message, assembled from segments, so the synced count can never go
  // missing from a branch. A run that fetched and fast-forwarded some meshes
  // must say so even when others failed — "Sync incomplete for: a" on its own
  // reads as if nothing was updated, which is the one conclusion this summary
  // must never support.
  const details = [
    problems.length > 0 ? problems.join(', ') : '',
    noRemote.length > 0 ? `no remote: ${noRemote.join(', ')}` : '',
    noComparison.length > 0 ? `nothing to compare: ${noComparison.join(', ')}` : '',
  ].filter(Boolean).join('; ');
  const headline = synced > 0
    ? `Synced ${synced} of ${meshes.length} mesh${meshes.length === 1 ? '' : 'es'}`
    // Nothing synced: say so outright, then name which meshes failed or had
    // nothing to compare — otherwise those meshes go unreported.
    : 'No mesh synced';
  addToast(SYNC_PROVIDER, details ? `${headline} — ${details}` : headline,
    problems.length > 0 ? 'warning' : synced > 0 ? 'success' : 'info');
}

/**
 * Execute the item the user selected. `id` is the indexer's stable id.
 * Unknown / unresolvable ids (e.g. a node deleted between indexing and
 * selection) are a no-op — the palette has already closed by the time this
 * runs, so there is nothing to surface an error on.
 */
export function executeOmnibarItem(id: string, ctx: OmnibarActionContext): void {
  if (id.startsWith('node:')) {
    const nodeId = Number(id.slice('node:'.length));
    if (!Number.isFinite(nodeId)) return;
    const node = useAgentNodeStore.getState().nodesById[nodeId];
    if (!node) return;
    focusNode(node.id, { view: 'mesh' });
    return;
  }
  if (id.startsWith('mesh:')) {
    // The "Go to Mesh: <name>" entry (#2077). Entering that Mesh's scope is
    // the whole action: it moves the canvas into that Mesh's grid and
    // retargets the Mesh-lens Probe destinations, so scope changes without a
    // destination being opened.
    const meshId = Number(id.slice('mesh:'.length));
    if (!Number.isFinite(meshId)) return;
    const mesh = ctx.meshes.find((item) => item.id === meshId);
    if (!mesh) return;
    enterMesh(mesh.id);
    return;
  }
  if (id.startsWith('command:')) {
    runOmnibarCommand(id.slice('command:'.length), ctx);
    return;
  }
  if (id.startsWith('spawn:')) {
    // Id shape is `spawn:<optionId>:<meshId>`; the option id is an opaque
    // spawn-option id (could itself contain a colon), so split from the
    // RIGHT and treat the last segment as the mesh id.
    const body = id.slice('spawn:'.length);
    const sep = body.lastIndexOf(':');
    if (sep === -1) return;
    const optionId = body.slice(0, sep);
    const meshId = Number(body.slice(sep + 1));
    const option = ctx.spawnOptions.find((o) => o.id === optionId);
    const mesh = ctx.meshes.find((m) => m.id === meshId);
    if (!option || !mesh) return;
    useUIStore.getState().openCanvasSpawnMenu(mesh.id, {
      providerId: option.harness_id,
      configurationId: option.configuration?.id,
      initialPrompt: ctx.initialPrompt,
    });
    return;
  }
  if (id.startsWith('probe-in-mesh:')) {
    // Id shape is `probe-in-mesh:<tab>:<meshId>` — "Open <Destination> in
    // <Mesh>". Mesh-lens destinations read their mesh from `meshStore`, so
    // the item's mesh must be selected first (the same retargeting the
    // `issue:`/`pull:` branch below performs). Issue #2073 removed the
    // per-tab pin, so selecting the mesh is all this route needs: the
    // destination then follows that selection.
    const body = id.slice('probe-in-mesh:'.length);
    const sep = body.lastIndexOf(':');
    if (sep === -1) return;
    const tab = body.slice(0, sep) as ProbeTab;
    const meshId = Number(body.slice(sep + 1));
    if (!(PROBE_TAB_ORDER as readonly string[]).includes(tab)) return;
    if (PROBE_TAB_DEFINITIONS[tab].lens !== 'mesh') return;
    const mesh = ctx.meshes.find((item) => item.id === meshId);
    if (!mesh || !Number.isFinite(meshId)) return;
    enterMesh(mesh.id, { probeTab: tab });
    return;
  }
  if (id.startsWith('issue:') || id.startsWith('pull:')) {
    // Id shape is `issue:<meshId>:<number>` / `pull:<meshId>:<number>`.
    // The Probe's GitHub tabs read their mesh from `meshStore`, so an item
    // belonging to a mesh other than the currently selected one must
    // select its mesh first — otherwise the user lands on the tab showing
    // a DIFFERENT mesh's issues (issue #1411 review). Selecting the mesh is
    // the whole retargeting now — issue #2073 removed the pin that could
    // otherwise keep winning over the fresh selection.
    const [, meshPart, numberPart] = id.split(':');
    const meshId = Number(meshPart);
    const number = Number(numberPart);
    const mesh = ctx.meshes.find((item) => item.id === meshId);
    if (!mesh || !Number.isFinite(number)) return;
    if (id.startsWith('issue:')) {
      requestIssueNavigation({ meshId: mesh.id, issueNumber: number });
      enterMesh(mesh.id, { probeTab: 'issues' });
    } else {
      enterMesh(mesh.id, { probeTab: 'pulls' });
      useUIStore.getState().openDiff({
        view: 'pr-list',
        nodeId: null,
        meshId: mesh.id,
        source: 'pr',
        prNumber: number,
      });
    }
    return;
  }
}

/** Harness discovery for the palette; picking one continues in the shared menu. */
export async function loadSpawnOptions(): Promise<SpawnOption[]> {
  const backend = await api.listProviders();
  if (!Array.isArray(backend)) throw new Error('Provider catalogue returned an unexpected response');
  return mapBackendProviders(backend).filter(option => !option.is_proxied || Boolean(option.configuration));
}
