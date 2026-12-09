import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MESHES,
  NODES,
  VIEW_MODE_LABELS,
  meshById,
  nodeById,
  positionBaseLabel,
  useNavigationHistory,
  type NavigationController,
  type NavigationLocation,
  type PrototypePosition,
  type PrototypeViewMode,
} from './prototypeModel';
import {
  CommandSearch,
  HistoryButtons,
  HistoryStatePanel,
  MockProbe,
  MockSidebar,
  MockWorkspace,
  ModeStrip,
  PrototypeTopBar,
  UtilityCluster,
  Wordmark,
  type PrototypeActions,
} from './mockShell';
import { PrototypeSwitcher, type NavigationVariantDescriptor } from './PrototypeSwitcher';

const VARIANTS: NavigationVariantDescriptor[] = [
  {
    key: 'browser',
    name: 'Browser chrome',
    summary: 'Global linear back/forward in the title bar; every scope, canvas and Probe move is one entry.',
  },
  {
    key: 'contextual',
    name: 'Contextual return',
    summary: 'No permanent browser chrome; a destination-named return pill appears inside the canvas only when useful.',
  },
  {
    key: 'breadcrumb',
    name: 'Breadcrumb wayfinder',
    summary: 'Back/forward is attached to a persistent Mesh / view / node path with a recent-position dropdown.',
  },
  {
    key: 'rail',
    name: 'Workspace rail',
    summary: 'Primary surfaces become a left workspace rail; back jumps between workspace modes rather than every adjustment.',
  },
  {
    key: 'timeline',
    name: 'Visible timeline',
    summary: 'Recent positions stay visible as a horizontal timeline; back/forward is one step along that timeline.',
  },
];

interface VariantProps {
  nav: NavigationController;
  actions: PrototypeActions;
}

function PrototypeBadge() {
  return <span className="rounded-md border border-accent-violet/40 bg-accent-violet/10 px-2 py-1 text-micro font-semibold uppercase tracking-wide text-accent-violet-strong">Prototype</span>;
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="flex h-screen w-screen flex-col overflow-hidden bg-bg-base text-text-primary">{children}</div>;
}

function BrowserVariant({ nav, actions }: VariantProps) {
  return (
    <>
      <PrototypeTopBar
        left={<><Wordmark /><HistoryButtons nav={nav} /><ModeStrip current={nav.current} actions={actions} compact /></>}
        center={<CommandSearch />}
        right={<><PrototypeBadge /><UtilityCluster /></>}
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <MockSidebar current={nav.current} actions={actions} />
        <MockWorkspace current={nav.current} actions={actions} />
        <MockProbe current={nav.current} actions={actions} />
      </div>
    </>
  );
}

function ContextualVariant({ nav, actions }: VariantProps) {
  const previous = nav.canBack ? nav.entries[nav.index - 1] : null;
  const next = nav.canForward ? nav.entries[nav.index + 1] : null;
  const overlay = (
    <div className="pointer-events-none absolute left-4 top-3 z-20 flex max-w-[calc(100%-32px)] items-center gap-2">
      {previous && (
        <button
          type="button"
          onClick={nav.back}
          className="pointer-events-auto flex min-h-[32px] max-w-full items-center gap-2 rounded-full border border-border-strong bg-bg-overlay/95 px-3 py-1.5 text-meta text-text-primary shadow-xl hover:border-accent-cyan/60"
        >
          <span aria-hidden>←</span>
          <span className="truncate">Back to {positionBaseLabel(previous)}</span>
          <kbd className="rounded-md border border-border-default bg-bg-card px-1 font-mono text-micro text-text-muted">Alt ←</kbd>
        </button>
      )}
      {next && (
        <button
          type="button"
          aria-label={`Forward to ${positionBaseLabel(next)}`}
          title={`Forward to ${positionBaseLabel(next)}`}
          onClick={nav.forward}
          className="pointer-events-auto inline-flex h-8 min-w-[32px] items-center justify-center rounded-full border border-border-strong bg-bg-overlay/95 text-meta text-text-secondary shadow-xl hover:border-accent-cyan/60 hover:text-text-primary"
        >→</button>
      )}
    </div>
  );
  return (
    <>
      <PrototypeTopBar
        left={<><Wordmark /><ModeStrip current={nav.current} actions={actions} /></>}
        center={<CommandSearch />}
        right={<><PrototypeBadge /><UtilityCluster /></>}
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <MockSidebar current={nav.current} actions={actions} />
        <MockWorkspace current={nav.current} actions={actions} overlay={overlay} />
        <MockProbe current={nav.current} actions={actions} />
      </div>
    </>
  );
}

