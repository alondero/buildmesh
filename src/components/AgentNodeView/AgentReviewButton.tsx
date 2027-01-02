import { useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { enterMesh, revealRun } from '../../lib/navigation';
import { cancelCircuitRun, isAgentRunning, listCircuits, triggerCircuitFromNode } from '../../lib/tauri';
import type { SpawnOption } from '../../lib/groups';
import { blocksReviewCircuit } from '../Circuits/harnessReviewEligibility';
import type { AutopilotCircuit } from '../../types/generated/AutopilotCircuit';
import type { CircuitGraph } from '../../types/generated/CircuitGraph';
import { GroupedProviderMenu } from '../Providers/GroupedProviderMenu';
import { Modal, ModalCloseButton } from '../shared/Modal';
import { CircuitsIcon } from '../Probe/probeIcons';
import { useHarnessLogins } from '../../hooks/useHarnessLogins';
import type { AgentNode } from '../../types/generated/AgentNode';

/** A reviewer must be an agent, and Terminal is a plain shell — the backend
 *  refuses it too (`validate_reviewer_provider_id`), so it never reaches the
 *  picker. */
const excludeTerminal = (provider: SpawnOption) => provider.harness_id !== 'terminal';
const reviewOption = (provider: SpawnOption): SpawnOption => blocksReviewCircuit(provider.harness_id) && !provider.unavailable_reason
  ? { ...provider, unavailable_reason: `${provider.label} cannot be used as the reviewer: it has no turn-completion signal.` }
  : provider;

const reviewFieldClass = 'mt-1 block min-h-8 rounded-md border border-border-default bg-bg-input px-3 py-1.5 text-label text-text-primary focus:border-accent-cyan focus:outline-none';

export interface AgentReviewHandle {
  open: () => void;
}

interface AgentReviewButtonProps {
  node: AgentNode;
  providerList: SpawnOption[];
  label?: string;
  inMenu?: boolean;
  ref?: Ref<AgentReviewHandle>;
}

/** `label` is visible text beside the icon; the accessible name stays fixed. */
export function AgentReviewButton({ node, providerList, label, inMenu = false, ref }: AgentReviewButtonProps) {
  const [openMode, setOpenMode] = useState<'form' | 'unavailable' | null>(null);
  const [rounds, setRounds] = useState(3);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [circuits, setCircuits] = useState<AutopilotCircuit[]>([]);
  const [circuitId, setCircuitId] = useState<number | null>(null);
  const [reviewerProvider, setReviewerProvider] = useState('');
  const [reviewerLoginId, setReviewerLoginId] = useState<string | undefined>();
  const titleId = useId();
  const reasonId = useId();
  const workflowRef = useRef<HTMLSelectElement>(null);
  const changesRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const open = openMode !== null;
  const close = () => { if (!busy) setOpenMode(null); };
  const selectedLogin = useHarnessLogins(Boolean(reviewerLoginId)).find(login => login.id === reviewerLoginId);
  // The very Spawn Menu every other surface renders (ADR-0016): harness parents
  // with their saved Launch Configurations in the disclosure. Terminal is not an
  // agent, so it is dropped before bucketing — the backend enforces the same
  // invariant. Agent harnesses that cannot yield a turn stay *visible but
  // unavailable* so the gap is discoverable rather than a silently missing row.
  const reviewOptions = useMemo(() => providerList
    .filter(excludeTerminal)
    .map(reviewOption), [providerList]);
  // The stored selection is a Spawn Option id or a Launch Configuration id
  // (`launch/…`) — both are what the backend resolves — so the label beside the
  // heading is looked up from the same list, standing in for the value a native
  // select used to display.
  const reviewerLabel = reviewerProvider
    ? providerList.find(provider => provider.id === reviewerProvider)?.label ?? reviewerProvider
    : null;
  const ownership = useAgentNodeStore(s => s.circuitOwnerships[node.id]);
  const activeOwnership = ownership && ['pending', 'running', 'paused'].includes(ownership.state)
    ? ownership
    : null;
  // The backend's gate (`commands::circuit::trigger_circuit_from_node`) trusts
  // `PROCESS_REGISTRY.is_alive(&node_id)` over the DB status, so a node whose
  // process is up but whose status is still `pending`/`spawning` (transient
  // row, or one stuck on `Starting…` because of a fire-and-forget swallow
  // upstream) is still eligible. We poll `isAgentRunning` while the node is in
  // a transient state so the button flips enabled the moment the process is
  // actually registered. Outside transient states the DB status is the
  // cheaper source of truth.
  const statusEligible = node.status === 'running'
    || node.status === 'ready'
    || node.status === 'awaiting_input'
    || node.status === 'completed';
  const pollingLiveness = node.status === 'pending' || node.status === 'spawning';
  const processAlive = useAgentProcessAlive(node.id, pollingLiveness);
  // The source agent has to yield a turn before `await_source` can fire, and
  // the reviewer has to yield one before `verdict` can rule — so a harness that
  // cannot yield turns wedges the run instead of failing it. Mirror the
  // backend's harness-side gate (`circuit::compatibility::evaluate`) here so
  // the control is disabled rather than silently minting a stuck circuit.
  const circuitBlocked = blocksReviewCircuit(node.provider);
  const eligible = !circuitBlocked && (statusEligible || processAlive);
  const blockedReason = circuitBlocked
    ? 'This harness cannot report turn completion, so Buildmesh cannot run an automatic review here.'
    : null;
  const unavailable = !activeOwnership && !eligible;
  const unavailableReason = blockedReason ?? 'Resume this agent before starting a review.';
  const canInspectChanges = node.status !== 'archived';

  useEffect(() => {
    if (openMode !== 'form') return;
    let cancelled = false;
    listCircuits(node.mesh_id).then(rows => {
      if (cancelled) return;
      setCircuits(rows.filter(row => {
        try {
          const graph = JSON.parse(row.graph_json) as CircuitGraph;
          const roots = graph.nodes.filter(n => !graph.edges.some(e => e.to === n.id));
          return roots.length > 0 && roots.every(n => n.type.type === 'manual');
        } catch { return false; }
      }));
    }).catch(reason => { if (!cancelled) setError(String(reason)); });
    return () => { cancelled = true; };
  }, [openMode, node.mesh_id]);

  function showRun() {
    enterMesh(node.mesh_id, { nodeId: node.id, probeTab: 'circuits' });
  }

  // The backend treats whatever reaches it as a launch *selection*: a Launch
  // Configuration id (`launch/…`) resolves through
  // `launch_configurations::resolve`, which applies that recipe's model and
  // effort ahead of the harness's Mesh/application cascade, while a bare
  // Spawn Option id has no configuration and so falls through to the cascade.
  // (The built-in preset's spawn path clears the *graph's* mesh-derived
  // explicit model/effort in `resolve_review_spawn_inputs`; that layer is the
  // preset's own, not the picked configuration.) The menu hands both halves
  // back, so prefer the configuration when one was opened.
  function pickReviewer(providerId: string, _altKey: boolean, configurationId?: string, loginId?: string) {
    setReviewerProvider(configurationId ?? providerId);
    setReviewerLoginId(loginId);
  }

  async function start() {
    setBusy(true);
    setError(null);
    try {
      await triggerCircuitFromNode(
        node.id,
        circuitId,
        rounds,
        circuitId === null ? reviewerProvider || null : null,
        circuitId === null ? reviewerLoginId : undefined,
      );
      setOpenMode(null);
      showRun();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function cancelActive() {
    if (!activeOwnership) return;
    setBusy(true);
    setError(null);
    try {
      await cancelCircuitRun(activeOwnership.run_id);
      setOpenMode(null);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  function openDialog() {
    if (unavailable) {
      setOpenMode('unavailable');
      return;
    }
    setReviewerProvider('');
    setReviewerLoginId(undefined);
    setOpenMode('form');
  }

  useImperativeHandle(ref, () => ({ open: openDialog }));

  return <>
    {/* The violet text step is the text-safe one (issue #2737): the label
        lands on a Mesh-tinted node header, where the graphic accent measures
        3.94:1 on the audited Mesh and 3.45:1 at worst. The icon inherits the
        same colour, so the control still reads as the violet agent action. */}
    {!inMenu && <button type="button"
      aria-label={unavailable ? 'Review unavailable — explain why' : 'Start review or circuit'}
      title={unavailable ? unavailableReason : 'Start review or circuit'}
      aria-disabled={unavailable || undefined}
      aria-describedby={unavailable ? reasonId : undefined}
      onClick={openDialog}
      className={`inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-md text-accent-violet-strong hover:bg-accent-violet/15 aria-disabled:opacity-40 ${label ? 'px-1.5 text-label font-medium' : 'p-1'}`}
    ><CircuitsIcon className="h-3 w-3 shrink-0" strokeWidth={2} />{label}</button>}
    {!inMenu && unavailable && openMode === null && <span id={reasonId} className="sr-only">{unavailableReason}</span>}
    {open && (
      <Modal onClose={close} defaultFocusRef={openMode === 'unavailable' ? changesRef : workflowRef} labelledBy={titleId}
        describedBy={openMode === 'unavailable' ? reasonId : undefined} maxWidth="max-w-2xl"
        className="flex max-h-[calc(100dvh-32px)] flex-col">
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold">{openMode === 'unavailable' ? 'Review unavailable' : 'Start review or circuit'}</h2>
            <p className="line-clamp-2 text-meta text-text-secondary wrap-anywhere" title={node.name}>{node.name}</p>
          </div>
          <ModalCloseButton onClose={close} />
        </header>
        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain px-4 py-3">
          {openMode === 'unavailable' ? <>
            <p id={reasonId} className="text-label text-text-secondary">{unavailableReason}</p>
            {canInspectChanges && <p className="text-meta text-text-secondary">
              Open Agent Changes to inspect the work yourself. No review circuit will start.
            </p>}
          </> : activeOwnership ? <>
            <p className="text-label text-text-secondary">
              This agent is already controlled by Circuit #{activeOwnership.run_id} ({activeOwnership.state}).
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="min-h-8 rounded-md border border-border-strong px-3 py-1.5 text-meta text-accent-violet-strong hover:bg-bg-card-hover"
                onClick={() => {
                  setOpenMode(null);
                  revealRun(node.mesh_id, activeOwnership.run_id);
                }}>
                View circuit run #{activeOwnership.run_id}
              </button>
              <button type="button" disabled={busy} onClick={() => void cancelActive()}
                className="min-h-8 rounded-md px-3 py-1.5 text-meta text-status-error hover:bg-bg-card-hover disabled:opacity-40">
                Cancel active workflow
              </button>
            </div>
          </> : <>
            <div className="flex flex-wrap items-end gap-3">
              <label className="min-w-0 flex-[2_1_19rem] text-label font-medium">Workflow
                <select ref={workflowRef} value={circuitId ?? ''} onChange={e => setCircuitId(e.target.value ? Number(e.target.value) : null)}
                  className={`${reviewFieldClass} w-full font-normal`}>
                  <option value="">Automated review loop</option>
                  {circuits.map(circuit => <option key={circuit.id} value={circuit.id}>{circuit.name}</option>)}
                </select>
              </label>
              {circuitId === null && <label className="min-w-0 flex-[1_1_16rem] text-label font-medium">Maximum review rounds
                <input type="number" min={1} max={10} value={rounds}
                  onChange={e => setRounds(Number(e.target.value))}
                  className={`${reviewFieldClass} w-20 max-w-full font-normal`} />
              </label>}
            </div>
            {circuitId === null ? <>
              <p className="text-meta text-text-secondary">
                Review starts when this agent finishes. It repeats after fixes until approval or the round limit.
              </p>
              <section>
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <h3 className="text-label font-medium">Reviewer launch configuration</h3>
                  <p className="min-w-0 text-meta text-text-secondary wrap-anywhere" aria-live="polite">
                    Using <span className="font-medium text-text-primary" data-testid="reviewer-provider-selection">{reviewerLabel ?? 'default reviewer'}{selectedLogin ? ` · ${selectedLogin.label}` : ''}</span>
                  </p>
                </div>
                <div className="rounded-md border border-border-default">
                  <GroupedProviderMenu providers={reviewOptions} decorate={reviewOption} onSelect={pickReviewer}
                    searchRef={searchRef} onClose={close} closeOnTab={false}
                    leadingAction={{ id: '__default', label: 'Use default reviewer',
                      testId: 'reviewer-provider-default', onSelect: () => { setReviewerProvider(''); setReviewerLoginId(undefined); } }} />
                </div>
              </section>
              <details className="text-meta text-text-secondary">
                <summary className="min-h-6 cursor-pointer hover:text-text-primary">How the reviewer is launched</summary>
                <p className="mt-1">The default uses the Reviewer provider from Settings, or this agent’s provider.
                  Model and effort come from the selected Launch Configuration, then Mesh and app settings.
                  Pause or cancel from the circuit Overview.</p>
              </details>
            </> : <p className="text-meta text-text-secondary">
              This agent triggers the Circuit. Its configured steps control when work starts.
              You can pause or cancel in Circuits.
            </p>}
          </>}
        </div>
        <footer className="shrink-0 space-y-2 border-t border-border-subtle px-4 py-3">
          {openMode === 'unavailable' ? (
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" onClick={close}
                className="min-h-8 rounded-md border border-border-strong px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover hover:text-text-primary">Close</button>
              {canInspectChanges && <button type="button" ref={changesRef}
                onClick={() => { if (enterMesh(node.mesh_id, { nodeId: node.id, probeTab: 'review' })) setOpenMode(null); }}
                className="min-h-8 rounded-md border border-border-strong px-3 py-1.5 text-label text-accent-violet-strong hover:bg-bg-card-hover"
              >Open Agent Changes</button>}
            </div>
          ) : <>
            {error && <p role="alert" tabIndex={0} className="max-h-[25dvh] overflow-y-auto text-meta text-status-error wrap-anywhere">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" disabled={busy} onClick={close}
                className="min-h-8 rounded-md border border-border-strong px-3 py-1.5 text-label text-text-secondary hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-40">Cancel</button>
              {!activeOwnership && (
                <button type="button" disabled={busy || !Number.isInteger(rounds) || rounds < 1 || rounds > 10}
                  onClick={() => void start()}
                  className="min-h-8 rounded-md border border-accent-violet/30 bg-accent-violet/20 px-3 py-1.5 text-label font-medium text-accent-violet-strong hover:bg-accent-violet/25 disabled:opacity-40"
                >{busy ? 'Starting…' : circuitId === null ? 'Start review' : 'Start Circuit'}</button>
              )}
            </div>
          </>}
        </footer>
      </Modal>
    )}
  </>;
}

/**
 * Reactively reports whether `nodeId` has a live agent process, polled while
 * `active` is true and skipped entirely otherwise. Used by
 * [`AgentReviewButton`] to mirror the backend's actual safety gate
 * (`PROCESS_REGISTRY.is_alive`) instead of the DB status alone — a row
 * stranded on `pending`/`spawning` by an upstream fire-and-forget swallow
 * still lights up as eligible the instant its PTY reader is registered.
 *
 * Polling has a hard ceiling so a node that genuinely never reaches a live
 * process doesn't keep the IPC round-tripping forever: after
 * [`LIVENESS_POLL_TIMEOUT_MS`] the interval stops, the returned value
 * freezes at its last known state, and the consumer (`AgentReviewButton`)
 * correctly keeps the review button disabled. The status badge itself
 * still drives the UI — a stuck row keeps showing "Starting…" (or "Error"
 * once the backend's detached-spawn wrapper surfaces the failure), and a
 * status-becomes-`running` change re-arms polling via the `active` dep.
 */
const LIVENESS_POLL_TIMEOUT_MS = 60_000;

export function useAgentProcessAlive(nodeId: number, active: boolean): boolean {
  const [alive, setAlive] = useState<boolean>(false);

  useEffect(() => {
    if (!active) {
      // Reset to the safe default when polling stops so a transient-to-stable
      // transition cannot leave the previous poll's `true` lingering past the
      // point where the consumer stops trusting it.
      setAlive(false);
      return;
    }
    let cancelled = false;
    const check = async () => {
      try {
        const result = await isAgentRunning(nodeId);
        if (!cancelled) setAlive(result);
      } catch {
        // The backend may transiently reject during startup races; treat as
        // "unknown, not alive" and let the next poll retry.
        if (!cancelled) setAlive(false);
      }
    };
    void check();
    const intervalId = window.setInterval(check, 1000);
    const timeoutId = window.setTimeout(() => {
      cancelled = true;
      window.clearInterval(intervalId);
    }, LIVENESS_POLL_TIMEOUT_MS);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      window.clearTimeout(timeoutId);
    };
  }, [nodeId, active]);

  return alive;
}
