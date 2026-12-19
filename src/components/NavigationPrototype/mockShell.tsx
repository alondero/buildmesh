import type { ReactNode } from 'react';
import {
  MESHES,
  NODES,
  PROBE_TAB_LABELS,
  PROTOTYPE_QUESTION,
  VIEW_MODE_LABELS,
  meshById,
  nodeById,
  nodesForMesh,
  nodesForPosition,
  positionBaseLabel,
  positionLabel,
  type NavigationController,
  type PrototypeNode,
  type PrototypePosition,
  type PrototypeProbeTab,
  type PrototypeViewMode,
} from './prototypeModel';
import type { NavigationVariantDescriptor } from './PrototypeSwitcher';

export interface PrototypeActions {
  openMesh: (meshId: number) => void;
  openChat: (meshId: number) => void;
  openNode: (meshId: number, nodeId: number) => void;
  selectMode: (mode: PrototypeViewMode) => void;
  openProbeTab: (tab: PrototypeProbeTab) => void;
}

export function Wordmark() {
  return (
    <div className="flex shrink-0 items-center gap-2 pr-1">
      <span className="grid h-5 w-5 place-items-center rounded-md bg-accent-cyan/15 text-micro font-bold text-accent-cyan">B</span>
      <span className="text-meta font-semibold text-text-primary">Buildmesh</span>
    </div>
  );
}

export function PrototypeTopBar({ left, center, right }: { left?: ReactNode; center?: ReactNode; right?: ReactNode }) {
  return (
    <header className="grid h-12 shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 border-b border-border-subtle bg-bg-surface px-3">
      <div className="flex min-w-0 items-center gap-2">{left}</div>
      <div className="flex min-w-0 justify-center">{center}</div>
      <div className="flex min-w-0 items-center justify-end gap-2">{right}</div>
    </header>
  );
}

export function CommandSearch() {
  return (
    <div className="flex h-8 w-[min(42vw,520px)] min-w-[220px] items-center gap-2 rounded-md border border-border-default bg-bg-base px-3 text-meta text-text-muted">
      <span aria-hidden>⌕</span>
      <span className="min-w-0 flex-1 truncate">Search or open…</span>
      <kbd className="rounded-md border border-border-default bg-bg-card px-1 py-0.5 font-mono text-micro">Ctrl K</kbd>
    </div>
  );
}

export function UtilityCluster() {
  return (
    <div className="flex items-center gap-1 text-micro text-text-secondary">
      <span className="rounded-md border border-border-default px-2 py-1">Usage</span>
      <span className="rounded-md border border-border-default px-2 py-1">Settings</span>
      <span className="ml-1 flex items-center gap-1 text-text-muted"><span className="h-3 w-5 border-b border-current" /><span className="h-3 w-3 border border-current" /><span className="text-base leading-none">×</span></span>
    </div>
  );
}

export function ModeStrip({ current, actions, compact = false }: {
  current: PrototypePosition;
  actions: PrototypeActions;
  compact?: boolean;
}) {
  const modes: PrototypeViewMode[] = ['single', 'mesh', 'chat', 'pinned', 'all'];
  return (
    <div role="group" aria-label="Prototype view mode" className="flex min-w-0 items-center gap-1">
      {modes.map(mode => {
        const active = current.viewMode === mode;
        return (
          <button
            key={mode}
            type="button"
            aria-pressed={active}
            onClick={() => actions.selectMode(mode)}
            className={`min-h-[24px] rounded-md px-2 py-1 text-micro font-medium whitespace-nowrap transition-colors ${active ? 'bg-bg-card text-accent-cyan' : 'text-text-secondary hover:bg-bg-card hover:text-text-primary'}`}
          >
            {compact ? VIEW_MODE_LABELS[mode].replace('Mesh ', '').replace(' Nodes', '') : VIEW_MODE_LABELS[mode]}
          </button>
        );
      })}
    </div>
  );
}

