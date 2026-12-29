import { Suspense, useCallback, useEffect, useRef } from 'react';
import { useUIStore } from '../../stores/uiStore';
import { useMeshStore } from '../../stores/meshStore';
import { getMeshColor } from '../../lib/meshColors';
import { enterMesh } from '../../lib/navigation';
import { useProbeContext } from '../../hooks/useProbeContext';
import {
  PROBE_TAB_DEFINITIONS,
  PROBE_TAB_ORDER,
  type ProbeContext,
  type ProbeTabDefinition,
  type ProbeTab,
} from '../../lib/probeContext';
import { useProbeResize, PROBE_PANEL_BOUNDS } from './useProbeResize';
import { useResizeWidth } from '../../hooks/useResizeWidth';
import { preferredDockWidth } from '../../lib/dockSizing';
import { ProbeToolRail } from './ProbeToolRail';
import { RelatedTools } from './RelatedTools';
import { probeGroupId } from '../../lib/probeGroups';
import { preloadWhenIdle } from '../../lib/preload';
import { EmptyState } from '../shared/Spinner';
import { Separator } from '../shared/Separator';
import {
  CompassIcon,
  SearchIcon,
  type ProbeIcon,
} from './probeIcons';

// The registry owns chunk loading and destination dispatch.
type ProbeTabDef = ProbeTabDefinition & { tab: ProbeTab; icon: ProbeIcon };

export const PROBE_TABS: readonly ProbeTabDef[] = PROBE_TAB_ORDER.map((tab) => ({
  tab,
  ...PROBE_TAB_DEFINITIONS[tab],
}));

/**
 * Issue #1568 — `Suspense` fallback shown while a lazy Probe tab chunk is
 * in flight. The body takes the full flex region (`flex-1`) so the
 * surrounding fade-in doesn't jump when the chunk lands, and the spinner
 * inherits the muted palette so it reads as "loading" rather than
 * "broken". Tests that open a tab can stub the fetch with a synchronous
 * `<EmptyState>` instead of waiting on the chunk.
 */
function ProbeTabLoadingShell() {
  return (
    <div className="flex-1 flex items-center justify-center text-text-muted">
      <div className="flex flex-col items-center gap-2">
        <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-text-muted border-t-transparent" />
        <span className="text-meta text-text-muted">Loading…</span>
      </div>
    </div>
  );
}

/**
 * Closed-render gatekeeper (PR #1489 review): subscribe to exactly one
 * boolean and return null when the inspector is hidden. All other
 * subscriptions, the resize hook, and the context resolver live in
 * `ProbePanelContent` below so a hidden panel does zero work.
 */
export function ProbePanel() {
  const probeOpen = useUIStore((s) => s.probeOpen);
  if (!probeOpen) return null;
  return <ProbePanelContent />;
}

/**
 * The full inspector body — only mounted while `probeOpen` is true.
 * Everything that fires every store update lives inside this component so
 * the closed-state `ProbePanel` render cost is one boolean comparison.
 */
