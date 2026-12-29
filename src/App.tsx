import { Suspense, useCallback, useEffect, useState } from 'react';
import { listen } from './lib/tauri/eventListen';
import type { ProviderErrorPayload } from './types/generated/ProviderErrorPayload';
import type { ProviderWarningPayload } from './types/generated/ProviderWarningPayload';
import type { ResumeFailedPayload } from './types/generated/ResumeFailedPayload';
import type { WorktreeCleanupFailedPayload } from './types/generated/WorktreeCleanupFailedPayload';
import type { WorktreeKeptPayload } from './types/generated/WorktreeKeptPayload';
import type { CircuitAgentBlockedPayload } from './types/generated/CircuitAgentBlockedPayload';
import { reportCircuitInput, watchAgentInputNotifications } from './lib/agentInputNotifications';
import { isAgentInput } from './lib/notifications';
import { AgentInputLink } from './components/Notifications/AgentInputLink';
import { subscribeMeshSyncWarnings } from './lib/streams/meshSyncWarningStream';
import { useWindowShortcuts } from './hooks/useWindowShortcuts';
import { Sidebar } from './components/Sidebar/Sidebar';
import { TitleBar } from './components/TitleBar/TitleBar';
import { WorktreeCloseDialog } from './components/WorktreeCloseDialog/WorktreeCloseDialog';
import { WindowCloseGuard } from './components/WindowCloseGuard/WindowCloseGuard';
import { CloneActivityEntry } from './components/Mesh/CloneActivityEntry';
import {
  IDLE_SURFACE_LOADERS,
  LazyAgentNodeView,
  LazyCanvasSpawnMenu,
  LazyCloneProgressModal,
  LazyCommandOmnibar,
  LazyHelpSupportModal,
  LazyMeshCreateModal,
  LazyProbePanel,
  LazyRelayDesk,
  LazyShortcutCheatsheet,
  loadAgentNodeView,
} from './components/lazySurfaces';
import {
  PROBE_PANEL_BOUNDS,
  readStoredProbePanelWidth,
} from './components/Probe/useProbeResize';
import { UpdatePrompt } from './components/UpdatePrompt/UpdatePrompt';
import { BootErrorPanel } from './components/BootErrorPanel/BootErrorPanel';
import { formatError } from './lib/errorUtils';
import {
  captureNavigationState,
  installNavigationSnapshotPersistence,
  runBootWithRestore,
} from './lib/navigationContinuity';
import { useMeshStore } from './stores/meshStore';
import { useAgentNodeStore } from './stores/agentNodeStore';
import { useExitPromptStore } from './stores/exitPromptStore';
import { useUIStore } from './stores/uiStore';
import { isTerminalFocused } from './lib/focusGuard';
import { dispatchShortcut, shortcutBindings } from './lib/shortcutDispatch';
import { isMac } from './lib/platform';
import { useFileDropToTerminal } from './hooks/useFileDropToTerminal';
import { useNamingBackendFailureToast } from './hooks/useNamingBackendFailureToast';
import { useIdleAnimationGate } from './hooks/useIdleAnimationGate';
import * as api from './lib/tauri';
import { preloadWhenIdle } from './lib/preload';
import { startBrowserTabs } from './lib/browserTabs';
import { addToast, dismissToast, useToastStore } from './stores/toastStore';
import type { CircuitNotificationPayload } from './types/generated/CircuitEvents';
import { watchMeshRooms } from './stores/meshRoomStore';
import { watchPresence } from './stores/relayPresenceStore';
import { watchRelay } from './stores/relayStore';
import './App.css';

const WINDOW_SHORTCUT_BINDINGS = shortcutBindings(isMac);

function AgentNodeViewSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading workspace"
      className="flex flex-1 items-center justify-center"
    >
      <div className="text-accent-cyan text-2xl animate-pulse">●</div>
    </div>
  );
}

function ProbePanelSkeleton() {
  const width = readStoredProbePanelWidth(PROBE_PANEL_BOUNDS.DEFAULT_WIDTH);
  return (
    <div
      role="status"
      aria-label="Loading panel"
      className="relative h-full min-w-[240px] shrink-0 flex items-center justify-center border-l border-border-subtle"
      style={{ width }}
    >
      <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-text-muted border-t-transparent" />
    </div>
  );
}