function crumbsFor(position: PrototypePosition): string[] {
  const mesh = meshById(position.meshId);
  const node = nodeById(position.nodeId);
  if (position.viewMode === 'single') {
    return [mesh?.name ?? 'All meshes', 'Single', node?.name ?? 'No agent node'];
  }
  if (position.viewMode === 'chat') return [mesh?.name ?? 'No mesh', 'Mesh Chat'];
  if (position.viewMode === 'mesh') return [mesh?.name ?? 'No mesh', 'Mesh Grid'];
  if (position.viewMode === 'pinned') return ['All meshes', 'Pinned'];
  return ['All meshes', 'All Nodes'];
}

function BreadcrumbBar({ nav, actions }: VariantProps) {
  const crumbs = crumbsFor(nav.current);
  const mesh = meshById(nav.current.meshId);
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border-subtle bg-bg-surface px-3">
      <HistoryButtons nav={nav} compact />
      <nav aria-label="Current location" className="flex min-w-0 flex-1 items-center gap-1 text-meta">
        {crumbs.map((crumb, index) => {
          const leaf = index === crumbs.length - 1;
          const meshCrumb = index === 0 && mesh !== undefined && ['mesh', 'chat', 'single'].includes(nav.current.viewMode);
          return (
            <span key={`${crumb}-${index}`} className="flex min-w-0 items-center gap-1">
              {index > 0 && <span className="text-text-muted">/</span>}
              {leaf ? (
                <span className="truncate font-medium text-text-primary">{crumb}</span>
              ) : meshCrumb ? (
                <button type="button" onClick={() => actions.openMesh(mesh.id)} className="truncate rounded-md px-1 py-0.5 text-text-secondary hover:bg-bg-card hover:text-text-primary">{crumb}</button>
              ) : (
                <span className="truncate text-text-secondary">{crumb}</span>
              )}
            </span>
          );
        })}
      </nav>
      <details className="relative">
        <summary className="flex min-h-[24px] cursor-pointer list-none items-center rounded-md border border-border-default px-2 py-0.5 text-micro text-text-secondary hover:bg-bg-card hover:text-text-primary">Recent ▾</summary>
        <div className="absolute right-0 top-full z-30 mt-1 w-[320px] rounded-lg border border-border-default bg-bg-overlay p-1 shadow-xl">
          {[...nav.entries].reverse().map((entry, reverseIndex) => {
            const index = nav.entries.length - 1 - reverseIndex;
            return (
              <button key={`${index}-${entry.reason}`} type="button" onClick={() => nav.jumpTo(index)} className={`block w-full rounded-md px-2 py-1.5 text-left text-micro ${index === nav.index ? 'bg-bg-selection text-text-primary' : 'text-text-secondary hover:bg-bg-card hover:text-text-primary'}`}>
                <span className="block truncate">{positionBaseLabel(entry)}</span>
                <span className="block truncate text-micro text-text-muted">{entry.reason}</span>
              </button>
            );
          })}
        </div>
      </details>
    </div>
  );
}

function BreadcrumbVariant({ nav, actions }: VariantProps) {
  return (
    <>
      <PrototypeTopBar
        left={<><Wordmark /><ModeStrip current={nav.current} actions={actions} compact /></>}
        center={<CommandSearch />}
        right={<><PrototypeBadge /><UtilityCluster /></>}
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <MockSidebar current={nav.current} actions={actions} />
        <MockWorkspace current={nav.current} actions={actions} header={<BreadcrumbBar nav={nav} actions={actions} />} />
        <MockProbe current={nav.current} actions={actions} />
      </div>
    </>
  );
}