export function HistoryButtons({ nav, compact = false }: { nav: NavigationController; compact?: boolean }) {
  const previous = nav.canBack ? nav.entries[nav.index - 1] : null;
  const next = nav.canForward ? nav.entries[nav.index + 1] : null;
  const buttonClass = `inline-flex h-7 min-w-[28px] items-center justify-center rounded-md border text-meta transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${compact ? 'border-transparent' : 'border-border-default bg-bg-base'} text-text-secondary hover:border-accent-cyan/50 hover:text-text-primary`;
  return (
    <div className="flex shrink-0 items-center gap-1" aria-label="Navigation history">
      <button
        type="button"
        aria-label={previous ? `Back to ${positionBaseLabel(previous)}` : 'Back'}
        title={previous ? `Back to ${positionBaseLabel(previous)}` : 'No previous view'}
        disabled={!nav.canBack}
        onClick={nav.back}
        className={buttonClass}
      >←</button>
      <button
        type="button"
        aria-label={next ? `Forward to ${positionBaseLabel(next)}` : 'Forward'}
        title={next ? `Forward to ${positionBaseLabel(next)}` : 'No forward view'}
        disabled={!nav.canForward}
        onClick={nav.forward}
        className={buttonClass}
      >→</button>
    </div>
  );
}

function nodeStatusClass(node: PrototypeNode): string {
  if (node.status === 'awaiting') return 'bg-status-warning';
  if (node.status === 'running') return 'bg-accent-cyan';
  return 'bg-text-muted';
}

