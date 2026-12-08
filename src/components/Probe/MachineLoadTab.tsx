/**
 * MachineLoadTab — the Machine Probe destination.
 *
 * Answers "can this machine take more parallel agents?" from measurements:
 * the headroom sentence first, then what is using the CPU and memory now
 * (each Mesh in its own colour, Buildmesh itself, the WSL VM, other apps),
 * the rolling window's history, and each Mesh's agents.
 *
 * Cost: the tab polls `get_machine_load` every two seconds only while it is
 * mounted and the window is visible; each read is an in-memory summary of
 * the backend's history, and reading is what moves the backend sampler to its
 * fast interval. Closing the tab lets the sampler fall back to one sample
 * every ten seconds. See docs/development/machine-load.md.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { getMachineLoad } from '../../lib/tauri/app';
import { useProbeResource, type ProbeLoadContext, type ProbeLoader } from '../../lib/probeResource';
import {
  DEFAULT_LOAD_WINDOW,
  LOAD_WINDOWS,
  binAgeLabel,
  breakdownSegments,
  capacity,
  formatAmount,
  formatBytes,
  formatCores,
  headroomCopy,
  statFor,
  type LoadResource,
  type LoadSegment,
  type LoadWindowId,
  type MeshIdentity,
  type VerdictTone,
} from '../../lib/machineLoad';
import { getMeshColor } from '../../lib/meshColors';
import { useMeshStore } from '../../stores/meshStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import type { MachineLoad } from '../../types/generated/MachineLoad';
import type { MeshLoad } from '../../types/generated/MeshLoad';
import type { LoadStat } from '../../types/generated/LoadStat';
import { EmptyState, ErrorState, LoadingState } from '../shared/Spinner';
import { ProbeTabBody } from './ProbeTabBody';
import { ProbeToolbar } from './ProbeToolbar';
import { ProbeFilterSegments } from './ProbeChoiceStrip';

const POLL_MS = 2000;

const loaders = new Map<number, ProbeLoader<MachineLoad>>();
function loaderFor(windowSecs: number): ProbeLoader<MachineLoad> {
  let loader = loaders.get(windowSecs);
  if (!loader) {
    loader = () => getMachineLoad(windowSecs);
    loaders.set(windowSecs, loader);
  }
  return loader;
}

/** The registry's shared read: the default window. */
export function loadMachineLoad(_context: ProbeLoadContext, _signal: AbortSignal) {
  return getMachineLoad(Number(DEFAULT_LOAD_WINDOW));
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

function useMeshIdentity(): (meshId: number) => MeshIdentity {
  const meshesById = useMeshStore(s => s.meshesById);
  return useMemo(() => (meshId: number) => {
    const mesh = meshesById.get(meshId);
    return {
      name: mesh?.name ?? 'Removed mesh',
      color: getMeshColor(meshId, mesh?.color).hex,
    };
  }, [meshesById]);
}

export function MachineLoadTab() {
  const [windowId, setWindowId] = useState<LoadWindowId>(DEFAULT_LOAD_WINDOW);
  const [chartResource, setChartResource] = useState<LoadResource>('cpu');
  const visible = useDocumentVisible();
  const windowSecs = Number(windowId);
  const resource = useProbeResource(
    loaderFor(windowSecs),
    { meshId: null },
    `host:${windowSecs}:${visible ? 'live' : 'paused'}`,
    { pollIntervalMs: visible ? POLL_MS : undefined },
  );
  // A window change starts a new read; keep showing the last answer meanwhile.
  const last = useRef<MachineLoad | null>(null);
  if (resource.state.data) last.current = resource.state.data;
  const load = resource.state.data ?? last.current;
  const meshIdentity = useMeshIdentity();

  return (
    <div className="flex flex-col h-full" data-testid="machine-load">
      <ProbeToolbar>
        <ProbeFilterSegments
          label="History window"
          items={LOAD_WINDOWS}
          value={windowId}
          onChange={setWindowId}
        />
      </ProbeToolbar>
      {resource.state.error !== null && load !== null && (
        <div role="alert" className="px-3 py-1 text-xs text-status-error shrink-0 break-words">
          <span className="font-semibold">Update failed:</span> {resource.state.error} — showing the last reading
        </div>
      )}
      <ProbeTabBody className="space-y-4">
        {load === null ? (
          resource.state.error !== null ? (
            <ErrorState title="Failed to read machine load" detail={resource.state.error} />
          ) : (
            <LoadingState label="Measuring…" />
          )
        ) : !load.supported ? (
          <EmptyState
            label="Machine load is off."
            hint="Sampling is unavailable on this platform or was turned off with BUILDMESH_MACHINE_LOAD=0."
          />
        ) : (
          <>
            <HeadroomSummary load={load} />
            <section aria-label="Current use" className="space-y-2">
              <UsageBar load={load} resource="cpu" meshIdentity={meshIdentity} />
              <UsageBar load={load} resource="memory" meshIdentity={meshIdentity} />
              <BreakdownLegend segments={breakdownSegments(load, 'cpu', meshIdentity)} />
            </section>
            <section aria-label="History" className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-micro uppercase tracking-wide text-text-muted">History</h3>
                <ProbeFilterSegments
                  label="History resource"
                  items={[{ id: 'cpu', label: 'CPU' }, { id: 'memory', label: 'Memory' }]}
                  value={chartResource}
                  onChange={setChartResource}
                />
              </div>
              <HistoryChart load={load} resource={chartResource} />
            </section>
            <MeshList load={load} meshIdentity={meshIdentity} />
            <SamplerNote load={load} />
          </>
        )}
      </ProbeTabBody>
    </div>
  );
}

const TONE_CLASS: Record<VerdictTone, string> = {
  good: 'text-status-success bg-status-success-bg',
  warning: 'text-status-warning bg-status-warning-bg',
  critical: 'text-status-error bg-status-error-bg',
  neutral: 'text-text-secondary bg-bg-card-hover',
};
const TONE_GLYPH: Record<VerdictTone, string> = {
  good: '✓',
  warning: '!',
  critical: '✕',
  neutral: '…',
};

function HeadroomSummary({ load }: { load: MachineLoad }) {
  const copy = headroomCopy(load);
  return (
    <section aria-label="Headroom" className="rounded-md bg-bg-card p-3 space-y-1.5" data-testid="machine-load-headroom">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="text-base font-semibold text-text-primary min-w-0 break-words">{copy.headline}</p>
        <span className={`shrink-0 inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-2xs font-medium ${TONE_CLASS[copy.tone]}`}>
          <span aria-hidden="true">{TONE_GLYPH[copy.tone]}</span>
          {copy.status}
        </span>
      </div>
      <p className="text-xs text-text-secondary break-words" title={copy.explain}>{copy.detail}</p>
    </section>
  );
}

function segmentFill(segment: LoadSegment): string {
  return segment.hatched
    ? `repeating-linear-gradient(45deg, ${segment.color} 0 2px, transparent 2px 5px)`
    : segment.color;
}

function UsageBar({ load, resource, meshIdentity }: {
  load: MachineLoad;
  resource: LoadResource;
  meshIdentity: (meshId: number) => MeshIdentity;
}) {
  const total = capacity(load, resource);
  const machine = statFor(load.machine, resource);
  const segments = breakdownSegments(load, resource, meshIdentity);
  const label = resource === 'cpu' ? 'CPU' : 'Memory';
  const used = resource === 'cpu' ? machine.now.toFixed(1) : formatBytes(machine.now);
  const of = resource === 'cpu' ? `${total} cores` : formatBytes(total);
  const high = resource === 'cpu'
    ? `p95 ${formatCores(machine.p95)}`
    : `peak ${formatBytes(machine.peak)}`;
  const note = resource === 'memory'
    ? ' Memory is resident memory; a shared library counts in every process that loads it.'
    : '';
  const summary = segments.map(s => `${s.label} ${formatAmount(s.value, resource)}`).join(', ');
  return (
    <div className="space-y-1" data-testid={`machine-load-bar-${resource}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
        <span className="font-medium text-text-primary">{label}</span>
        <span className="text-text-secondary tabular-nums" title={`Window ${high}.${note}`}>{used} / {of}</span>
      </div>
      <div
        role="img"
        aria-label={`${label}: ${formatAmount(machine.now, resource)} of ${of} in use, window ${high}. ${summary}.`}
        className="flex h-3 w-full gap-[2px] overflow-hidden rounded-sm bg-bg-card-hover"
      >
        {total > 0 && segments.map(segment => (
          <div
            key={segment.key}
            title={`${segment.label}: ${formatAmount(segment.value, resource)}`}
            className="h-full"
            style={{ width: `${Math.min(100, (segment.value / total) * 100)}%`, background: segmentFill(segment) }}
          />
        ))}
      </div>
    </div>
  );
}

function BreakdownLegend({ segments }: { segments: LoadSegment[] }) {
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-2xs text-text-secondary" aria-label="Legend">
      {segments.map(segment => (
        <li key={segment.key} className="inline-flex items-center gap-1 min-w-0">
          <span aria-hidden="true" className="inline-block h-2 w-2 shrink-0 rounded-sm" style={{ background: segmentFill(segment) }} />
          <span className="break-words">{segment.label}</span>
        </li>
      ))}
      <li className="inline-flex items-center gap-1">
        <span aria-hidden="true" className="inline-block h-2 w-2 shrink-0 rounded-sm bg-bg-card-hover" />
        Free
      </li>
    </ul>
  );
}

const CHART_HEIGHT = 64;

/** Contiguous runs of sampled bins, so a sampling gap draws as a gap. */
export function runs(history: (number | null)[]): [number, number][][] {
  const result: [number, number][][] = [];
  let current: [number, number][] = [];
  history.forEach((value, index) => {
    if (value === null) {
      if (current.length) result.push(current);
      current = [];
    } else {
      current.push([index + 0.5, value]);
    }
  });
  if (current.length) result.push(current);
  return result;
}

function HistoryChart({ load, resource }: { load: MachineLoad; resource: LoadResource }) {
  const machine = statFor(load.machine, resource);
  const buildmesh = statFor(load.buildmesh, resource);
  const bins = machine.history.length;
  const max = Math.max(capacity(load, resource), 1e-9);
  const [hover, setHover] = useState<number | null>(null);
  const y = (value: number) => CHART_HEIGHT - (Math.min(value, max) / max) * CHART_HEIGHT;
  const line = (points: [number, number][]) => points.map(([x, v], i) => `${i ? 'L' : 'M'}${x},${y(v)}`).join(' ');
  const area = (points: [number, number][]) =>
    `${line(points)} L${points[points.length - 1][0]},${CHART_HEIGHT} L${points[0][0]},${CHART_HEIGHT} Z`;

  const onPointer = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const index = Math.floor(((event.clientX - rect.left) / rect.width) * bins);
    setHover(Math.max(0, Math.min(bins - 1, index)));
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    setHover(current => Math.max(0, Math.min(bins - 1, (current ?? bins - 1) + step)));
  };
  const hovered = hover === null ? null : {
    age: binAgeLabel(hover, bins, load.window_secs),
    machine: machine.history[hover],
    buildmesh: buildmesh.history[hover],
  };
  const what = resource === 'cpu' ? 'CPU' : 'memory';

  return (
    <div className="space-y-1" data-testid="machine-load-history">
      <div
        role="img"
        tabIndex={0}
        aria-label={`Machine ${what} over the window: average ${formatAmount(machine.avg, resource)}, peak ${formatAmount(machine.peak, resource)}; Buildmesh average ${formatAmount(buildmesh.avg, resource)}. Use the arrow keys to read individual moments.`}
        className="relative h-16 mt-4 border-b border-border-default focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan"
        onPointerMove={onPointer}
        onPointerLeave={() => setHover(null)}
        onKeyDown={onKey}
        onBlur={() => setHover(null)}
      >
        <svg className="absolute inset-0 h-full w-full overflow-visible" viewBox={`0 0 ${bins} ${CHART_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          <line x1={0} x2={bins} y1={0} y2={0} stroke="var(--color-border-subtle)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          {runs(machine.history).map((points, i) => (
            <g key={`m${i}`}>
              <path d={area(points)} fill="var(--color-text-secondary)" opacity={0.1} />
              <path d={line(points)} fill="none" stroke="var(--color-text-secondary)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            </g>
          ))}
          {runs(buildmesh.history).map((points, i) => (
            <path key={`b${i}`} d={line(points)} fill="none" stroke="var(--color-accent-cyan)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        {hover !== null && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-px bg-border-strong" style={{ left: `${((hover + 0.5) / bins) * 100}%` }} />
        )}
        <span aria-hidden="true" className="pointer-events-none absolute left-0 top-0 -translate-y-full text-2xs text-text-muted tabular-nums">
          {formatAmount(capacity(load, resource), resource)}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-2xs text-text-secondary">
        {hovered ? (
          <span className="tabular-nums" data-testid="machine-load-history-readout">
            {hovered.age}: machine {hovered.machine === null ? 'no sample' : formatAmount(hovered.machine, resource)}
            {hovered.buildmesh != null && ` · Buildmesh ${formatAmount(hovered.buildmesh, resource)}`}
          </span>
        ) : (
          <span className="inline-flex flex-wrap gap-x-3">
            <span className="inline-flex items-center gap-1"><span aria-hidden="true" className="inline-block h-0.5 w-3 bg-text-secondary" />Machine</span>
            <span className="inline-flex items-center gap-1"><span aria-hidden="true" className="inline-block h-0.5 w-3 bg-accent-cyan" />Buildmesh and agents</span>
          </span>
        )}
        <span className="text-text-muted">last {LOAD_WINDOWS.find(w => w.secs === load.window_secs)?.label ?? `${load.window_secs} s`}</span>
      </div>
    </div>
  );
}

function Sparkline({ stat, max, color }: { stat: LoadStat; max: number; color: string }) {
  const bins = stat.history.length;
  const top = Math.max(max, 1e-9);
  return (
    <svg className="h-4 w-14 shrink-0" viewBox={`0 0 ${bins} 16`} preserveAspectRatio="none" aria-hidden="true">
      {runs(stat.history).map((points, i) => (
        <path
          key={i}
          d={points.map(([x, v], j) => `${j ? 'L' : 'M'}${x},${16 - (Math.min(v, top) / top) * 15}`).join(' ')}
          fill="none"
          stroke={color}
          strokeWidth={2}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

function MeshList({ load, meshIdentity }: { load: MachineLoad; meshIdentity: (meshId: number) => MeshIdentity }) {
  if (load.meshes.length === 0) {
    return (
      <section aria-label="Meshes">
        <h3 className="text-micro uppercase tracking-wide text-text-muted mb-1">Meshes</h3>
        <p className="text-xs text-text-secondary">No agents ran in this window.</p>
      </section>
    );
  }
  const busiest = Math.max(...load.meshes.map(mesh => mesh.usage.cpu_cores.peak), 0.1);
  return (
    <section aria-label="Meshes" className="space-y-1">
      <h3 className="text-micro uppercase tracking-wide text-text-muted">Meshes</h3>
      <ul className="space-y-1">
        {load.meshes.map(mesh => (
          <MeshRow key={mesh.mesh_id} mesh={mesh} identity={meshIdentity(mesh.mesh_id)} sparkMax={busiest} />
        ))}
      </ul>
    </section>
  );
}

function MeshRow({ mesh, identity, sparkMax }: { mesh: MeshLoad; identity: MeshIdentity; sparkMax: number }) {
  const [open, setOpen] = useState(false);
  const nodesById = useAgentNodeStore(s => s.nodesById);
  const { cpu_cores: cpu, memory_bytes: memory } = mesh.usage;
  const agents = mesh.agents.length;
  return (
    <li className="rounded-md bg-bg-card" data-testid={`machine-load-mesh-${mesh.mesh_id}`}>
      <button
        type="button"
        aria-expanded={agents > 0 ? open : undefined}
        disabled={agents === 0}
        onClick={() => setOpen(value => !value)}
        className="flex w-full min-h-[24px] items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-bg-card-hover disabled:hover:bg-transparent focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent-cyan"
      >
        <span aria-hidden="true" className="mt-1 inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: identity.color }} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline justify-between gap-x-2">
            <span className="text-xs font-medium text-text-primary break-words">{identity.name}</span>
            <span className="text-xs text-text-primary tabular-nums">{formatCores(cpu.now)} · {formatBytes(memory.now)}</span>
          </span>
          <span className="flex flex-wrap items-center justify-between gap-x-2 text-2xs text-text-secondary tabular-nums">
            <span title={`Window average ${formatCores(cpu.avg)}, ${formatBytes(memory.avg)}`}>
              peak {formatCores(cpu.peak)}, {formatBytes(memory.peak)} · {agents === 0 ? 'no live agents' : `${agents} agent${agents === 1 ? '' : 's'}`}
            </span>
            <Sparkline stat={cpu} max={sparkMax} color={identity.color} />
          </span>
        </span>
      </button>
      {open && agents > 0 && (
        <ul className="space-y-0.5 px-2 pb-2 pl-6" aria-label={`Agents in ${identity.name}`}>
          {mesh.agents.map(agent => (
            <li key={agent.node_id} className="flex flex-wrap items-baseline justify-between gap-x-2 text-2xs" data-testid={`machine-load-agent-${agent.node_id}`}>
              <span className="min-w-0 break-words text-text-primary">
                {nodesById[agent.node_id]?.name ?? `Agent ${agent.node_id}`}
                {agent.inside_wsl_vm && (
                  <span
                    className="ml-1 rounded-sm bg-bg-card-hover px-1 text-text-secondary"
                    title="This agent runs inside the WSL virtual machine. Windows sees the VM as one process, so its work shows under WSL VM rather than here."
                  >
                    in WSL VM
                  </span>
                )}
              </span>
              <span className="text-text-secondary tabular-nums">
                {formatCores(agent.usage.cpu_cores.now)} · {formatBytes(agent.usage.memory_bytes.now)} · {agent.process_count} proc{agent.process_count === 1 ? '' : 's'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function SamplerNote({ load }: { load: MachineLoad }) {
  const { sampler } = load;
  return (
    <p className="text-2xs text-text-muted break-words" data-testid="machine-load-sampler">
      Sampled every {sampler.interval_secs.toFixed(0)} s while open, {sampler.idle_interval_secs.toFixed(0)} s otherwise
      ({sampler.sample_ms < 1 ? 'under 1' : sampler.sample_ms.toFixed(1)} ms each). Agents include their builds and dev servers.
    </p>
  );
}