function nearestWorkspaceIndex(nav: NavigationController, delta: -1 | 1): number | null {
  const currentMode = nav.current.viewMode;
  let boundary: number | null = null;
  for (let index = nav.index + delta; index >= 0 && index < nav.entries.length; index += delta) {
    if (nav.entries[index].viewMode !== currentMode) {
      boundary = index;
      break;
    }
  }
  if (boundary === null || delta === -1) return boundary;

  const targetMode = nav.entries[boundary].viewMode;
  let latestInTargetWorkspace = boundary;
  for (let index = boundary + 1; index < nav.entries.length && nav.entries[index].viewMode === targetMode; index += 1) {
    latestInTargetWorkspace = index;
  }
  return latestInTargetWorkspace;
}

function WorkspaceRail({ nav, onSelectWorkspace, onBack, onForward, backIndex, forwardIndex }: {
  nav: NavigationController;
  onSelectWorkspace: (mode: PrototypeViewMode) => void;
  onBack: () => void;
  onForward: () => void;
  backIndex: number | null;
  forwardIndex: number | null;
}) {
  const modes: Array<{ mode: PrototypeViewMode; short: string; hint: string }> = [
    { mode: 'chat', short: 'Chat', hint: 'Mesh conversation' },
    { mode: 'mesh', short: 'Grid', hint: 'Mesh grid' },
    { mode: 'single', short: 'Solo', hint: 'Single node' },
    { mode: 'pinned', short: 'Pin', hint: 'Pinned nodes' },
    { mode: 'all', short: 'All', hint: 'All nodes' },
  ];
  return (
    <aside className="flex w-[76px] shrink-0 flex-col border-r border-border-subtle bg-bg-surface" aria-label="Workspace rail">
      <div className="grid grid-cols-2 gap-1 border-b border-border-subtle p-2">
        <button
          type="button"
          disabled={backIndex === null}
          onClick={onBack}
          aria-label={backIndex === null ? 'No previous workspace' : `Back to ${positionBaseLabel(nav.entries[backIndex])}`}
          title={backIndex === null ? 'No previous workspace' : `Back to ${positionBaseLabel(nav.entries[backIndex])}`}
          className="inline-flex h-7 items-center justify-center rounded-md border border-border-default text-meta text-text-secondary hover:border-accent-cyan/50 hover:text-text-primary disabled:opacity-35"
        >←</button>
        <button
          type="button"
          disabled={forwardIndex === null}
          onClick={onForward}
          aria-label={forwardIndex === null ? 'No forward workspace' : `Forward to ${positionBaseLabel(nav.entries[forwardIndex])}`}
          title={forwardIndex === null ? 'No forward workspace' : `Forward to ${positionBaseLabel(nav.entries[forwardIndex])}`}
          className="inline-flex h-7 items-center justify-center rounded-md border border-border-default text-meta text-text-secondary hover:border-accent-cyan/50 hover:text-text-primary disabled:opacity-35"
        >→</button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
        {modes.map(item => {
          const active = nav.current.viewMode === item.mode;
          return (
            <button
              key={item.mode}
              type="button"
              aria-pressed={active}
              title={item.hint}
              onClick={() => onSelectWorkspace(item.mode)}
              className={`flex min-h-[44px] flex-col items-center justify-center rounded-lg border px-1 text-micro font-medium ${active ? 'border-accent-cyan/50 bg-accent-cyan/10 text-accent-cyan' : 'border-transparent text-text-secondary hover:bg-bg-card hover:text-text-primary'}`}
            >
              <span>{item.short}</span>
            </button>
          );
        })}
      </div>
      <div className="border-t border-border-subtle p-2 text-center text-micro leading-4 text-text-muted">mode memory</div>
    </aside>
  );
}

