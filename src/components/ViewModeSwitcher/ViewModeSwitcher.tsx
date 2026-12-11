import { enterMeshGrid } from '../../lib/gridShortcuts';
import { enterMeshChat } from '../../lib/navigation';
import { useUIStore, type ViewMode } from '../../stores/uiStore';
import { PinIcon } from '../shared/PinIcon';

interface IconProps {
  className?: string;
}

function Svg({ className, children }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

/** Lucide `maximize-2` — Single. */
function SingleIcon({ className }: IconProps) {
  return (
    <Svg className={className}>
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" x2="14" y1="3" y2="10" />
      <line x1="3" x2="10" y1="21" y2="14" />
    </Svg>
  );
}

/** Lucide `columns` — Mesh Grid. */
function MeshGridIcon({ className }: IconProps) {
  return (
    <Svg className={className}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M12 3v18" />
    </Svg>
  );
}

function MeshChatIcon({ className }: IconProps) {
  return (
    <Svg className={className}>
      <path d="M20 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3z" />
      <path d="M8 8h8M8 12h6" />
    </Svg>
  );
}

function PinnedIcon({ className }: IconProps) {
  return <PinIcon className={className} strokeWidth={1.75} />;
}

function AllNodesIcon({ className }: IconProps) {
  return (
    <Svg className={className}>
      <rect width="7" height="9" x="3" y="3" rx="1" />
      <rect width="7" height="5" x="14" y="3" rx="1" />
      <rect width="7" height="9" x="14" y="12" rx="1" />
      <rect width="7" height="5" x="3" y="16" rx="1" />
    </Svg>
  );
}

export interface ViewModeSegment {
  mode: ViewMode;
  label: string;
  Icon: (props: IconProps) => React.JSX.Element;
}

export const VIEW_MODE_SEGMENTS: ViewModeSegment[] = [
  { mode: 'single', label: 'Single', Icon: SingleIcon },
  { mode: 'mesh', label: 'Mesh Grid', Icon: MeshGridIcon },
  { mode: 'chat', label: 'Mesh Chat', Icon: MeshChatIcon },
  { mode: 'pinned', label: 'Pinned', Icon: PinnedIcon },
  { mode: 'all', label: 'All Nodes', Icon: AllNodesIcon },
];

/** Select a View Mode the way a switcher segment does. Shared by the
  segments and the compact `ViewSelector` (#2421), so Mesh Grid's "ask for a
  Mesh" has one spelling. */
export function selectViewMode(mode: ViewMode): void {
  // #2071/#2076 — Mesh Grid picks no Mesh. The mode is set and the Mesh
  // comes from the sidebar alone; #2071 deleted the fallback chain
  // (the active node's mesh, else the first loaded) that showed the user
  // a scope they never chose. With no selection this segment ASKS: it
  // requests the title bar's Mesh picker, which lists every Mesh and
  // chooses nothing. The mode still flips first — the notice never
  // suppresses the path it describes, and the canvas keeps its honest
  // "no Mesh selected" state behind the panel.
  //
  // #2081 review — `enterMeshGrid` owns that rule now, so the Ctrl+Alt+G
  // cycle asks identically instead of this being a second spelling of it.
  if (mode === 'mesh') {
    enterMeshGrid();
    return;
  }
  if (mode === 'chat') {
    enterMeshChat();
    return;
  }
  useUIStore.getState().setViewMode(mode);
}

export function ViewModeSwitcher() {
  const viewMode = useUIStore(state => state.viewMode);

  return (
    <div role="group" aria-label="View mode" className="flex items-center gap-1">
      {VIEW_MODE_SEGMENTS.map(({ mode, label }) => {
        const active = viewMode === mode;
        return (
          <button
            key={mode}
            type="button"
            aria-pressed={active}
            aria-label={label}
            onClick={() => selectViewMode(mode)}
            className={`inline-flex min-h-[24px] items-center px-2 py-1.5 rounded-md text-meta font-sans font-medium whitespace-nowrap transition-colors ${
              active
                ? 'bg-bg-card text-accent-cyan'
                : 'text-text-secondary hover:text-text-primary hover:bg-bg-card'
            }`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
