import { Suspense, useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isMac } from '../../lib/platform';
import { useWindowControlOverlay } from '../../hooks/useWindowControlOverlay';
import { useWindowFocused } from '../../hooks/useWindowFocused';
import { ViewModeSwitcher } from '../ViewModeSwitcher/ViewModeSwitcher';
import { GridControls } from './GridControls';
import { HeaderPillButton } from './HeaderPillButton';
import { ScopeIndicator } from './ScopeIndicator';
import { Wordmark } from './Wordmark';
import { ZoomControl } from './ZoomControl';
import { NotificationButton } from './NotificationButton';
import { CompanionPill } from './CompanionPill';
import { TitleBarOverflow } from './TitleBarOverflow';
import { ViewSelector } from './ViewSelector';
import { MobileIcon, SettingsIcon } from './utilityIcons';
import {
  LABELLED_SWITCHER_MIN_WIDTH,
  UTILITIES_IN_BAR_MIN_WIDTH,
  tierWidthAtTextScale,
} from './titleBarTiers';
import { useMinWidth } from '../../hooks/useMinWidth';
import { useTextScale } from '../../hooks/useTextScale';
import { LazyAppSettingsModal, LazyRemoteAccessModal } from '../lazySurfaces';
import { useUIStore } from '../../stores/uiStore';
import { SHORTCUT_CATALOG, shortcutLabel } from '../../lib/shortcutCatalog';
import { InspectorIcon, UsageIcon } from '../Probe/probeIcons';

/**
 * Bespoke window chrome for the frameless window (`decorations: false`).
 * macOS draws traffic lights on the LEFT — we can't bind to Tauri's own
 * `titleBarStyle: Overlay`, which would need `decorations: true` (a single
 * cross-platform field) and still leave the bar's height to fight, so the
 * lights are drawn by us and their rest / hover / pressed / inactive states
 * are emulated from `NSWindow` (ADR-0036). Drag-region placement
 * (per-target, never on buttons or SVGs) is the load-bearing detail; see
 * the recipe in `docs/development/windows.md`.
 *
 * Issue #1375 moved navigation title-bar-first: a labelled "Search or
 * open…" command field opens the Universal Command Omnibar (the palette
 * is the primary way to reach destinations), centred in the bar as the
 * primary affordance. Usage — a high-frequency, host-global utility —
 * gets its own labelled action instead of living behind icon-only Probe
 * navigation, and sits in the right-hand utility cluster next to the
 * Settings and Remote Access pills. Usage/Settings/Remote Access are
 * entry points, not readouts — their state lives in the surface they open.
 *
 * The search control sits beside the scope selector and narrows its grid.
 * It is hidden while Single displays an agent.
 *
 * The Zoom pill (left of Usage) is the exception to "entry points, not
 * readouts": it discloses a popover with the terminal text-size slider and
 * a live px readout, both bound to the terminalConfig pub/sub the zoom
 * shortcuts already drive.
 *
 * Issue #2421 replaced the shared label ladder (every label dropping to a
 * glyph at one width) with width tiers that mount different controls — see
 * `titleBarTiers.ts` for the current thresholds. Narrow windows get one
 * labelled `ViewSelector` and fold the four utilities into More; search,
 * Notifications and More stay in the bar at every width.
 */

// `SHORTCUT_CATALOG` is a static module constant; resolving the
// `open-omnibar` row once at module scope avoids an O(n) array `.find()`
// on every render of `NavigationControls` (PR #1489 review #2B).
// The label is platform-aware via `shortcutLabel(entry, isMac)` and
// `isMac` is itself a module-load-time read of `navigator.platform`.
const OMNIBAR_CATALOG_ENTRY = SHORTCUT_CATALOG.find((entry) => entry.action === 'open-omnibar');
const SEARCH_SHORTCUT_LABEL = OMNIBAR_CATALOG_ENTRY ? shortcutLabel(OMNIBAR_CATALOG_ENTRY) : '';

const appWindow = getCurrentWindow();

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
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

/** Lucide `search`. */
function SearchIcon({ className }: IconProps) {
  return (
    <Svg className={className}>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </Svg>
  );
}

/** Issue #1375 — the centred command field. The labelled "Search or open…"
    field is the global entry point to the command palette (views, commands,
    nodes, issues, pull requests); the header's `1fr auto 1fr` grid centres
    it on the viewport. It opens a surface rather than displaying data
    inline. The kbd hint is read from the shortcut catalog (see
    docs/development/windows.md for the keyboard-shortcut rule) so it can never
    drift from the cheatsheet row. */
