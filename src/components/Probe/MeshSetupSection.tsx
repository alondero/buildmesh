import { useCallback, useEffect, useRef, useState } from 'react';
import type { Mesh } from '../../types/generated/Mesh';
import type { MeshSetupReview } from '../../types/generated/MeshSetupReview';
import type { MeshSetupReviewItem } from '../../types/generated/MeshSetupReviewItem';
import type { SpawnOption } from '../../lib/groups';
import { applyMeshSetupProposal, discardMeshSetupProposal, getMeshSetupReview } from '../../lib/tauri/mesh';
import { subscribeMeshSetupProposalChanges } from '../../lib/streams/meshSetupProposalStream';
import { formatSetupValue } from '../../lib/meshSetupFormat';
import { formatError } from '../../lib/errorUtils';
import { focusNode } from '../../lib/navigation';
import { useMeshStore } from '../../stores/meshStore';
import { useMeshSettingsStore } from '../../stores/meshSettingsStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { PromptSpawnButton } from '../Prompts/PromptSpawnButton';
import { startMeshSetup } from '../Prompts/startMeshSetup';
import { MESH_SETUP_PROMPT_ID } from '../../lib/promptLibrary';
import { ProbeSection } from './ProbeSection';

const BUTTON_CLASS =
  'px-2 py-1.5 text-micro text-text-secondary hover:text-text-primary bg-bg-card hover:bg-bg-card-hover border border-border-subtle rounded-md transition-colors disabled:opacity-50';

function selectable(item: MeshSetupReviewItem): boolean {
  return !item.unchanged && item.problem === null;
}

function defaultSelection(review: MeshSetupReview | null): Set<string> {
  return new Set(review?.items.filter(selectable).map(item => item.setting) ?? []);
}

function ValueLines({ setting, value, tone }: { setting: string; value: unknown; tone: 'current' | 'proposed' }) {
  return <div className={`min-w-0 font-mono break-all ${tone === 'proposed' ? 'text-text-primary' : 'text-text-muted line-through decoration-text-muted/60'}`}>
    {formatSetupValue(setting, value).map((line, index) => <div key={index}>{line}</div>)}
  </div>;
}