function ProbePanelContent() {
  useEffect(() => preloadWhenIdle(Object.values(PROBE_TAB_DEFINITIONS).map(tab => tab.preload)), []);
  const probeTab = useUIStore((s) => s.probeTab);
  const toggleProbe = useUIStore((s) => s.toggleProbe);
  // Issue #724 — the panel is now horizontally resizable (default 360px,
  // clamped 240–720). The shared `useResizable` hook's valueRef pattern
  // (issue #301) prevents the second-drag stale-closure jump; the wrapper
  // hook adds localStorage persistence so the chosen width survives a
  // relaunch. The handle lives on a `relative` outer wrapper (not inside
  // the overflow-hidden section) so the `-left-1` extension actually
  // reaches the gap with the center workspace instead of being clipped.
  const panelRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, measurePanel] = useResizeWidth<HTMLDivElement>();
  const setPanelRef = useCallback((element: HTMLDivElement | null) => {
    panelRef.current = element;
    measurePanel(element);
  }, [measurePanel]);
  const resolveWidth = useCallback((next: number) => preferredDockWidth(panelRef.current, next), []);
  const { width: bodyWidth, isResizing, handleMouseDown, setWidth: setBodyWidth } = useProbeResize(undefined, resolveWidth);
  const renderedWidth = measuredWidth > 0 ? measuredWidth : bodyWidth;
  // Scope comes from the shared resolver so Host probes never inherit a Mesh name.
  const context = useProbeContext();
  const mesh = useMeshStore(state => context.lens === 'host' || context.activeMeshId === null
    ? null : state.meshesById.get(context.activeMeshId) ?? null);
  const meshColor = mesh ? getMeshColor(mesh.id, mesh.color) : null;

  // Issue #1375 — the inspector is fully on-demand: closed means GONE. There
  // is no rail or always-visible button to reopen it; the palette, the
  // title-bar Usage action, and contextual entries own reopening.
  const activeDef = PROBE_TABS.find((t) => t.tab === probeTab) ?? PROBE_TABS[0];

  const closeButton = (
      <button
        type="button"
        onClick={toggleProbe}
        className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-text-muted hover:text-text-primary hover:bg-bg-card transition-colors"
        title="Close panel"
        aria-label="Close panel"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect width="18" height="18" x="3" y="3" rx="2" />
          <path d="M15 3v18" />
          <path d="m8 9 3 3-3 3" />
        </svg>
      </button>
  );

  return (
    // Outer wrapper is `relative` but does NOT carry `overflow-hidden` —
    // the handle's `-left-1` extension must reach into the gap with the
    // center workspace to deliver the documented 10px hit zone. The
    // inner section owns the overflow-hidden + the border so the dock's
    // scroll content doesn't escape. (Same outer/inner split as the
    // sidebar's resize handle.) The slide-in animation plays once per
    // open; since the whole inspector unmounts on close, nothing else
    // lingers in the layout.
    <div
      ref={setPanelRef}
      data-workspace-dock
      className="relative h-full min-w-[240px] shrink animate-slide-in-right"
      style={{ width: bodyWidth }}
    >
      {/* Resize handle — issue #724. Sits on the LEFT edge of the body
          (which is the inner edge of a right-side inspector) and is
          keyboard-accessible via the WAI-ARIA APG separator pattern (Arrow
          keys step, Shift = 4× step, PageUp/Down = 10× step, Home/End jump
          to min/max). The 10px hit zone (`w-2.5`) extends 4px into the
          gap with the center workspace via `-left-1`; the 2px visible
          line (`after:w-0.5`) is centred at the panel's actual border
          so the affordance reads as part of the dock.

          Issue #2424 moved that pattern into the shared `Separator`
          primitive, so the sidebar and the grid splitters announce
          themselves the same way. The panel is the pane AFTER its
          handle (the handle is on the panel's left edge), so the
          primitive is in `reverse` mode: ArrowLeft grows the panel —
          the same direction as dragging the handle left. The value is
          the RENDERED width (measured), so the announced number is the
          width on screen rather than the requested one. */}
      <Separator
        label="Resize probe panel"
        orientation="vertical"
        reverse
        value={renderedWidth}
        min={PROBE_PANEL_BOUNDS.MIN_WIDTH}
        max={PROBE_PANEL_BOUNDS.MAX_WIDTH}
        onResize={setBodyWidth}
        // Read the width off the DOM at keydown time: the panel's width
        // is a measurement, and a resize observer reports it a frame
        // later than the next keydown can arrive — without this a held
        // arrow key would repeat a step instead of taking the next one.
        getValue={() => panelRef.current?.getBoundingClientRect().width || bodyWidth}
        onMouseDown={event => handleMouseDown(event, panelRef.current?.getBoundingClientRect().width || bodyWidth)}
        className={`absolute top-0 -left-1 w-[10px] h-full cursor-col-resize z-10 after:absolute after:inset-y-0 after:left-1 after:w-0.5 after:transition-colors ${
          isResizing ? 'after:bg-accent-cyan/60' : 'after:bg-transparent hover:after:bg-accent-cyan/40'
        }`}
      />

      <section
        role="region"
        aria-label="Probe panel"
        className="relative flex flex-col h-full w-full overflow-hidden border-l border-border-subtle"
      >
        <ProbeToolRail trailing={closeButton} />

        <div
          data-testid="probe-context-header"
          className="flex min-w-0 min-h-[36px] flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-border-subtle px-3 py-1.5"
          style={meshColor ? { backgroundColor: `${meshColor.hex}14` } : undefined}
        >
          <h2
            data-testid="probe-context-title"
            className="shrink-0 text-label font-semibold text-text-primary"
          >
            {activeDef.label}
          </h2>
          <ProbeScopeLabel context={context} meshHex={meshColor?.hex ?? null} />
        </div>

        {/* Body — the inner wrapper is keyed by destination so switching
            destinations remounts the content and replays the fade-in once
            per destination. The wrapper preserves the h-full/flex chain the
            destination roots rely on for their internal `flex-1 overflow`
            regions. Issue #1568 — every tab is now a `React.lazy` chunk,
            so we wrap the keyed body in `<Suspense>` to host the brief
            loading state the chunk fetch produces on first open. The
            tabpanel wiring points at the tool rail's tabs (ADR-0032). */}
        <RelatedTools />
        <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
          <div
            key={probeTab}
            role="tabpanel"
            id="probe-tab-panel"
            aria-labelledby={`probe-rail-tab-${probeGroupId(probeTab)}`}
            className="animate-fade-in h-full min-h-0 min-w-0 flex flex-col"
          >
            <Suspense fallback={<ProbeTabLoadingShell />}>
              <ProbeTabBody tab={probeTab} />
            </Suspense>
          </div>
        </div>
      </section>
    </div>
  );
}