function NavigationControls() {
  // The read below drives the field's visible aria state — `aria-expanded`
  // mirrors the omnibar's mounted state so assistive tech reads the same
  // closed→open transition a sighted user gets. Selecting the primitive
  // directly keeps the subscription cheap so unrelated store ticks
  // (terminal output, agent node updates) don't re-render this header.
  const omnibarOpen = useUIStore((s) => s.omnibarOpen);
  // The command field yields to the side clusters at compact widths.
  return (
    <div className="flex min-w-0 items-center justify-center px-2">
      <CompanionPill />
      <button
        type="button"
        onClick={() => useUIStore.getState().openOmnibar('files')}
        data-testid="titlebar-command-search"
        aria-label="Search or open"
        aria-haspopup="dialog"
        aria-expanded={omnibarOpen}
        title="Search or open… (command palette)"
        // 260px, growing toward the 640px wide-screen target only out of
        // width the side tracks do not need: in the centred grid each side
        // track gets half of what this field leaves, so the track is
        // `(viewport - 16 - field) / 2`. The 1820px reservation pins that
        // track at 902px (`2 * 902 + 16`) across the band where the field
        // grows. 902px is the left cluster's natural width on the WINDOWS
        // chrome at 100% text; on macOS the cluster is 64px wider (its
        // traffic lights live in the left cluster) and the capped track
        // squeezes 68px out of it — 40px of scope label and 28px of grid
        // search — rather than letting the cluster run under the field
        // (#2421, re-derived for #2683's grid search). max-w-full lets the
        // grid search and the native caption controls claim their required
        // space first.
        className="@container flex h-10 w-[clamp(20rem,calc(100vw_-_1820px),640px)] min-w-0 max-w-full items-center gap-2 rounded-md border border-border-default bg-bg-base px-3 text-meta text-text-muted transition-colors hover:border-accent-cyan/50 hover:text-text-primary"
      >
        <SearchIcon className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">Search or open…</span>
        {/* `SEARCH_SHORTCUT_LABEL` is resolved once at module scope. The
            conditional still keeps an empty <kbd> chip from appearing if
            the catalog row were ever renamed. The chip is the FIRST thing
            to disappear when narrowing, at the labelled-switcher tier
            (1700px, #2081 review — measured clean in both header grids).
            Its own `max-[1699px]` class hides it below 1699px (Tailwind's
            max-[N] is exclusive), and it also yields when the field is narrow;
            user-facing affordances outlast the decorative keyboard hint.
            The class string MUST stay a literal so Tailwind v4's
            source scanner picks it up — a template literal would defeat
            JIT detection and the rule would never compile. #2421: the
            field is also a size container. The label, icon and chip need
            about 208px of content width (icon 16 + gap 8 + label 85 + gap 8
            + chip 91), so the chip yields below 216px of content width. The
            earlier 240px threshold compared against the field's OUTER width
            rather than its content width, so it hid the chip while the field
            still had room for it (#2421 review). */}
        {SEARCH_SHORTCUT_LABEL !== '' && (
          <kbd className="shrink-0 rounded-md border border-border-default bg-bg-card px-1.5 py-0.5 font-mono text-meta text-text-muted max-[1699px]:hidden @max-[216px]:hidden">
            {SEARCH_SHORTCUT_LABEL}
          </kbd>
        )}
      </button>
    </div>
  );
}

/** Usage — a high-frequency, host-global utility, so it keeps its own
    labelled action rather than living behind icon-only Probe navigation.
    The `title` flips to match the active state — "close" when Usage is
    already in the inspector, "open" otherwise. The visible label stays
    "Usage" so the surface name doesn't change mid-flight. */
function UsageButton() {
  const probeOpen = useUIStore((s) => s.probeOpen);
  const probeTab = useUIStore((s) => s.probeTab);
  const usageActive = probeOpen && probeTab === 'usage';
  return (
    <HeaderPillButton
      testId="titlebar-usage"
      ariaLabel="Open Usage"
      ariaExpanded={usageActive}
      onClick={() => useUIStore.getState().openProbeTab('usage')}
      title={usageActive
        ? 'Usage surface is open — click the inspector close (X) to dismiss'
        : 'Open Usage (provider meters and limits)'}
      label="Usage"
      active={usageActive}
      icon={<UsageIcon className="h-4 w-4 shrink-0" />}
    />
  );
}

