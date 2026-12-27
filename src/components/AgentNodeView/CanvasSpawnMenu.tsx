/**
 * Issue #1536 — canvas-level Spawn Menu dialog.
 *
 * The Sidebar's per-mesh `+ ▾` cluster already opens a Spawn Menu for
 * the mesh it's anchored to. The canvas empty state isn't in that
 * tree, so it needs a sibling dialog at App scope. This component
 * owns the spawn dialog mount.
 *
 * Two critical contracts (caught in senior review):
 *
 *   1. **Modal only mounts when explicitly opened.** The mesh id
 *      resolved against the store (`canvasSpawnMenuMeshId`) drives
 *      the conditional mount at the call site (App.tsx). The modal
 *      itself is a pure renderer; an internal "fall back to
 *      sidebar selection / first mesh" resolution would mount the
 *      modal on every app startup with meshes present — the review
 *      caught this as a UI lockout trap (closing the modal via
 *      Escape or backdrop sets the id back to null, which the
 *      fallback would re-resolve to a real mesh, re-opening the
 *      modal in an inescapable cycle).
 *
 *   2. **The mesh is resolved by the CALLER, not here.** When the
 *      canvas empty state's `onOpenSpawnMenu` callback fires, it
 *      has already picked a concrete mesh id (sidebar selection,
 *      active-node mesh, or first mesh in the list). The id is
 *      stale the moment it lands in the store if the user deletes
 *      the mesh mid-render, so the modal renders `null` and closes
 *      the store signal if the lookup misses.
 *
 * The actual create→activate→select-mesh invariant (issue #283) lives
 * in `agentNodeStore.selectProviderForMesh`; this dialog is a thin
 * shell that picks a provider and delegates. The harness-ready empty
 * state is the same onboarding panel the Sidebar's spawn dropdown
 * surfaces (issue #822) — duplicated here verbatim because the two
 * surfaces can be open independently and the panel needs its own
 * click-outside scope.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { enterMesh } from '../../lib/navigation';
import { Modal, ModalCloseButton } from '../shared/Modal';
import { GroupedProviderMenu } from '../Providers/GroupedProviderMenu';
import { SafeLink } from '../shared/SafeLink';
import { useMeshStore } from '../../stores/meshStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useUIStore } from '../../stores/uiStore';
import { retryProviderList, useProviderList, useProviderReadiness } from '../../hooks/useProviderList';
import { hasSpawnableAgent } from '../../lib/groups';
import { PREREQUISITES_URL } from '../../lib/urls';
import { formatError } from '../../lib/errorUtils';

const LAUNCH_TIMEOUT_MS = 30_000;

interface CanvasSpawnMenuProps {
  /** The mesh id the canvas empty state requested the spawn menu
   *  for. The component renders nothing when this resolves to a
   *  mesh that's no longer in the store (e.g. deleted between the
   *  open request and the render) — the close action resets the
   *  store flag in that case so a retry isn't a silent no-op. */
  meshId: number;
}

interface SpawnAttempt {
  providerId: string;
  useWorktree: boolean;
  configurationId?: string;
  loginId?: string;
}

interface SpawnFailure {
  message: string;
  attempt: SpawnAttempt;
  nodeId: number | null;
}

interface PendingLaunch {
  nodeId: number;
  attempt: SpawnAttempt;
}