function RailVariant({ nav, actions, onBack, onForward }: VariantProps & { onBack: () => void; onForward: () => void }) {
  const memory = useRef<Partial<Record<PrototypeViewMode, NavigationLocation>>>({});
  const { viewMode, meshId, nodeId, probeTab } = nav.current;
  useEffect(() => {
    memory.current[viewMode] = { viewMode, meshId, nodeId, probeTab };
  }, [viewMode, meshId, nodeId, probeTab]);

  const backIndex = nearestWorkspaceIndex(nav, -1);
  const forwardIndex = nearestWorkspaceIndex(nav, 1);
  const selectWorkspace = (mode: PrototypeViewMode) => {
    const remembered = memory.current[mode];
    if (remembered) {
      nav.navigate(remembered, `Returned to ${VIEW_MODE_LABELS[mode]} with its remembered subject`);
    } else {
      actions.selectMode(mode);
    }
  };
  return (
    <>
      <PrototypeTopBar
        left={<><Wordmark /><span className="hidden text-micro text-text-secondary min-[1100px]:block">Workspaces remember their subject; arrows jump between modes.</span></>}
        center={<CommandSearch />}
        right={<><PrototypeBadge /><UtilityCluster /></>}
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <WorkspaceRail
          nav={nav}
          onSelectWorkspace={selectWorkspace}
          onBack={onBack}
          onForward={onForward}
          backIndex={backIndex}
          forwardIndex={forwardIndex}
        />
        <MockSidebar current={nav.current} actions={actions} />
        <MockWorkspace current={nav.current} actions={actions} />
        <MockProbe current={nav.current} actions={actions} />
      </div>
    </>
  );
}