function InspectorButton() {
  const probeOpen = useUIStore((s) => s.probeOpen);
  return (
    <HeaderPillButton
      testId="titlebar-inspector"
      ariaLabel={probeOpen ? 'Close inspector' : 'Open inspector'}
      ariaExpanded={probeOpen}
      onClick={() => useUIStore.getState().toggleProbe()}
      title={probeOpen ? 'Close inspector' : 'Open inspector'}
      label="Inspect"
      active={probeOpen}
      icon={<InspectorIcon className="h-4 w-4 shrink-0" />}
    />
  );
}

/** The four Windows caption glyphs, taken from Microsoft's codicon set — the
    exact outlines VS Code draws for its window controls (`chrome-minimize` /
    `chrome-maximize` / `chrome-restore` / `chrome-close`), which are in turn
    the Segoe Fluent Icons caption shapes the shell itself uses (E921-E923,
    E8BB). These replace stroked 18px figures: heavy stroke geometry is most of
    why hand-drawn caption buttons read as "not quite Windows", and these are
    the shapes the user sees in every other title bar on the machine. */
const CAPTION_GLYPH = {
  minimize: 'M3 7.5C3 7.22386 3.22386 7 3.5 7H12.5C12.7761 7 13 7.22386 13 7.5C13 7.77614 12.7761 8 12.5 8H3.5C3.22386 8 3 7.77614 3 7.5Z',
  maximize: 'M2 4.5C2 3.11929 3.11929 2 4.5 2H11.5C12.8807 2 14 3.11929 14 4.5V11.5C14 12.8807 12.8807 14 11.5 14H4.5C3.11929 14 2 12.8807 2 11.5V4.5ZM4.5 3C3.67157 3 3 3.67157 3 4.5V11.5C3 12.3284 3.67157 13 4.5 13H11.5C12.3284 13 13 12.3284 13 11.5V4.5C13 3.67157 12.3284 3 11.5 3H4.5Z',
  restore: 'M5.08496 4C5.29088 3.4174 5.8465 3 6.49961 3H9.99961C11.6565 3 12.9996 4.34315 12.9996 6V9.5C12.9996 10.1531 12.5822 10.7087 11.9996 10.9146V6C11.9996 4.89543 11.1042 4 9.99961 4H5.08496ZM4.5 5H9.5C10.3284 5 11 5.67157 11 6.5V11.5C11 12.3284 10.3284 13 9.5 13H4.5C3.67157 13 3 12.3284 3 11.5V6.5C3 5.67157 3.67157 5 4.5 5ZM4.5 6C4.22386 6 4 6.22386 4 6.5V11.5C4 11.7761 4.22386 12 4.5 12H9.5C9.77614 12 10 11.7761 10 11.5V6.5C10 6.22386 9.77614 6 9.5 6H4.5Z',
  close: 'M2.58859 2.71569L2.64645 2.64645C2.82001 2.47288 3.08944 2.4536 3.28431 2.58859L3.35355 2.64645L8 7.293L12.6464 2.64645C12.8417 2.45118 13.1583 2.45118 13.3536 2.64645C13.5488 2.84171 13.5488 3.15829 13.3536 3.35355L8.707 8L13.3536 12.6464C13.5271 12.82 13.5464 13.0894 13.4114 13.2843L13.3536 13.3536C13.18 13.5271 12.9106 13.5464 12.7157 13.4114L12.6464 13.3536L8 8.707L3.35355 13.3536C3.15829 13.5488 2.84171 13.5488 2.64645 13.3536C2.45118 13.1583 2.45118 12.8417 2.64645 12.6464L7.293 8L2.64645 3.35355C2.47288 3.17999 2.4536 2.91056 2.58859 2.71569L2.64645 2.64645L2.58859 2.71569Z',
} as const;

/** 16px, as a literal — NOT `h-4`. The app's root font is 13px (App.css
    `--font-size-base`), so `h-4` = 1rem would compile to 13px; the caption
    glyph box is a fixed 16px in both the codicon design grid and VS Code. */
const CAPTION_GLYPH_CLASS = 'h-[16px] w-[16px]';

/** Caption glyph sizing, dimmed when the window is inactive — the fifth of
    Microsoft's caption-button states (rest, hover, pressed, active,
    inactive). Only the glyph dims, never the backplate: hovering an inactive
    window's caption button still shows the full-strength fill, as it does
    natively. */