export function CanvasSpawnMenu({ meshId }: CanvasSpawnMenuProps) {
  const close = useUIStore((s) => s.closeCanvasSpawnMenu);
  // Hook selector, NOT `useMeshStore.getState()` inside the body —
  // a `getState()` read here wouldn't re-subscribe when the mesh
  // row mutates between open and render (senior-review finding).
  const targetMesh = useMeshStore((s) => s.meshesById.get(meshId) ?? null);
  const selectProviderForMesh = useAgentNodeStore((s) => s.selectProviderForMesh);
  const spawnAgent = useAgentNodeStore((s) => s.spawnAgent);
  const providerList = useProviderList();
  const providerReadiness = useProviderReadiness();
  const options = useUIStore(s => s.canvasSpawnMenuOptions);
  const searchRef = useRef<HTMLInputElement>(null);

  const [spawning, setSpawning] = useState(false);
  const [failure, setFailure] = useState<SpawnFailure | null>(null);
  const [locationOverride, setLocationOverride] = useState<boolean | null>(null);
  const [pendingLaunch, setPendingLaunch] = useState<PendingLaunch | null>(null);
  const createdNodeIdRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const retryRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef<HTMLDivElement>(null);

  const pendingNodeId = pendingLaunch?.nodeId ?? null;
  const pendingStatus = useAgentNodeStore((s) => (
    pendingNodeId === null ? undefined : s.nodesById[pendingNodeId]?.status
  ));
  const pendingError = useAgentNodeStore((s) => (
    pendingNodeId === null ? undefined : s.nodeErrors[pendingNodeId]
  ));
  const pendingTask = useAgentNodeStore((s) => (
    pendingNodeId !== null && s.taskRequests[pendingNodeId] === true
  ));
  const failureNodeId = failure?.nodeId ?? null;
  const failureNodeUseWorktree = useAgentNodeStore((s) => (
    failureNodeId === null ? undefined : s.nodesById[failureNodeId]?.use_worktree
  ));

  // The mesh disappeared between open request and render (delete /
  // refetch race). Reset the store flag and bail — the next open
  // call from the canvas empty state will re-resolve the mesh.
  // MUST run in an effect: calling `close()` synchronously inside
  // the render body is a store write during render, which React 19
  // flags as a side-effect (and warns under StrictMode). Effect
  // runs after commit, so the first paint still shows nothing
  // (the early return below) and the close happens before the
  // next render.
  useEffect(() => {
    if (targetMesh === null) close();
  }, [targetMesh, close]);

  useLayoutEffect(() => {
    if (failure) retryRef.current?.focus();
  }, [failure]);

  useEffect(() => {
    if (pendingLaunch === null) return;
    if (pendingStatus === 'error') {
      inFlightRef.current = false;
      setFailure({
        message: pendingError ?? 'The agent failed to start.',
        attempt: pendingLaunch.attempt,
        nodeId: pendingLaunch.nodeId,
      });
      setPendingLaunch(null);
      return;
    }
    if (pendingTask || (pendingStatus !== undefined && pendingStatus !== 'idle' && pendingStatus !== 'spawning')) {
      inFlightRef.current = false;
      setPendingLaunch(null);
      close();
    }
  }, [pendingLaunch, pendingStatus, pendingTask, pendingError, close]);

  useEffect(() => {
    if (pendingLaunch === null) return;
    const timer = setTimeout(() => {
      inFlightRef.current = false;
      setPendingLaunch(null);
      close();
    }, LAUNCH_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pendingLaunch, close]);

  const busy = spawning || pendingLaunch !== null;

  useLayoutEffect(() => {
    if (busy) busyRef.current?.focus();
  }, [busy]);

  if (targetMesh === null) return null;

  const useWorktree = locationOverride ?? targetMesh.use_worktree;
  const nodeExists = failure !== null && failure.nodeId !== null;
  const radioLocation = failure !== null && failure.nodeId !== null
    ? (failureNodeUseWorktree ?? failure.attempt.useWorktree)
    : useWorktree;

  const runSpawn = async (attempt: SpawnAttempt, existingNodeId: number | null) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setSpawning(true);
    setFailure(null);
    try {
      if (existingNodeId !== null) {
        const prompt = options?.initialPrompt?.trim() ?? '';
        await spawnAgent(existingNodeId, attempt.providerId, prompt ? { prefill: prompt } : {});
        setSpawning(false);
        setPendingLaunch({ nodeId: existingNodeId, attempt });
      } else {
        // The store owns creation, navigation and spawning; the canvas and
        // sidebar pass the same worktree override and initial prompt.
        await selectProviderForMesh(
          targetMesh.id,
          targetMesh.name,
          targetMesh.path,
          attempt.providerId,
          attempt.useWorktree,
          options?.initialPrompt,
          attempt.configurationId,
          attempt.loginId,
          node => { createdNodeIdRef.current = node.id; },
        );
        setSpawning(false);
        const nodeId = createdNodeIdRef.current;
        if (nodeId === null) {
          inFlightRef.current = false;
          close();
          return;
        }
        setPendingLaunch({ nodeId, attempt });
      }
    } catch (error) {
      inFlightRef.current = false;
      setSpawning(false);
      setFailure({ message: formatError(error), attempt, nodeId: createdNodeIdRef.current });
    }
  };

  const handleSelect = async (providerId: string, altKey: boolean, configurationId?: string, loginId?: string) => {
    if (inFlightRef.current) return;
    const selectedLocation = altKey ? !useWorktree : useWorktree;
    if (selectedLocation !== useWorktree) setLocationOverride(selectedLocation);
    createdNodeIdRef.current = null;
    await runSpawn({ providerId, useWorktree: selectedLocation, configurationId, loginId }, null);
  };

  const retrySpawn = async () => {
    if (!failure || inFlightRef.current) return;
    const nodeId = failure.nodeId;
    const attempt = nodeId === null ? { ...failure.attempt, useWorktree } : failure.attempt;
    createdNodeIdRef.current = nodeId;
    await runSpawn(attempt, nodeId);
  };

  const spawnInMeshRoot = async () => {
    if (!failure || inFlightRef.current) return;
    setLocationOverride(false);
    const attempt = { ...failure.attempt, useWorktree: false };
    createdNodeIdRef.current = null;
    await runSpawn(attempt, null);
  };

  const providerListLoading = providerReadiness.status === 'loading' && providerList.length === 0;
  const providerListFailed = providerReadiness.status === 'failed' && providerList.length === 0;
  const noAgent = providerReadiness.status === 'loaded' && !hasSpawnableAgent(providerList);
  const failureDetail = failure === null
    ? ''
    : nodeExists
      ? 'The node was created and keeps the location it was created in.'
      : `Retrying starts a fresh spawn in ${useWorktree ? 'a worktree' : 'the mesh root'}.`;

  return (
    <Modal
      onClose={close}
      defaultFocusRef={options?.providerId && !options?.configurationId ? undefined : searchRef}
      labelledBy="canvas-spawn-menu-title"
      maxWidth="max-w-xl"
      className="flex max-h-[calc(100dvh-32px)] flex-col"
    >
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
        <div className="min-w-0">
          <h2 id="canvas-spawn-menu-title" className="text-lg font-semibold text-text-primary">Spawn agent</h2>
          <p className="line-clamp-2 text-meta text-text-secondary wrap-anywhere" title={targetMesh.name}>{targetMesh.name}</p>
        </div>
        <ModalCloseButton onClose={close} />
      </header>
      <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-4 py-3">
        {failure && (
          <div
            role="alert"
            data-testid="canvas-spawn-menu-error"
            className="rounded-md border border-status-error/40 bg-status-error/10 px-3 py-2"
          >
            <p className="text-label font-medium text-status-error">Spawn failed</p>
            <p className="mt-1 text-meta text-text-secondary wrap-anywhere">{failure.message}</p>
            <p className="mt-1 text-micro text-text-muted">{failureDetail}</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                ref={retryRef}
                type="button"
                onClick={() => { void retrySpawn(); }}
                data-testid="canvas-spawn-menu-retry"
                className="rounded-md border border-transparent bg-accent-cyan/80 text-on-accent-cyan hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted px-3 py-1.5 text-label font-medium"
              >
                {nodeExists ? 'Retry launch' : 'Retry'}
              </button>
              {useWorktree && (
                <button
                  type="button"
                  onClick={() => { void spawnInMeshRoot(); }}
                  data-testid="canvas-spawn-menu-root-retry"
                  className="rounded-md border border-border-strong px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover hover:text-text-primary"
                >
                  Spawn in mesh root
                </button>
              )}
            </div>
          </div>
        )}
        {busy && (
          <div
            ref={busyRef}
            role="status"
            tabIndex={-1}
            data-testid="canvas-spawn-menu-busy"
            className="rounded-md border border-border-subtle bg-bg-card/60 px-3 py-2 text-label text-text-secondary outline-none"
          >
            {pendingLaunch === null ? 'Spawning…' : 'Starting agent…'}
          </div>
        )}
        {providerListLoading && (
          <div
            role="status"
            data-testid="canvas-spawn-menu-provider-loading"
            className="rounded-md border border-border-subtle bg-bg-card/60 px-3 py-2 text-label text-text-secondary"
          >
            Loading launch choices…
          </div>
        )}
        {providerListFailed && (
          <div
            role="alert"
            data-testid="canvas-spawn-menu-provider-error"
            className="rounded-md border border-status-error/40 bg-status-error/10 px-3 py-2"
          >
            <p className="text-label font-medium text-status-error">Launch choices could not be loaded</p>
            <p className="mt-1 text-meta text-text-secondary wrap-anywhere">{providerReadiness.error}</p>
            <button
              type="button"
              onClick={retryProviderList}
              className="mt-2 rounded-md border border-border-strong px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover hover:text-text-primary"
            >
              Retry
            </button>
          </div>
        )}
        {noAgent && (
          <div
            data-testid="canvas-spawn-menu-empty-state"
            className="rounded-md border border-border-subtle bg-bg-card/60 px-3 py-3"
          >
            <p className="text-label font-medium text-text-primary">No agent CLIs found</p>
            <p className="mt-1 text-meta text-text-secondary">
              Install Claude Code, Codex, Antigravity, or OpenCode, or add a
              provider key in Settings under Providers.
            </p>
            <SafeLink
              url={PREREQUISITES_URL}
              external
              className="mt-2 inline-block text-meta text-text-secondary hover:text-text-primary hover:underline"
              title="Open the setup instructions on GitHub"
            >
              View setup instructions
            </SafeLink>
          </div>
        )}
        <div className="space-y-3" aria-busy={busy} inert={busy ? true : undefined}>
          <fieldset className="border-0 p-0 m-0" data-testid="canvas-spawn-location" disabled={nodeExists}>
            <legend className="mb-1 text-micro text-text-muted">Spawn location</legend>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <label className="flex cursor-pointer items-center gap-2 text-micro text-text-primary">
                <input
                  type="radio"
                  name="canvas-spawn-location"
                  checked={radioLocation}
                  onChange={() => setLocationOverride(true)}
                  data-testid="canvas-spawn-location-worktree"
                  className="accent-accent-cyan"
                />
                <span>Worktree</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-micro text-text-primary">
                <input
                  type="radio"
                  name="canvas-spawn-location"
                  checked={!radioLocation}
                  onChange={() => setLocationOverride(false)}
                  data-testid="canvas-spawn-location-mesh-root"
                  className="accent-accent-cyan"
                />
                <span>Mesh root</span>
              </label>
            </div>
            <p className="mt-1 text-micro text-text-muted">
              {nodeExists
                ? 'This node keeps its location.'
                : locationOverride !== null && locationOverride !== targetMesh.use_worktree
                  ? 'Overriding the mesh default for this spawn.'
                  : `Following the mesh default (${targetMesh.use_worktree ? 'worktree' : 'mesh root'}).`}
            </p>
          </fieldset>
          <button type="button" onClick={() => { close(); enterMesh(targetMesh.id, { probeTab: 'prompts' }); }}
            className="min-h-8 w-full rounded-md border border-border-default px-3 py-2 text-left text-label text-text-primary hover:bg-bg-card-hover">
            Choose a prompt…
          </button>
          {!providerListLoading && !providerListFailed && (
            <div className="rounded-md border border-border-default">
              <GroupedProviderMenu
                providers={providerList}
                initialProviderId={options?.providerId}
                initialConfigurationId={options?.configurationId}
                searchRef={searchRef}
                onSelect={handleSelect}
                onClose={close}
                closeOnTab={false}
              />
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