function TimelineStrip({ nav }: { nav: NavigationController }) {
  return (
    <div className="shrink-0 border-b border-border-subtle bg-bg-surface px-3 py-2" aria-label="Visible navigation timeline">
      <div className="mb-2 flex items-center justify-between text-micro">
        <strong className="font-semibold text-text-primary">Recent positions</strong>
        <span className="text-text-muted">{nav.index + 1} of {nav.entries.length}</span>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {nav.entries.map((entry, index) => {
          const current = index === nav.index;
          const future = index > nav.index;
          return (
            <button
              key={`${index}-${entry.reason}`}
              type="button"
              onClick={() => nav.jumpTo(index)}
              aria-current={current ? 'true' : undefined}
              className={`w-[188px] shrink-0 rounded-lg border p-2 text-left transition-colors ${current ? 'border-accent-cyan/60 bg-accent-cyan/10 text-text-primary' : future ? 'border-border-subtle bg-bg-card/50 text-text-muted hover:border-border-strong' : 'border-border-default bg-bg-card text-text-secondary hover:border-accent-cyan/35 hover:text-text-primary'}`}
            >
              <span className="mb-1 flex items-center justify-between gap-2 text-micro uppercase tracking-wide">
                <span className={current ? 'text-accent-cyan' : 'text-text-muted'}>{VIEW_MODE_LABELS[entry.viewMode]}</span>
                <span>{index + 1}</span>
              </span>
              <span className="block truncate text-micro font-medium">{positionBaseLabel(entry)}</span>
              <span className="mt-1 block truncate text-micro text-text-muted">{entry.reason}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function TimelineVariant({ nav, actions }: VariantProps) {
  return (
    <>
      <PrototypeTopBar
        left={<><Wordmark /><HistoryButtons nav={nav} compact /><ModeStrip current={nav.current} actions={actions} compact /></>}
        center={<CommandSearch />}
        right={<><PrototypeBadge /><UtilityCluster /></>}
      />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <MockSidebar current={nav.current} actions={actions} />
        <MockWorkspace current={nav.current} actions={actions} header={<TimelineStrip nav={nav} />} />
        <MockProbe current={nav.current} actions={actions} />
      </div>
    </>
  );
}

function readVariantKey(): string {
  const key = new URLSearchParams(window.location.search).get('variant') ?? 'browser';
  return VARIANTS.some(variant => variant.key === key) ? key : 'browser';
}

function editableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable="true"]');
}

export function NavigationPrototype() {
  const [variantKey, setVariantKey] = useState(readVariantKey);
  const nav = useNavigationHistory();
  const { back, forward } = nav;
  const goBack = useCallback(() => {
    if (variantKey === 'rail') {
      const target = nearestWorkspaceIndex(nav, -1);
      if (target !== null) nav.jumpTo(target);
      return;
    }
    back();
  }, [back, nav, variantKey]);
  const goForward = useCallback(() => {
    if (variantKey === 'rail') {
      const target = nearestWorkspaceIndex(nav, 1);
      if (target !== null) nav.jumpTo(target);
      return;
    }
    forward();
  }, [forward, nav, variantKey]);

  useEffect(() => {
    const onPop = () => setVariantKey(readVariantKey());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const selectVariant = useCallback((key: string) => {
    const params = new URLSearchParams(window.location.search);
    params.set('prototype', 'navigation');
    params.set('variant', key);
    window.history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`);
    setVariantKey(key);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (editableTarget(event.target)) return;
      event.preventDefault();
      if (event.key === 'ArrowLeft') goBack();
      else goForward();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goBack, goForward]);

  const openMesh = (meshId: number) => {
    const mesh = meshById(meshId);
    nav.navigate({
      meshId,
      nodeId: null,
      viewMode: nav.current.viewMode === 'chat' ? 'chat' : 'mesh',
    }, `Opened ${mesh?.name ?? 'mesh'}`);
  };

  const openChat = (meshId: number) => {
    const mesh = meshById(meshId);
    nav.navigate({ meshId, nodeId: null, viewMode: 'chat' }, `Opened Mesh Chat for ${mesh?.name ?? 'mesh'}`);
  };

  const openNode = (meshId: number, nodeId: number) => {
    const node = nodeById(nodeId);
    nav.navigate({ meshId, nodeId, viewMode: 'single' }, `Opened ${node?.name ?? 'agent node'}`);
  };

  const selectMode = (mode: PrototypeViewMode) => {
    const patch: Partial<NavigationLocation> = { viewMode: mode };
    if (mode === 'all' || mode === 'pinned') {
      patch.meshId = null;
      patch.nodeId = null;
    }
    if (mode === 'mesh' || mode === 'chat') {
      patch.meshId = nav.current.meshId ?? MESHES[0].id;
      patch.nodeId = null;
    }
    if (mode === 'single') {
      const node = nodeById(nav.current.nodeId)
        ?? NODES.find(candidate => candidate.meshId === nav.current.meshId)
        ?? NODES[0];
      patch.meshId = node.meshId;
      patch.nodeId = node.id;
    }
    nav.navigate(patch, `Switched to ${VIEW_MODE_LABELS[mode]}`);
  };

  const openProbeTab = (tab: PrototypePosition['probeTab']) => {
    nav.navigate({ probeTab: tab }, `Opened Probe · ${tab}`);
  };

  const actions: PrototypeActions = { openMesh, openChat, openNode, selectMode, openProbeTab };
  const activeVariant = VARIANTS.find(variant => variant.key === variantKey) ?? VARIANTS[0];

  return (
    <Shell>
      {variantKey === 'browser' && <BrowserVariant nav={nav} actions={actions} />}
      {variantKey === 'contextual' && <ContextualVariant nav={nav} actions={actions} />}
      {variantKey === 'breadcrumb' && <BreadcrumbVariant nav={nav} actions={actions} />}
      {variantKey === 'rail' && <RailVariant nav={nav} actions={actions} onBack={goBack} onForward={goForward} />}
      {variantKey === 'timeline' && <TimelineVariant nav={nav} actions={actions} />}
      <HistoryStatePanel nav={nav} variant={activeVariant} />
      <PrototypeSwitcher variants={VARIANTS} current={variantKey} onSelect={selectVariant} />
    </Shell>
  );
}