function captionGlyphClass(inactive: boolean) {
  return inactive ? `${CAPTION_GLYPH_CLASS} opacity-60` : CAPTION_GLYPH_CLASS;
}

/** A caption glyph. Unlike `Svg` (24×24, stroked, for the icon-font glyphs
    elsewhere in the bar) the codicon paths are filled 16×16 outlines, and each
    one relies on its subpaths winding oppositely to punch the inner hole that
    makes the maximise and restore figures read as outlines. */
function CaptionGlyph({ className, name }: IconProps & { name: keyof typeof CAPTION_GLYPH }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d={CAPTION_GLYPH[name]} />
    </svg>
  );
}

/** Caption backplate values, matching VS Code's window controls (the agreed
    model for these buttons): a translucent fill that reads as a deepening of
    the surface rather than an opaque chip, plus the shell's fixed red for
    close. Each state is spelled twice on purpose — the `hover:` / `active:`
    utilities are the normal DOM path, and the bare classes are what the native
    snap overlay applies when it drives the same state from its own events
    (ADR-0035). One definition per state is what stops the two spellings
    drifting into two subtly different greys. */
const CAPTION_BACKPLATE = {
  neutral: {
    rest: 'text-text-secondary',
    hover: 'hover:bg-caption-hover hover:text-text-primary',
    pressed: 'active:bg-caption-pressed active:text-text-primary',
    overlayHover: 'bg-caption-hover text-text-primary',
    overlayPressed: 'bg-caption-pressed text-text-primary',
  },
  danger: {
    rest: 'text-text-secondary',
    hover: 'hover:bg-caption-close-hover hover:text-white',
    pressed: 'active:bg-caption-close-pressed active:text-white',
    overlayHover: 'bg-caption-close-hover text-white',
    overlayPressed: 'bg-caption-close-pressed text-white',
  },
} as const;

/** Shared skeleton for the three window controls.
 *
 *  Geometry follows the Windows 11 caption buttons as VS Code draws them: a
 *  46px-wide full-bleed backplate, so the three form the standard 138px cluster
 *  flush to the right edge. 46px is not arbitrary — it is the native width, and
 *  it is also what the measured snap-overlay box has to line up with, so
 *  resizing these means the overlay follows automatically (it is measured, not
 *  assumed).
 *
 *  No `title` attribute: native caption buttons carry no tooltip, and one here
 *  would only re-state the label. The accessible name lives on `aria-label`.
 *
 *  `hovered` / `pressed` exist because the Windows snap overlay owns the mouse
 *  over the maximise button, so that button's real `:hover` and `:active`
 *  cannot fire there (ADR-0035); the two props let the hook drive the same
 *  states. The utilities stay as the base so the DOM path is untouched on
 *  macOS/Linux and on Windows if the overlay never installs. The two paths
 *  can't fight: the overlay owning the mouse is exactly what suppresses the
 *  DOM pseudo-classes. */
function WindowControlButton({ onClick, label, control, danger = false, hovered = false, pressed = false, buttonRef, children }: {
  onClick: () => void;
  label: string;
  control: 'minimize' | 'maximize' | 'close';
  danger?: boolean;
  hovered?: boolean;
  pressed?: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
  children: React.ReactNode;
}) {
  const backplate = danger ? CAPTION_BACKPLATE.danger : CAPTION_BACKPLATE.neutral;
  // Pressed wins over hovered, as it does natively.
  const overlayState = pressed
    ? backplate.overlayPressed
    : hovered
      ? backplate.overlayHover
      : '';

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      data-window-control={control}
      aria-label={`${label} window`}
      className={`inline-flex w-[46px] shrink-0 items-center justify-center transition-colors ${backplate.rest} ${backplate.hover} ${backplate.pressed} ${overlayState}`}
    >
      {children}
    </button>
  );
}

/** macOS traffic-light state classes (ADR-0036), keyed by light. Every string
    is a literal so Tailwind v4's source scanner compiles the rule — a template
    literal would defeat JIT detection and the state would silently never
    paint. `restore` is the colour a light returns to while the *cluster* is
    hovered on an unfocused window; `pressed` is AppKit's darker mouse-down
    fill. Tokens live in `App.css` alongside the caption ones. */