function ProbeScopeLabel({ context, meshHex }: { context: ProbeContext; meshHex: string | null }) {
  const { lens, subject, subjectLabel, detailLabel } = context;
  const kind = lens === 'mesh' ? 'Mesh' : 'Agent';
  return (
    <div data-testid="probe-context-subject" className="flex min-w-0 items-center gap-1.5">
      {meshHex && <span data-testid="probe-context-mesh-color" aria-hidden="true"
        className="w-[3px] self-stretch shrink-0 rounded-full" style={{ backgroundColor: meshHex }} />}
      <p className="min-w-0 break-words text-meta">
        <span data-testid="probe-context-subject-name" className="font-medium text-text-primary">
          {lens === 'host' ? 'Host-wide'
            : subject.name ? <><span className="sr-only">{kind}: </span>{subject.name}</>
              : subject.id === null ? `No ${kind} selected` : subjectLabel}
        </span>
        {detailLabel && (
          <span data-testid="probe-context-subject-detail" className="text-text-secondary">
            {' · '}{detailLabel}
          </span>
        )}
      </p>
    </div>
  );
}

/** Resolve the adapter after applying the shared context guard. */
function ProbeTabBody({ tab }: { tab: ProbeTab }) {
  const context = useProbeContext();
  const definition: ProbeTabDefinition = PROBE_TAB_DEFINITIONS[tab];
  const { Component } = definition;
  if (!context.hasRequiredContext && !definition.allowsMissingContext) return <ProbeContextEmptyState context={context} tab={tab} />;
  return <Component />;
}

function ProbeContextEmptyState({ context, tab }: { context: ProbeContext; tab: ProbeTab }) {
  const meshes = useMeshStore(state => state.meshes);
  // Issue #2073 — losing the subject through ordinary selection loss lands
  // here with the destination's recovery instruction. There is no pin to
  // unpin: the destination simply has no subject yet.
  if (context.lens === 'agent') {
    return (
      <EmptyState
        icon={<SearchIcon className="w-5 h-5" />}
        label="No active agent node"
        hint={tab === 'runRecord'
          ? 'Agent lens: focus an agent terminal to see what it did during its run.'
          : 'Agent lens: focus an agent terminal to review the changes it has made.'}
        fill
        testId="probe-context-empty"
      />
    );
  }

  return <div className="flex h-full min-w-0 flex-col items-center justify-center px-3">
    <EmptyState
      icon={<CompassIcon className="w-5 h-5" />}
      label="No project selected"
      hint={meshes.length > 0
        ? 'Mesh lens: choose a Mesh below, or focus an agent node, to inspect its files, changes, and settings here.'
        : 'Mesh lens: add a Mesh in the sidebar to inspect its files, changes, and settings here.'}
      testId="probe-context-empty"
    />
    {context.lens === 'mesh' && meshes.length > 0 && <ul aria-label="Inspect Mesh"
      className="mt-1 flex max-h-[40%] w-full min-w-0 max-w-[240px] flex-col gap-1 overflow-y-auto">
      {meshes.map(mesh => <li key={mesh.id} className="min-w-0">
        <button type="button" onClick={() => enterMesh(mesh.id)} title={`Inspect ${mesh.name}`}
          className="flex min-h-[28px] w-full min-w-0 items-center gap-2 rounded-md border border-border-default bg-bg-card px-2 text-left text-label text-text-primary transition-colors hover:border-border-strong hover:bg-bg-card-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-cyan">
          <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: getMeshColor(mesh.id, mesh.color).hex }} />
          <span className="min-w-0 truncate">{mesh.name}</span>
        </button>
      </li>)}
    </ul>}
  </div>;
}