export function MockSidebar({ current, actions }: { current: PrototypePosition; actions: PrototypeActions }) {
  return (
    <aside className="flex w-[248px] shrink-0 flex-col border-r border-border-subtle bg-bg-surface" aria-label="Prototype meshes">
      <div className="flex h-10 items-center justify-between border-b border-border-subtle px-3">
        <span className="text-micro font-semibold uppercase tracking-wide text-text-muted">Meshes</span>
        <span className="rounded-md border border-border-default px-1.5 py-0.5 text-micro text-text-secondary">+</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {MESHES.map(mesh => {
          const nodes = nodesForMesh(mesh.id);
          const selected = current.meshId === mesh.id && current.viewMode !== 'all' && current.viewMode !== 'pinned';
          return (
            <div key={mesh.id} className="mb-2">
              <div className={`group flex min-h-9 items-center gap-1 rounded-lg border ${selected ? 'border-accent-cyan/35 bg-bg-highlight' : 'border-transparent hover:bg-bg-card'}`}>
                <span className="ml-1 h-6 w-1 rounded-full" style={{ backgroundColor: mesh.color }} aria-hidden />
                <button
                  type="button"
                  onClick={() => actions.openMesh(mesh.id)}
                  aria-current={selected && current.viewMode === 'mesh' ? 'true' : undefined}
                  className="min-w-0 flex-1 px-1 py-1.5 text-left"
                >
                  <span className="block truncate text-meta font-medium text-text-primary">{mesh.name}</span>
                  <span className="block truncate text-micro text-text-muted">{nodes.length} nodes · {mesh.path}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Open the Channel for ${mesh.name}`}
                  aria-pressed={selected && current.viewMode === 'chat'}
                  title={`Open the Channel for ${mesh.name}`}
                  onClick={() => actions.openChat(mesh.id)}
                  className={`mr-1 inline-flex h-6 min-w-[24px] items-center justify-center rounded-md text-micro ${selected && current.viewMode === 'chat' ? 'bg-accent-cyan/15 text-accent-cyan' : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'}`}
                >☰</button>
              </div>
              <div className="ml-5 mt-1 border-l border-border-subtle pl-2">
                {nodes.map(node => {
                  const activeNode = current.nodeId === node.id && current.viewMode === 'single';
                  return (
                    <button
                      key={node.id}
                      type="button"
                      onClick={() => actions.openNode(mesh.id, node.id)}
                      aria-current={activeNode ? 'true' : undefined}
                      className={`flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-meta ${activeNode ? 'bg-bg-selection text-text-primary' : 'text-text-secondary hover:bg-bg-card hover:text-text-primary'}`}
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${nodeStatusClass(node)}`} aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{node.name}</span>
                      {node.pinned && <span className="text-micro text-accent-cyan">pin</span>}
                    </button>
                  );
                })}
                {nodes.length === 0 && <div className="px-2 py-1 text-micro text-text-muted">No nodes</div>}
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}

function TerminalLines({ lines }: { lines: string[] }) {
  return (
    <div className="min-h-[96px] flex-1 rounded-b-lg bg-bg-base p-3 font-mono text-micro leading-5 text-text-secondary">
      {lines.map((line, index) => <div key={`${line}-${index}`} className="truncate">{line}</div>)}
      <div className="mt-1 text-accent-cyan">▋</div>
    </div>
  );
}

function NodeCard({ node, actions }: { node: PrototypeNode; actions: PrototypeActions }) {
  const mesh = meshById(node.meshId);
  return (
    <button
      type="button"
      onClick={() => actions.openNode(node.meshId, node.id)}
      className="flex h-[178px] min-w-[260px] flex-col overflow-hidden rounded-lg border border-border-default bg-bg-card text-left shadow-sm transition-colors hover:border-accent-cyan/45 hover:bg-bg-card-hover"
    >
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border-subtle px-3" style={{ backgroundColor: `${mesh?.color ?? '#00d4ff'}14` }}>
        <span className={`h-2 w-2 rounded-full ${nodeStatusClass(node)}`} aria-hidden />
        <span className="min-w-0 flex-1 truncate text-meta font-medium text-text-primary">{node.name}</span>
        <span className="text-micro text-text-muted">{mesh?.name}</span>
      </div>
      <TerminalLines lines={node.lines} />
    </button>
  );
}

function ChatContent({ current, actions }: { current: PrototypePosition; actions: PrototypeActions }) {
  const mesh = meshById(current.meshId);
  if (!mesh) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-meta text-text-secondary">Choose a mesh to open its conversation.</p>
        <button type="button" onClick={() => actions.openChat(1)} className="rounded-md border border-border-default px-3 py-1.5 text-meta text-text-primary hover:bg-bg-card-hover">Choose buildmesh</button>
      </div>
    );
  }
  const members = nodesForMesh(mesh.id);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border-subtle px-5 py-3">
        <div className="mx-auto flex max-w-4xl items-baseline gap-3">
          <h2 className="text-base font-semibold text-text-primary">{mesh.name}</h2>
          <span className="text-micro text-text-secondary">{members.length} nodes</span>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-4xl">
          <div className="my-3 flex items-center gap-3 text-micro text-text-muted"><hr className="flex-1 border-border-subtle" />Dec 2, 2026<hr className="flex-1 border-border-subtle" /></div>
          {members.slice(0, 2).map((node, index) => (
            <article key={node.id} className="flex gap-3 py-2">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-accent-cyan/10 text-micro font-semibold text-accent-cyan">{node.name.slice(0, 2).toUpperCase()}</span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <button type="button" onClick={() => actions.openNode(mesh.id, node.id)} className="text-meta font-semibold text-text-primary hover:text-accent-cyan">{node.name}</button>
                  <span className="text-micro text-text-muted">10:{index + 2}4</span>
                  <button type="button" className="text-micro text-text-secondary hover:text-accent-cyan">Reply</button>
                </div>
                <p className="whitespace-pre-wrap text-meta text-text-secondary">{index === 0 ? 'Parser patch is ready for review. I kept the existing tree-sitter entry point.' : 'Which parser should I use?\n- Existing parser\n- New parser'}</p>
              </div>
            </article>
          ))}
          <article className="flex gap-3 py-2">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-accent-violet/15 text-micro font-semibold text-accent-violet-strong">✦</span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2"><strong className="text-meta text-text-primary">Companion</strong><span className="text-micro text-text-muted">10:31</span></div>
              <p className="text-meta text-text-secondary">I can split the parser question off and ask the review node to compare both options.</p>
            </div>
          </article>
        </div>
      </div>
      <div className="shrink-0 px-5 pb-4">
        <div className="mx-auto max-w-4xl rounded-lg border border-border-default bg-bg-card">
          <div className="px-3 pt-3 text-meta text-text-muted">Message Companion, or type @ to tag a node…</div>
          <div className="flex items-center justify-between p-2 text-micro text-text-secondary">
            <span>To <span className="text-accent-violet-strong">✦ Companion</span></span>
            <span className="rounded-md bg-accent-cyan px-4 py-1 font-semibold text-on-accent-cyan">Send</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function GridContent({ current, actions }: { current: PrototypePosition; actions: PrototypeActions }) {
  const nodes = nodesForPosition(current);
  if ((current.viewMode === 'mesh' || current.viewMode === 'chat') && current.meshId === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-meta text-text-secondary">No mesh selected.</p>
        <button type="button" onClick={() => actions.openMesh(1)} className="rounded-md border border-border-default px-3 py-1.5 text-meta text-text-primary hover:bg-bg-card-hover">Choose buildmesh</button>
      </div>
    );
  }
  return (
    <div className="h-full overflow-y-auto p-4">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold text-text-primary">{positionBaseLabel(current)}</h2>
          <p className="text-micro text-text-secondary">{nodes.length} visible nodes · click a card to solo it</p>
        </div>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
        {nodes.map(node => <NodeCard key={node.id} node={node} actions={actions} />)}
      </div>
    </div>
  );
}

function SingleContent({ current, actions }: { current: PrototypePosition; actions: PrototypeActions }) {
  const node = nodeById(current.nodeId) ?? nodesForPosition({ ...current, viewMode: 'all' })[0];
  if (!node) return <GridContent current={{ ...current, viewMode: 'all' }} actions={actions} />;
  const mesh = meshById(node.meshId);
  return (
    <div className="flex h-full min-h-0 flex-col p-4">
      <div className="mb-3 flex items-center gap-3">
        <span className={`h-2.5 w-2.5 rounded-full ${nodeStatusClass(node)}`} aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold text-text-primary">{node.name}</h2>
          <p className="truncate text-micro text-text-secondary">{mesh?.name} · {node.branch}</p>
        </div>
        <button type="button" onClick={() => actions.openMesh(node.meshId)} className="rounded-md border border-border-default px-2 py-1 text-micro text-text-secondary hover:bg-bg-card-hover hover:text-text-primary">Show in grid</button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border-default bg-bg-card">
        <div className="flex h-9 shrink-0 items-center border-b border-border-subtle px-3 text-micro text-text-muted">Terminal · interactive output retained while navigation changes</div>
        <TerminalLines lines={[...node.lines, '', '$ _']} />
      </div>
    </div>
  );
}

export function MockWorkspace({ current, actions, header, overlay, bottom }: {
  current: PrototypePosition;
  actions: PrototypeActions;
  header?: ReactNode;
  overlay?: ReactNode;
  bottom?: ReactNode;
}) {
  return (
    <section className="relative flex min-w-[300px] flex-1 flex-col overflow-hidden bg-bg-base" aria-label="Prototype workspace">
      {header}
      <div className="min-h-0 flex-1 overflow-hidden">
        {current.viewMode === 'chat'
          ? <ChatContent current={current} actions={actions} />
          : current.viewMode === 'single'
            ? <SingleContent current={current} actions={actions} />
            : <GridContent current={current} actions={actions} />}
      </div>
      {overlay}
      {bottom}
    </section>
  );
}

const PROBE_TABS: PrototypeProbeTab[] = ['files', 'changes', 'circuits', 'usage'];

export function MockProbe({ current, actions }: { current: PrototypePosition; actions: PrototypeActions }) {
  const mesh = meshById(current.meshId);
  return (
    <aside className="flex w-[272px] shrink-0 flex-col border-l border-border-subtle bg-bg-surface" aria-label="Prototype probe panel">
      <div className="border-b border-border-subtle px-3 py-2">
        <h2 className="text-meta font-semibold text-text-primary">Probe</h2>
        <p className="truncate text-micro text-text-secondary">{mesh ? mesh.name : 'Host-wide'} · follows the current scope</p>
      </div>
      <div className="grid grid-cols-2 gap-1 border-b border-border-subtle p-2">
        {PROBE_TABS.map(tab => {
          const active = current.probeTab === tab;
          return (
            <button
              key={tab}
              type="button"
              aria-pressed={active}
              onClick={() => actions.openProbeTab(tab)}
              className={`min-h-[24px] rounded-md px-2 py-1 text-left text-micro ${active ? 'bg-bg-selection text-accent-cyan' : 'text-text-secondary hover:bg-bg-card hover:text-text-primary'}`}
            >{PROBE_TAB_LABELS[tab]}</button>
          );
        })}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3 text-meta text-text-secondary">
        {current.probeTab === 'files' && (
          <div className="space-y-2">
            <div className="rounded-md border border-border-default bg-bg-card p-2"><span className="text-accent-green">M</span> src/components/Mesh/MeshChat.tsx</div>
            <div className="rounded-md border border-border-default bg-bg-card p-2"><span className="text-accent-green">M</span> src/lib/navigation.ts</div>
            <div className="rounded-md border border-border-default bg-bg-card p-2"><span className="text-accent-amber">?</span> prototype notes.md</div>
          </div>
        )}
        {current.probeTab === 'changes' && <p>diff-panel-refactor has 6 files changed since its base. Open a file diff to compare it with HEAD.</p>}
        {current.probeTab === 'circuits' && <p>Review circuit is waiting on the parser decision. Two verification steps are green.</p>}
        {current.probeTab === 'usage' && <p>Claude 41% of the current window · Codex 12% · MiniMax idle.</p>}
      </div>
    </aside>
  );
}

export function HistoryStatePanel({ nav, variant }: { nav: NavigationController; variant: NavigationVariantDescriptor }) {
  return (
    <aside className="fixed bottom-4 left-4 z-40 w-[360px] max-w-[calc(100vw-32px)] rounded-lg border border-border-strong bg-bg-overlay/95 shadow-2xl" aria-label="Prototype navigation state">
      <div className="border-b border-border-subtle px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <strong className="text-micro font-semibold uppercase tracking-wide text-text-muted">Prototype state</strong>
          <button type="button" onClick={nav.reset} className="min-h-[24px] rounded-md px-2 text-micro text-text-secondary hover:bg-bg-card-hover hover:text-text-primary">Reset</button>
        </div>
        <p className="mt-1 text-micro text-text-secondary" title={PROTOTYPE_QUESTION}>{variant.name}: {variant.summary}</p>
        <p className="mt-1 truncate text-micro text-text-primary" title={positionLabel(nav.current)}>Now: {positionLabel(nav.current)}</p>
      </div>
      <ol className="max-h-36 overflow-y-auto p-2">
        {nav.entries.map((entry, index) => {
          const current = index === nav.index;
          const future = index > nav.index;
          return (
            <li key={`${index}-${entry.reason}`}>
              <button
                type="button"
                onClick={() => nav.jumpTo(index)}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-micro ${current ? 'bg-bg-selection text-text-primary' : future ? 'text-text-muted hover:bg-bg-card' : 'text-text-secondary hover:bg-bg-card hover:text-text-primary'}`}
              >
                <span className="w-5 shrink-0 font-mono text-micro">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate">{positionLabel(entry)}</span>
                {current && <span className="shrink-0 text-accent-cyan">current</span>}
              </button>
            </li>
          );
        })}
      </ol>
    </aside>
  );
}

export function countLabel(nodes: PrototypeNode[]): string {
  return `${nodes.length} ${nodes.length === 1 ? 'node' : 'nodes'}`;
}

export { NODES };