const MAC_TRAFFIC_LIGHT = {
  close: {
    fill: 'bg-mac-close',
    restore: 'group-hover:bg-mac-close',
    pressed: 'active:bg-mac-close-pressed',
    glyph: 'text-mac-close-glyph',
  },
  minimize: {
    fill: 'bg-mac-minimize',
    restore: 'group-hover:bg-mac-minimize',
    pressed: 'active:bg-mac-minimize-pressed',
    glyph: 'text-mac-minimize-glyph',
  },
  maximize: {
    fill: 'bg-mac-zoom',
    restore: 'group-hover:bg-mac-zoom',
    pressed: 'active:bg-mac-zoom-pressed',
    glyph: 'text-mac-zoom-glyph',
  },
} as const;

/** One of the three macOS traffic lights.
 *
 *  Geometry is the native 12px circle. `w-3` / `h-3` would compile to 9.75px
 *  at this app's 13px root (0.75rem), the same rem trap the caption glyphs
 *  fell into, so the box is a pixel literal. The button *is* the circle — no
 *  padding wrapper — so the click target matches the visible affordance; the
 *  bar's `items-center` centres it vertically.
 *
 *  States mirror `NSWindow` (ADR-0036): the glyph is revealed while the pointer
 *  is anywhere over the three-light cluster, NOT per button — macOS shows all
 *  three symbols at once — the fill darkens while pressed, and an unfocused
 *  window paints all three as one flat grey with no glyphs. Hovering the
 *  cluster of an inactive window restores the colour of the light under the
 *  pointer, which is how you can tell what you are about to click.
 *
 *  No `title`: native traffic lights carry no tooltip, so `aria-label` is the
 *  only accessible name — the same contract the caption buttons took in
 *  ADR-0035. */