export function MeshSetupSection({ mesh, providers }: { mesh: Mesh; providers: SpawnOption[] }) {
  const meshes = useMeshStore(state => state.meshes);
  const [review, setReview] = useState<MeshSetupReview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState(false);
  const meshId = mesh.id;
  const current = useRef(meshId);
  const loadTicket = useRef(0);
  const setupNodeName = useAgentNodeStore(state => review?.node_id == null ? null : state.nodesById[review.node_id]?.name ?? null);
  const promptProviders = providers.filter(option => option.capabilities?.accepts_initial_prompt ?? option.harness_id !== 'terminal');

  const show = useCallback((next: MeshSetupReview | null) => {
    loadTicket.current += 1;
    setReview(next);
    setSelected(defaultSelection(next));
  }, []);

  const load = useCallback((target: number) => {
    const ticket = ++loadTicket.current;
    getMeshSetupReview(target)
      .then(next => { if (current.current === target && ticket === loadTicket.current) show(next); })
      .catch(cause => { if (current.current === target && ticket === loadTicket.current) setError(formatError(cause)); });
  }, [show]);

  useEffect(() => {
    current.current = meshId;
    setReview(null); setError(null); setNotice(null);
    load(meshId);
    return subscribeMeshSetupProposalChanges(changed => { if (changed === meshId) load(meshId); });
  }, [meshId, load]);

  const apply = async () => {
    const settings = [...selected];
    if (!review || settings.length === 0) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const result = await applyMeshSetupProposal(meshId, review.proposed_at, settings);
      if (result.applied.length > 0) await useMeshStore.getState().refreshMeshes();
      if (current.current !== meshId) return;
      show(result.review);
      if (result.failed.length > 0) {
        setError(result.failed.map(failure => `${failure.setting}: ${failure.error}`).join('\n'));
      }
      if (result.applied.length > 0) {
        setNotice(`Applied ${result.applied.length} ${result.applied.length === 1 ? 'change' : 'changes'}.`);
        await useMeshSettingsStore.getState().load({ meshId, meshPath: mesh.path, fallbackName: mesh.name });
      }
    } catch (cause) {
      if (current.current !== meshId) return;
      setError(formatError(cause));
      load(meshId);
    } finally {
      setBusy(false);
    }
  };

  const discard = async (settings: string[] | null) => {
    if (!review) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const next = await discardMeshSetupProposal(meshId, review.proposed_at, settings);
      if (current.current === meshId) show(next);
    } catch (cause) {
      if (current.current !== meshId) return;
      setError(formatError(cause));
      load(meshId);
    } finally {
      setBusy(false);
    }
  };

  const launch = async (providerId?: string, configurationId?: string, loginId?: string) => {
    setLaunching(true); setError(null); setNotice(null);
    try {
      await startMeshSetup(mesh, { providerId, configurationId, loginId });
    } catch (cause) {
      setError(formatError(cause));
    } finally {
      setLaunching(false);
    }
  };

  const toggle = (setting: string) => setSelected(previous => {
    const next = new Set(previous);
    if (next.has(setting)) next.delete(setting); else next.add(setting);
    return next;
  });

  return <ProbeSection title="Agent setup" testId="project-settings-mesh-setup"
    description="An agent inspects this repository and proposes build, run, command and worktree settings. You review each change here before anything is applied. Run it again whenever the project changes.">
    <div className="flex flex-wrap items-center gap-2">
      <PromptSpawnButton meshId={meshId} meshes={meshes} promptId={MESH_SETUP_PROMPT_ID} name="Mesh setup agent"
        providers={promptProviders} busy={launching} disabled={busy || launching || promptProviders.length === 0}
        onSpawn={(providerId, configurationId, loginId) => launch(providerId, configurationId, loginId)} />
      <span className="text-micro text-text-muted">{review ? 'Run the setup agent again' : 'Run the setup agent'}</span>
    </div>
    {promptProviders.length === 0 && <p className="text-micro text-text-secondary">Install an agent CLI to run the setup agent.</p>}
    {error && <p role="alert" className="whitespace-pre-wrap break-words text-micro text-status-error">{error}</p>}
    {notice && <p role="status" className="break-words text-micro text-text-secondary">{notice}</p>}
    {review && <div data-testid="mesh-setup-proposal" className="space-y-2">
      <div className="space-y-1">
        <p className="text-micro font-medium text-text-primary">Proposed changes</p>
        {review.summary && <p className="whitespace-pre-wrap break-words text-micro text-text-secondary">{review.summary}</p>}
        {review.node_id !== null && <button type="button" className="text-micro text-text-secondary underline hover:text-text-primary"
          onClick={() => focusNode(review.node_id!, { view: 'mesh', scope: 'node' })}>
          {setupNodeName ? `View ${setupNodeName}` : 'View the setup agent'}
        </button>}
      </div>
      <ul className="space-y-2">
        {review.items.map(item => <li key={item.setting} data-setting={item.setting}
          className="rounded-md border border-border-subtle p-2 space-y-1">
          <label className="flex min-w-0 items-start gap-2 text-micro text-text-primary">
            <input type="checkbox" className="mt-0.5 accent-accent-cyan" disabled={busy || !selectable(item)}
              checked={selected.has(item.setting)} onChange={() => toggle(item.setting)} />
            <span className="min-w-0 font-medium break-words">{item.label}</span>
          </label>
          <div className="grid min-w-0 gap-1 pl-5 text-micro">
            <ValueLines setting={item.setting} value={item.current} tone="current" />
            <ValueLines setting={item.setting} value={item.proposed} tone="proposed" />
            <p className="break-words text-text-secondary">{item.reason}</p>
            {item.unchanged && <p className="text-text-muted">Already set to this value.</p>}
            {item.problem && <p className="break-words text-status-error">Cannot apply: {item.problem}</p>}
          </div>
        </li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={BUTTON_CLASS} disabled={busy || selected.size === 0} onClick={() => void apply()}>
          {selected.size === review.items.length ? 'Apply all' : `Apply ${selected.size} selected`}
        </button>
        {selected.size > 0 && selected.size < review.items.length && <button type="button" className={BUTTON_CLASS} disabled={busy}
          onClick={() => void discard([...selected])}>Reject selected</button>}
        <button type="button" className={BUTTON_CLASS} disabled={busy} onClick={() => void discard(null)}>Dismiss proposal</button>
      </div>
    </div>}
  </ProbeSection>;
}