function App() {
  useEffect(watchMeshRooms, []);
  useEffect(watchRelay, []);
  useEffect(watchPresence, []);
  // Issue #1246 — select actions individually. Subscribing to the bare
  // store (no selector) subscribes the component to the *entire* state
  // object, so every patchAgentNode (attention flip, status update, etc.)
  // re-rendered the whole app even though App only consumes action refs.
  // Action refs are stable across renders in Zustand, so per-action
  // selectors short-circuit change detection and App stays quiet during
  // high-frequency agent events. `storeError` is the one state field we
  // actually render on, so it stays as a direct selector.
  //
  // Issue #1524 — boot uses `refreshMeshes`, the rejecting variant of the
  // mesh loader: a snapshot that never loaded must fail the boot, not
  // paint an empty workspace. `fetchMeshes` stays the fire-and-forget
  // loader for background refreshes.
  const refreshMeshes = useMeshStore((s) => s.refreshMeshes);
  const fetchAgentNodes = useAgentNodeStore((s) => s.fetchAgentNodes);
  const initAttentionListeners = useAgentNodeStore((s) => s.initAttentionListeners);
  const storeError = useAgentNodeStore(state => state.error);

  // Issue #1001 — toast list lives in the shared store.
  const toasts = useToastStore((s) => s.toasts);
  const [isReady, setIsReady] = useState(false);
  // Issue #1250 — when one of the boot IPCs rejects, we surface the
  // formatted error via `<BootErrorPanel>` and let the user retry.
  // Previously a rejected invoke was caught, logged, and discarded —
  // `isReady` stayed false and the pulsing splash was the only signal,
  // making the app look hung. `initBusy` gates the Retry button so a
  // panicking backend can't be hit with overlapping inits.
  const [initError, setInitError] = useState<string | null>(null);
  const [initBusy, setInitBusy] = useState(false);
  // Cheatsheet open state (issue #731). The <ShortcutCheatsheet> component
  // mounts only while true, which is what arms the <Modal>-owned Escape
  // listener — otherwise Escape would be stolen from agent terminals in
  // the grid. Same mount/unmount discipline as WorktreeCloseDialog.
  // Issue #1411 review: hoisted into `uiStore` (not local state) so the
  // Omnibar's "Show Cheatsheet" command opens the same modal without a
  // window-event side channel.
  const cheatsheetOpen = useUIStore((s) => s.cheatsheetOpen);
  const helpSupportOpen = useUIStore((s) => s.helpSupportOpen);
  const helpSupportFocus = useUIStore((s) => s.helpSupportFocus);
  // Issue #1536 — the App-level mounts for the canvas empty state's
  // Mesh Create modal and Spawn Menu dialog. Subscribing (NOT calling
  // `useUIStore.getState()` inside the render body) keeps the mounts
  // reactive to external opens from the canvas empty state without a
  // round-trip through the Sidebar.
  const createMeshOpen = useUIStore((s) => s.createMeshOpen);
  const createMeshTemporaryClone = useUIStore((s) => s.createMeshTemporaryClone);
  const closeCreateMesh = useUIStore((s) => s.closeCreateMesh);
  const cloneProgressOperationId = useUIStore((s) => s.cloneProgressOperationId);
  const closeCloneProgress = useUIStore((s) => s.closeCloneProgress);
  const canvasSpawnMenuMeshId = useUIStore((s) => s.canvasSpawnMenuMeshId);
  const canvasSpawnMenuRequestId = useUIStore((s) => s.canvasSpawnMenuRequestId);
  const probeOpen = useUIStore((s) => s.probeOpen);
  const shellMode = useUIStore((s) => s.shellMode);
  const omnibarOpen = useUIStore((s) => s.omnibarOpen);
  // Paste absolute file paths into the hovered agent terminal on OS file drop.
  useFileDropToTerminal();

  // Issue #2599 — pause the decorative infinite CSS animations while the app
  // is not the foreground surface. An infinite animation makes the renderer
  // Compositor produce a frame every vsync even when nothing on the page
  // changed, which pinned the compositor thread near one core on a
  // long-running hub. The gate writes a root attribute and holds no React
  // state, so a focus change never re-renders the workspace.
  useIdleAnimationGate();

  useEffect(() => startBrowserTabs(), []);
  useEffect(() => preloadWhenIdle(IDLE_SURFACE_LOADERS), []);

  useWindowShortcuts({
    bindings: WINDOW_SHORTCUT_BINDINGS,
    onTrigger: dispatchShortcut,
    mac: isMac,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '?') return;
      if (e.repeat) return;
      if (isTerminalFocused()) return;
      if (dispatchShortcut('open-cheatsheet') !== 'blocked-focus') {
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const unlisten = listen<ProviderErrorPayload>('provider-error', (event) => {
      addToast(event.payload.provider, event.payload.message, 'error');
    });
    return () => { unlisten.then((fn) => fn()); };
    // `addToast` is a module-level function that delegates to
    // `useToastStore.getState().addToast` — stable across renders,
    // so it doesn't belong in the dep array.
  }, []);

  // A pairing verification is advisory: the session runs either way, so an
  // unverified, stale or previously failed pairing is a warning rather than
  // an error. The backend re-checks the pairing in the background.
  useEffect(() => {
    const unlisten = listen<ProviderWarningPayload>('provider-warning', (event) => {
      addToast(event.payload.provider, event.payload.message, 'warning');
    });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  useEffect(() => {
    if (storeError) {
      addToast('System', storeError, 'error');
    }
    // `addToast` is a module-level function — see the provider-error
    // listener effect above.
  }, [storeError]);

  // Issue #1250 — extract init into a callback so the BootErrorPanel's
  // Retry button can re-run it without unmounting the whole App.
  // Issue #1524 — the verdict comes from the boot coordinator, which owns
  // the failure contract: it treats a rejected loader AND a stored store
  // error as a failure, so a Mesh or Agent Node snapshot that never
  // loaded can't be mistaken for an empty workspace. `isReady` is set
  // only on a fully clean run. `initBusy` gates the Retry button so a
  // panicking backend can't be hit with overlapping inits.
  // Issue #2793 — the boot also restores the saved navigation position
  // (`runBootWithRestore`), once the snapshots are authoritative.
  const init = useCallback(async () => {
    setInitError(null);
    setInitBusy(true);
    // Issue #1501: hydrate the exit-confirm prompt preference. Deliberately
    // NOT in the boot gate — a prefs-read failure must neither block boot
    // nor flip the guard off; the store keeps its fail-closed `true`
    // default and the guard decides synchronously from it.
    void useExitPromptStore.getState().initConfirmBeforeQuit();
    // Issue #2793 — the navigation position this boot started from. The
    // restore compares it with the live position once the snapshots have
    // loaded: a user who navigated while the boot was still running has
    // made a newer decision than the saved record, and the restore steps
    // aside rather than overwriting it.
    const navigationBaseline = captureNavigationState();
    try {
      // No data dependency between the loaders — they run concurrently so
      // first paint isn't gated on three serial calls.
      //
      // Issue #2793 — the boot and the navigation restore are one step:
      // `runBootWithRestore` restores the saved Mesh, Agent Node and View
      // Mode once every loader has settled, so the saved ids are resolved
      // against the authoritative snapshots. A slow or out-of-order load
      // cannot be read as "the subject is gone", and a boot that failed
      // restores nothing.
      const outcome = await runBootWithRestore({
        attachListeners: initAttentionListeners,
        // `refreshMeshes` (not `fetchMeshes`): the boot loader must reject
        // so a Mesh failure is caught by the rejection channel too, not
        // only by the stored error `runBoot` cross-checks.
        loadMeshes: refreshMeshes,
        loadAgentNodes: fetchAgentNodes,
        readSnapshotErrors: () => ({
          meshes: useMeshStore.getState().error,
          agentNodes: useAgentNodeStore.getState().error,
        }),
      }, navigationBaseline);
      if (!outcome.ok) {
        setInitError(outcome.errors.join('\n'));
        return;
      }
      setIsReady(true);

      // Auto-resume suspended sessions after a brief delay to ensure
      // terminals and event listeners are mounted
      setTimeout(async () => {
        try {
          const resumed = await api.autoResumeAgentNodes();
          if (resumed.length > 0) {
            console.info(`[App] Auto-resumed ${resumed.length} sessions`);
          }
          // Recovery can update identity even when the subsequent launch fails.
          await fetchAgentNodes();
        } catch (e) {
          console.error('[App] Auto-resume failed:', e);
        }
      }, 1000);
    } catch (e) {
      // Defense in depth: `runBoot` never rejects for a loader failure, but
      // if the failure contract itself breaks (e.g. a store read throws), we
      // still surface the error instead of leaving the splash up forever.
      console.error('[App] Init failed:', e);
      setInitError(formatError(e));
    } finally {
      setInitBusy(false);
    }
  }, [initAttentionListeners, refreshMeshes, fetchAgentNodes]);

  useEffect(() => {
    // Issue #2793 — record the live navigation position so the next launch
    // can restore it. Installed before the boot starts; the writer itself
    // stays closed until the restore has run, so a boot that has not
    // restored yet cannot overwrite the saved subjects with its own empty
    // defaults.
    installNavigationSnapshotPersistence();
    void loadAgentNodeView().catch(() => undefined);
    init();
  }, [init]);

  useEffect(() => {
    const unlisten = listen<ResumeFailedPayload>('resume-failed', (event) => {
      const { node_id: nodeId, error } = event.payload;
      const store = useAgentNodeStore.getState();
      const node = store.nodesById[nodeId];
      const name = node?.name ?? `Node ${nodeId}`;
      if (!node || node.status === 'error') store.setNodeError(nodeId, error);
      addToast(name, error, 'warning');
    });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  // Background failure records attention without taking focus from the workspace.
  useEffect(() => {
    const unlisten = listen<WorktreeCleanupFailedPayload>(
      'worktree-cleanup-failed',
      (event) => {
        void import('./lib/worktreeCleanupAlerts').then((module) =>
          module.reportBlockedWorktreeCleanup(event.payload),
        );
      },
    );
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  useEffect(() => {
    const unlisten = listen<WorktreeKeptPayload>('worktree-kept-for-project', (event) => {
      void import('./lib/worktreeCleanupAlerts').then((module) =>
        module.reportWorktreeKeptForProject(event.payload),
      );
    });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    void import('./lib/worktreeNotifications').then(module => {
      if (active) stop = module.watchWorktreeNotifications();
    });
    return () => { active = false; stop?.(); };
  }, []);

  // The auto-sync (issue #213) couldn't fully reconcile the parent
  // mesh with origin — either the fetch failed (network down) or
  // the local history has diverged from the remote. The Agent Node
  // is still being spawned from the local HEAD; this is a heads-up,
  // not an error. The label is `Sync` to keep it distinct from
  // `provider-error` (red, fatal-ish) and `Worktree` (cleanup
  // failures). All three share the same toast stack — only the
  // provider label differs — so the user gets a consistent visual
  // treatment for any non-blocking runtime issue.
  useEffect(() => subscribeMeshSyncWarnings((warning) => {
    addToast('Sync', warning.message, 'warning');
  }), []);

  useEffect(() => {
    const unlisten = listen<CircuitNotificationPayload>('circuit-notification', ({ payload }) => {
      const severity = payload.severity === 'success' || payload.severity === 'info'
        ? payload.severity
        : payload.severity === 'error' ? 'error' : 'warning';
      addToast(`Circuit #${payload.run_id}`, payload.message, severity);
    });
    return () => { void unlisten.then(fn => fn()); };
  }, []);

  // Keep a destination in both the toast and persisted notification history.
  useEffect(() => {
    const unlistenBlocked = listen<CircuitAgentBlockedPayload>(
      'circuit-agent-blocked',
      ({ payload }) => reportCircuitInput(payload),
    );
    return () => {
      unlistenBlocked.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (isReady) return watchAgentInputNotifications();
  }, [isReady]);

  // Auto-dismiss toasts after TOAST_TTL_MS. A 1s tick is coarse
  // enough that it won't fight React's render cycle, fine enough
  // that the user sees the toast disappear in real time.
  useEffect(() => {
    if (toasts.length === 0) return;
    const tick = () => useToastStore.getState().dismissExpired(Date.now());
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [toasts.length]);

  // Issue #846: surface the sticky-lockout `naming-backend-failed` event as a
  // toast. The backend has already burned MAX_RENAME_ATTEMPTS=3 retries on
  // the LLM call before emitting (see `session_naming::on_turn_with`), so the
  // severity is `error`, not `warning` — this is a real failure, not a hiccup.
  // The toast points the user at Settings → Auto-naming (issue #824) so they
  // can pick a working backend instead of giving up silently.
  const handleNamingBackendFailure = useCallback(
    ({ node_id, reason }: { node_id: number; reason: string }) => {
      addToast(
        'Auto-naming',
        `Couldn't auto-name node ${node_id} after several retries (${reason}). Pick a name manually, or check Settings → Auto-naming.`,
        'error',
      );
    },
    [],
  );
  useNamingBackendFailureToast(handleNamingBackendFailure);

  if (initError) {
    // Issue #1250 — instead of an infinite pulsing splash, surface the
    // formatted init error with a Retry button. The user can re-trigger
    // `init` (the same callback the mount effect ran) without unmounting
    // the whole App.
    // The close guard mounts here too (issue #1501 review): a close
    // during boot must still prompt rather than silently kill spawns.
    return (
      <>
        <BootErrorPanel
          error={initError}
          onRetry={init}
          busy={initBusy}
        />
        <WindowCloseGuard />
      </>
    );
  }

  if (!isReady) {
    // Close guard mounted alongside the splash (issue #1501 review) —
    // same reason as the error branch above.
    return (
      <div className="flex flex-col h-screen w-screen bg-bg-base">
        <TitleBar />
        <div
          role="status"
          aria-label="Loading Buildmesh"
          className="flex flex-1 items-center justify-center"
        >
          <div className="text-accent-cyan text-2xl animate-pulse">●</div>
        </div>
        <WindowCloseGuard />
      </div>
    );
  }

    return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-bg-base text-text-primary">
      <TitleBar />
      <div className="flex flex-1 overflow-hidden">
        <Sidebar />
        {shellMode === 'relay' ? (
          <Suspense fallback={<div role="status" aria-label="Loading Relay" className="flex-1" />}>
            <LazyRelayDesk />
          </Suspense>
        ) : (
          <div data-testid="terminal-workspace" className="min-w-[300px] flex-[1_0_300px] flex flex-col overflow-hidden">
            <Suspense fallback={<AgentNodeViewSkeleton />}>
              <LazyAgentNodeView />
            </Suspense>
          </div>
        )}
        {probeOpen && (
          <Suspense fallback={<ProbePanelSkeleton />}>
            <LazyProbePanel />
          </Suspense>
        )}
      </div>

      <WorktreeCloseDialog />
      {/* Issue #1536 — the canvas empty state needs to summon this
          modal from outside the Sidebar's render tree. Both call sites
          (the Sidebar's mesh-creation CTA + the canvas empty state's
          "New mesh" CTA) hit `useUIStore.openCreateMesh`. The
          modal mounts only when explicitly opened — the flag stays
          false on startup so a fresh app boot never flashes the
          dialog. */}
      {createMeshOpen && (
        // `MeshCreateModal` owns its own `defaultColor` derivation
        // (subscribes to `meshes.length` inside the modal, where the
        // subscription is conditional on the modal being mounted).
        // App.tsx used to read `useMeshStore.getState().meshes.length`
        // inside the JSX render — a concurrent-render tear-safety
        // anti-pattern. Senior-review round 4 fixed.
        <Suspense fallback={null}>
          <LazyMeshCreateModal onClose={closeCreateMesh} temporaryClone={createMeshTemporaryClone} />
        </Suspense>
      )}
      {/* Issue #2795 — the durable view of a clone operation. It mounts only
          while the compact activity entry asks for it, so a clone that is
          running in the background has a place the user can return to. */}
      {cloneProgressOperationId !== null && (
        <Suspense fallback={null}>
          <LazyCloneProgressModal
            operationId={cloneProgressOperationId}
            onClose={closeCloneProgress}
          />
        </Suspense>
      )}
      {/* `canvasSpawnMenuMeshId !== null` is the ONLY mount trigger.
          The modal's internal fallback-to-first-mesh logic (an earlier
          iteration) was the UI lockout trap the senior review caught:
          closing the modal would set the id back to null, the
          fallback would re-resolve to a real mesh, modal would
          re-render, modal would be inescapable. Now the call site
          always sets a specific mesh id (resolved in AgentNodeView's
          onOpenSpawnMenu callback) and `null` strictly means "closed". */}
      {canvasSpawnMenuMeshId !== null && (
        <Suspense fallback={null}>
          <LazyCanvasSpawnMenu key={canvasSpawnMenuRequestId} meshId={canvasSpawnMenuMeshId} />
        </Suspense>
      )}
      <WindowCloseGuard />
      {cheatsheetOpen && (
        <Suspense fallback={null}>
          <LazyShortcutCheatsheet open={cheatsheetOpen} onClose={() => useUIStore.getState().closeCheatsheet()} />
        </Suspense>
      )}
      {helpSupportOpen && (
        <Suspense fallback={null}>
          <LazyHelpSupportModal
            open={helpSupportOpen}
            focus={helpSupportFocus}
            onClose={() => useUIStore.getState().closeHelpSupport()}
          />
        </Suspense>
      )}
      {/* Universal Command Omnibar (issue #1411). Same mount/unmount
          discipline as the cheatsheet: it renders only while
          `omnibarOpen` is true, so the overlay never touches the terminal
          grid underneath — xterm instances stay mounted and focused. */}
      {omnibarOpen && (
        <Suspense fallback={null}>
          <LazyCommandOmnibar />
        </Suspense>
      )}
      <UpdatePrompt />

      {/* Toast notifications. Each toast carries role="status" (implicit
          aria-live=polite) so screen readers announce it on arrival without
          moving focus — the container itself stays silent to avoid double
          announcements. */}
      <div data-native-occluder className="fixed bottom-32 right-4 flex flex-col gap-2 z-[45]">
        <CloneActivityEntry />
        {toasts.map((toast) => {
          const isWarning = toast.severity === 'warning';
          const isSuccess = toast.severity === 'success';
          const isInfo = toast.severity === 'info';
          return (
            <div
              key={toast.id}
              role="status"
              className={`animate-slide-in-right bg-bg-surface border px-4 py-3 rounded-md flex items-start gap-2 min-w-[280px] max-w-[420px] shadow-md ${
                isWarning ? 'border-status-warning/50' : isSuccess ? 'border-status-success/50' : isInfo ? 'border-border-strong' : 'border-status-error/50'
              }`}
            >
              <div className="flex-1 min-w-0">
                {isAgentInput(toast.action) ? <AgentInputLink action={toast.action}
                  className="block w-full text-left cursor-pointer rounded-md hover:bg-bg-card-hover focus-visible:outline-2 focus-visible:outline-accent-cyan"
                  onOpen={() => dismissToast(toast.id)}>
                  <span className="block text-micro font-bold uppercase text-status-warning">{toast.provider}</span>
                  <span className="line-clamp-6 text-micro text-text-secondary break-words">{toast.message}</span>
                  <span className="block text-micro text-accent-cyan mt-2 min-h-6">Open agent →</span>
                </AgentInputLink> : <>
                <div
                  className={`text-micro font-bold uppercase ${
                    isWarning ? 'text-status-warning' : isSuccess ? 'text-status-success' : isInfo ? 'text-text-secondary' : 'text-status-error'
                  }`}
                >
                  {toast.provider}
                </div>
                <div className="text-micro text-text-secondary break-words">{toast.message}</div>
                </>}
              </div>
              <button
                type="button"
                onClick={() => dismissToast(toast.id)}
                aria-label="Dismiss notification"
                className="grid h-6 w-6 shrink-0 -m-1 place-items-center rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-card-hover text-base leading-none transition-colors"
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default App;