function MacosTrafficLight({ kind, onClick, ariaLabel, inactive }: {
  kind: keyof typeof MAC_TRAFFIC_LIGHT;
  onClick: () => void;
  ariaLabel: string;
  inactive: boolean;
}) {
  const light = MAC_TRAFFIC_LIGHT[kind];
  // The restore-on-hover colour only has a job while the window is inactive: a
  // focused light already paints its own fill, so repeating it would be noise
  // in a class contract the tests read.
  const fill = inactive ? `bg-mac-traffic-inactive ${light.restore}` : light.fill;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${ariaLabel} window`}
      data-testid={`macos-traffic-${kind}`}
      className={`${fill} ${light.pressed} flex h-[12px] w-[12px] items-center justify-center rounded-full focus:outline-none focus-visible:ring-1 focus-visible:ring-white/40`}
    >
      {/* A 12-unit box rendered at 12px, so the glyph coordinates are real
          pixels: each symbol spans 3→9 (6px) with a 1.5px stroke — about half
          the light's diameter, which is what the system's symbols occupy. */}
      <svg
        viewBox="0 0 12 12"
        className={`h-[12px] w-[12px] ${light.glyph} opacity-0 transition-opacity group-hover:opacity-100`}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        aria-hidden
      >
        {kind === 'close' && (
          <>
            <line x1="3" y1="3" x2="9" y2="9" />
            <line x1="9" y1="3" x2="3" y2="9" />
          </>
        )}
        {kind === 'minimize' && <line x1="3" y1="6" x2="9" y2="6" />}
        {kind === 'maximize' && (
          <>
            <line x1="3" y1="6" x2="9" y2="6" />
            <line x1="6" y1="3" x2="6" y2="9" />
          </>
        )}
      </svg>
    </button>
  );
}

export function TitleBar() {
  // Issue #1411 review: the two modals' open state lives in `uiStore` (not
  // local state) so the Omnibar's "Open Settings" / "Open Remote Access"
  // commands summon the same modals through the same source of truth the
  // header buttons use — no window-event side channel.
  const appSettingsOpen = useUIStore((s) => s.appSettingsOpen);
  const appSettingsTab = useUIStore((s) => s.appSettingsTab);
  const remoteAccessOpen = useUIStore((s) => s.remoteAccessOpen);
  const viewMode = useUIStore((s) => s.viewMode);
  // #2421 — which controls each width tier mounts (see `titleBarTiers`). The
  // thresholds are 100%-text measurements, so a larger interface text size
  // folds controls earlier: at 150% the bar needs half again the width before
  // the labelled segments and the utility pills stop crowding the command
  // field. At the default scale the numbers are unchanged.
  const textScale = useTextScale();
  const labelledSwitcher = useMinWidth(tierWidthAtTextScale(LABELLED_SWITCHER_MIN_WIDTH, textScale));
  const utilitiesInBar = useMinWidth(tierWidthAtTextScale(UTILITIES_IN_BAR_MIN_WIDTH, textScale));
  const [isMaximized, setIsMaximized] = useState(false);
  // The snap overlay is positioned onto this button's measured box, so the ref
  // has to reach the real DOM node (ADR-0035).
  const maximizeButtonRef = useRef<HTMLButtonElement>(null);

  // Track the maximized state so the middle window control can swap between
  // the maximize and restore glyphs. `onResized` fires for maximize,
  // restore and manual edge-drags alike; re-querying isMaximized on each
  // keeps us honest regardless of which gesture changed it.
  useEffect(() => {
    let cancelled = false;
    const sync = () => {
      appWindow.isMaximized().then(max => {
        if (!cancelled) setIsMaximized(max);
      });
    };
    sync();
    const unlisten = appWindow.onResized(sync);
    return () => {
      cancelled = true;
      unlisten.then(fn => fn());
    };
  }, []);

  // The onResized listener above is the single writer for isMaximized —
  // maximize/restore fires a resize, so the glyph re-syncs from the real
  // window state. No optimistic flip here: a rejected IPC would desync it.
  const handleToggleMaximize = () => {
    appWindow.toggleMaximize();
  };

  // Windows only: hands the maximise button's measured box to the native child
  // window that makes the shell offer Snap Layouts, and takes that window's
  // hover/press state back (ADR-0035). The button's own `onClick` below stays
  // wired — the overlay swallows mouse clicks, but keyboard activation never
  // goes near it, and no other platform installs one.
  const { hovered: maximizeHovered, pressed: maximizePressed } =
    useWindowControlOverlay(maximizeButtonRef, handleToggleMaximize);

  // Both window-control families carry an inactive state, as the native ones
  // do: the Windows/Linux caption glyphs dim (ADR-0035) and the macOS traffic
  // lights fall to the system's flat grey (ADR-0036). One hook feeds both, so
  // the two branches can never disagree about whether the window has focus.
  const windowFocused = useWindowFocused();
  const captionGlyphs = captionGlyphClass(!windowFocused);

  return (
    <>
      {/* The centred grid — `minmax(0,1fr) auto minmax(0,1fr)` from 1300px up —
          gives both side tracks half of what the command field leaves, so the
          field lands on the window's centre line (issue #1375). Below 1300px
          the field yields to the side clusters: the tracks are content-sized
          there, so the field sits right of centre.

          The side tracks are CAPPED, and issue 2683 widened the left cluster
          (the grid controls joined it in every mode except Single; it now
          holds the view switcher and the filter control, and the grid search
          widths quoted here date from when the search input sat in the bar).
          The cap is what
          makes that work — the cluster shrinks instead of running under the
          field — but the cluster's MINIMUM width grows with the interface text
          size, and the capped track has to hold that minimum. Measured in the
          mock-IPC Chromium harness across both window chrome layouts (on
          macOS the traffic lights live in the LEFT cluster, so that cluster is
          the wider one and the ladder has to hold it) at 100% and 150% text:
          1300px is the round width at which the capped track holds the
          cluster at BOTH text sizes — 512px of track against 508px of
          cluster, the grid search at its `min-w-24` floor at 150%. From there
          up the field is centred (0px off) and no header cell overflows. */}
      <header
        data-tauri-drag-region
        className="grid h-14 shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-stretch bg-bg-surface border-b border-border-subtle select-none min-[1300px]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
      >
        {/* Left cell — clusters hug the start edge. */}
        <div data-tauri-drag-region className="flex min-w-0 items-center pl-3 pr-2">
          {isMac && (
            // `group` lives on the cluster, not on each light: macOS reveals
            // all three glyphs together as soon as the pointer enters the
            // strip, and hovering an unfocused window's strip brings the
            // colours back (ADR-0036).
            <div
              className="group flex items-center gap-2 pr-3"
              data-testid="macos-traffic-lights"
            >
              <MacosTrafficLight kind="close" onClick={() => appWindow.close()} ariaLabel="Close" inactive={!windowFocused} />
              <MacosTrafficLight kind="minimize" onClick={() => appWindow.minimize()} ariaLabel="Minimize" inactive={!windowFocused} />
              <MacosTrafficLight
                kind="maximize"
                onClick={handleToggleMaximize}
                ariaLabel={isMaximized ? 'Restore' : 'Maximize'}
                inactive={!windowFocused}
              />
            </div>
          )}
          <Wordmark />
          {/* #2074 — the scope indicator names the effective scope (the one
              `deriveScope` value) and doubles as the Mesh picker, between the
              switcher that picks the View Mode and the filter control
              that narrows it. Issue 2421 — below the labelled tier both fold into
              one `ViewSelector` that names the view and scope in text, so a
              narrow window never shows a row of unlabelled mode glyphs. */}
          {labelledSwitcher ? (
            <>
              <ViewModeSwitcher />
              <ScopeIndicator />
            </>
          ) : (
            <ViewSelector />
          )}
          <GridControls hidden={viewMode === 'single' || viewMode === 'chat'} />
        </div>

        {/* Centre cell — the #1375 command field. Non-draggable so clicks
            don't grab the window. */}
        <NavigationControls />

        {/* Right cell — clusters hug the end edge. Non-draggable children
            (inputs/pills/buttons) keep their clicks; empty space drags. */}
        <div data-tauri-drag-region className="flex items-center justify-end">
          <div className="flex items-center gap-2 pr-1">
            {/* Notifications stays in the bar at every width: its badge is
                the urgent signal (#2421). */}
            <NotificationButton />
            {utilitiesInBar && (
              <>
                <ZoomControl />
                <UsageButton />
                <HeaderPillButton
                  ariaLabel="Open settings"
                  onClick={() => useUIStore.getState().openAppSettings()}
                  title="Settings"
                  label="Settings"
                  icon={<SettingsIcon className="h-4 w-4 shrink-0" />}
                />
                <HeaderPillButton
                  ariaLabel="Open mobile remote access"
                  onClick={() => useUIStore.getState().openRemoteAccess()}
                  title="Remote access"
                  label="Mobile"
                  icon={<MobileIcon className="h-4 w-4 shrink-0" />}
                />
              </>
            )}
            <InspectorButton />
            {/* Inspector tools without a dedicated title-bar button share
                this disclosure and the palette's labels and iconography;
                below the utilities tier it also carries the four pills
                above (#2421). */}
            <TitleBarOverflow includeUtilities={!utilitiesInBar} />
          </div>

          {!isMac && (
            <>
              <div className="w-px h-6 self-center bg-border-subtle mx-1 shrink-0" />

              {/* `shrink-0` — window buttons are critical chrome: flex
                  pressure at the 900px minimum width must never squish
                  them into unreadable slivers. `self-stretch` runs the
                  cluster full-bleed down the bar, the way a real caption
                  strip fills the height of its title bar. */}
              <div className="flex items-stretch shrink-0 self-stretch">
                <WindowControlButton
                  onClick={() => appWindow.minimize()}
                  label="Minimize"
                  control="minimize"
                >
                  <CaptionGlyph className={captionGlyphs} name="minimize" />
                </WindowControlButton>
                <WindowControlButton
                  buttonRef={maximizeButtonRef}
                  onClick={handleToggleMaximize}
                  label={isMaximized ? 'Restore' : 'Maximize'}
                  control="maximize"
                  hovered={maximizeHovered}
                  pressed={maximizePressed}
                >
                  <CaptionGlyph
                    className={captionGlyphs}
                    name={isMaximized ? 'restore' : 'maximize'}
                  />
                </WindowControlButton>
                <WindowControlButton
                  onClick={() => appWindow.close()}
                  label="Close"
                  control="close"
                  danger
                >
                  <CaptionGlyph className={captionGlyphs} name="close" />
                </WindowControlButton>
              </div>
            </>
          )}
        </div>
      </header>

      {/* Both modals are lazy surfaces (`src/components/lazySurfaces.ts`): the
          settings surface is ~105 kB of app code and the remote-access modal
          carries the `qrcode` encoder, so neither belongs in the entry chunk
          that every launch parses. */}
      {appSettingsOpen && (
        <Suspense fallback={null}>
          <LazyAppSettingsModal onClose={() => useUIStore.getState().closeAppSettings()} initialTab={appSettingsTab} />
        </Suspense>
      )}
      {remoteAccessOpen && (
        <Suspense fallback={null}>
          <LazyRemoteAccessModal onClose={() => useUIStore.getState().closeRemoteAccess()} />
        </Suspense>
      )}
    </>
  );
}
