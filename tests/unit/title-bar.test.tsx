/**
 * TitleBar — the bespoke window chrome that replaced the native title bar
 * (frameless window, "decorations": false in tauri.conf.json). Pins the
 * spec shape (wordmark left, ViewModeSwitcher + settings/remote icons as
 * the in-bar toolbar, minimize/maximize/close right), the window-control
 * IPC wiring, the single-writer isMaximized contract (the onResized
 * listener owns the glyph state — no optimistic flip), the drag-region
 * placement (on the bar/spacer/wordmark, never on the interactive
 * clusters), and the modal open/close wiring for the two icons that moved
 * here from the Sidebar header.
 *
 * The two modals are stubbed: the test pins TitleBar's wiring, not the
 * modals' own behaviour (covered by their own suites). The window API
 * mock is file-local and overrides the global setup mock, which only
 * models focus tracking.
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { currentTextScale, setTextScale } from '../../src/lib/textScale';

import { preloadLazySurfaces } from '../../src/components/lazySurfaces';

// Both modals are lazy surfaces, so they arrive after their chunk does. These
// files stub the two modal modules, so this preload resolves the stubs: it
// settles the loader seam before the suite runs, and the `findByRole` waits
// below are what actually carry the assertions. The real loader-to-component
// binding is pinned by `tests/unit/lazy-surfaces.test.ts`, which mocks
// nothing. See `docs/agents/engineering-reference.md` ("Async UI, refresh,
// polling").
beforeAll(() => preloadLazySurfaces('appSettings', 'remoteAccess'), 60_000);

const windowApi = vi.hoisted(() => ({
  minimize: vi.fn(),
  toggleMaximize: vi.fn(),
  close: vi.fn(),
  isMaximized: vi.fn().mockResolvedValue(false),
  onResized: vi.fn<(cb: () => void) => Promise<() => void>>(),
  // Focus tracking (ADR-0035): drives the caption buttons' inactive state.
  isFocused: vi.fn().mockResolvedValue(true),
  onFocusChanged: vi.fn<
    (cb: (event: { payload: boolean }) => void) => Promise<() => void>
  >(),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => windowApi,
}));

vi.mock('../../src/components/AppSettings/AppSettingsModal', () => ({
  AppSettingsModal: ({ onClose, initialTab }: { onClose: () => void; initialTab?: string }) => (
    <div role="dialog" aria-label="App settings" data-initial-tab={initialTab}>
      <button type="button" onClick={onClose}>stub-close-settings</button>
    </div>
  ),
}));

vi.mock('../../src/components/RemoteAccess/RemoteAccessModal', () => ({
  RemoteAccessModal: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog" aria-label="Remote access">
      <button type="button" onClick={onClose}>stub-close-remote</button>
    </div>
  ),
}));

import { TitleBar } from '../../src/components/TitleBar/TitleBar';
import { useUIStore, type ViewMode } from '../../src/stores/uiStore';
import { useToastStore } from '../../src/stores/toastStore';
import { useDevtoolsStore } from '../../src/stores/devtoolsStore';
import { enterMesh } from '../../src/lib/navigation';
import { useMeshStore } from '../../src/stores/meshStore';
import { useProbeContext } from '../../src/hooks/useProbeContext';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import {
  TERMINAL_FONT_SIZE_DEFAULT,
  setTerminalFontSize,
  terminalFontSize,
} from '../../src/components/Terminal/terminalConfig';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';

let resizeHandler: (() => void) | null = null;
let focusHandler: ((event: { payload: boolean }) => void) | null = null;

/** Render and flush the initial isMaximized sync (a promise that resolves
    after mount) so tests don't trip act() warnings on the settle. */
async function renderTitleBar() {
  const utils = render(<TitleBar />);
  await act(async () => {});
  return utils;
}

async function renderTitleBarAt(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = /\(min-width:\s*(\d+)px\)/.exec(query);
    return {
      matches: min ? width >= Number(min[1]) : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    };
  });
  return renderTitleBar();
}

/** The class list on a caption button's glyph. */
function captionGlyphClass(name: string): string {
  return screen.getByRole('button', { name }).querySelector('svg')!.getAttribute('class') ?? '';
}

beforeEach(() => {
  useToastStore.setState({ toasts: [], notifications: [] });
  useDevtoolsStore.setState({ status: null });
  resizeHandler = null;
  focusHandler = null;
  windowApi.isMaximized.mockResolvedValue(false);
  windowApi.isFocused.mockResolvedValue(true);
  windowApi.onResized.mockImplementation((cb: () => void) => {
    resizeHandler = cb;
    return Promise.resolve(() => {});
  });
  windowApi.onFocusChanged.mockImplementation(
    (cb: (event: { payload: boolean }) => void) => {
      focusHandler = cb;
      return Promise.resolve(() => {});
    },
  );
  useUIStore.setState({
    omnibarOpen: false,
    omnibarMode: 'files',
    probeOpen: false,
    probeTab: 'files',
    activeDiffFile: null,
    appSettingsOpen: false,
    appSettingsTab: 'general',
    remoteAccessOpen: false,
    helpSupportOpen: false,
    helpSupportFocus: 'general',
    focusGridSearchRequest: 0,
  });
  // The zoom slider is a view over the module-level terminal font size, which
  // persists to localStorage; reset it so slider assertions start from the
  // default regardless of test order.
  setTerminalFontSize(TERMINAL_FONT_SIZE_DEFAULT);
});

describe('TitleBar (bespoke window chrome)', () => {
  it('opens the inspector with one visible title-bar click and closes it again', async () => {
    await renderTitleBar();
    const openButton = screen.getByRole('button', { name: 'Open inspector' });
    expect(openButton.textContent).toContain('Inspect');
    expect(openButton.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(openButton);
    expect(useUIStore.getState()).toMatchObject({ probeOpen: true, probeTab: 'files' });
    const closeButton = screen.getByRole('button', { name: 'Close inspector' });
    expect(closeButton.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(closeButton);
    expect(useUIStore.getState().probeOpen).toBe(false);
  });
  it('places the notifications bell directly before Zoom and toggles its Probe destination', async () => {
    await renderTitleBar();
    const bell = screen.getByRole('button', { name: 'Open Notifications' });
    expect(bell.nextElementSibling?.querySelector('button')?.getAttribute('aria-label')).toBe('Zoom terminal text size');
    fireEvent.click(bell);
    expect(useUIStore.getState()).toMatchObject({ probeOpen: true, probeTab: 'notifications' });
    fireEvent.click(bell);
    expect(useUIStore.getState().probeOpen).toBe(false);
  });
  describe('spec shape', () => {
    it('renders wordmark, the View selector, navigation cluster, settings/remote icons and the three window controls', async () => {
      await renderTitleBar();
      expect(screen.getByRole('img', { name: 'Buildmesh' })).toBeTruthy();
      expect(screen.getByTestId('view-selector')).toBeTruthy();
      // Issue #1375 — labelled navigation cluster.
      expect(screen.getByRole('button', { name: 'Search or open' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Open Usage' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Open settings' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Open mobile remote access' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Minimize window' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Maximize window' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Close window' })).toBeTruthy();
    });

    it('makes the whole header a deep drag region so any empty space grabs the window', async () => {
      const { container } = await renderTitleBar();
      const header = container.querySelector('header')!;
      expect(header.getAttribute('data-tauri-drag-region')).toBe('deep');
      expect(header.querySelector('[data-tauri-drag-region]:not([data-tauri-drag-region="false"])')).toBeNull();
      // Buttons (and their glyphs) must stay the mousedown target — if any
      // carried the attribute, Tauri's drag script would eat the click.
      for (const label of ['Search or open', 'Open Usage', 'Open settings', 'Open mobile remote access', 'Minimize window', 'Maximize window', 'Close window']) {
        const button = screen.getByRole('button', { name: label });
        expect(button.hasAttribute('data-tauri-drag-region')).toBe(false);
        expect(button.querySelector('[data-tauri-drag-region]')).toBeNull();
      }
    });
  });

  describe('one View selector and one Relay toggle at every width (#2421)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('names the View Mode in one control at a wide width, not five segments', async () => {
      await renderTitleBarAt(2000);
      const selector = screen.getByTestId('view-selector');
      expect(selector.textContent).toContain('All Nodes');
      expect(selector.getAttribute('aria-haspopup')).toBe('dialog');
      expect(screen.queryByRole('group', { name: /view mode/i })).toBeNull();
      expect(screen.queryByTestId('scope-indicator')).toBeNull();
    });

    it('draws the Relay toggle alone at a wide width, never the Relay | Workspace pair', async () => {
      await renderTitleBarAt(2000);
      expect(screen.queryByRole('radiogroup', { name: 'Shell mode' })).toBeNull();
      expect(screen.queryByRole('radio', { name: 'Workspace' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Workspace' })).toBeNull();
      const toggle = screen.getByTestId('shell-mode-toggle');
      expect(toggle.textContent).toContain('Relay');
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
    });
  });

  describe('DevTools port mark (#2836)', () => {
    it('sits in the header beside Notifications while a DevTools port is open', async () => {
      useDevtoolsStore.setState({ status: { port: 9222, source: 'preference' } });
      const { container } = await renderTitleBar();
      const mark = screen.getByRole('button', { name: 'DevTools port 9222 is open' });
      expect(mark.getAttribute('data-testid')).toBe('devtools-port-mark');
      expect(container.querySelector('header')!.contains(mark)).toBe(true);
    });

    it('is absent from the header when no DevTools port is open', async () => {
      await renderTitleBar();
      expect(screen.queryByTestId('devtools-port-mark')).toBeNull();
    });
  });

  describe('window controls', () => {
    it('wires minimize / toggleMaximize / close to the current window', async () => {
      await renderTitleBar();
      fireEvent.click(screen.getByRole('button', { name: 'Minimize window' }));
      expect(windowApi.minimize).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Maximize window' }));
      expect(windowApi.toggleMaximize).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Close window' }));
      expect(windowApi.close).toHaveBeenCalledTimes(1);
    });

    it('swaps the maximize glyph for restore only when isMaximized re-syncs (single-writer)', async () => {
      await renderTitleBar();
      // Initial sync resolved false → Maximize.
      expect(screen.getByRole('button', { name: 'Maximize window' })).toBeTruthy();
      // Clicking toggles the window but must NOT flip the glyph itself —
      // the onResized listener owns isMaximized.
      fireEvent.click(screen.getByRole('button', { name: 'Maximize window' }));
      expect(windowApi.toggleMaximize).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Maximize window' })).toBeTruthy();
      // The resize arrives; the re-query reports maximized → Restore.
      windowApi.isMaximized.mockResolvedValue(true);
      await act(async () => { resizeHandler!(); });
      expect(screen.getByRole('button', { name: 'Restore window' })).toBeTruthy();
      // And back again on restore.
      windowApi.isMaximized.mockResolvedValue(false);
      await act(async () => { resizeHandler!(); });
      expect(screen.getByRole('button', { name: 'Maximize window' })).toBeTruthy();
    });
  });

  describe('caption buttons (ADR-0035)', () => {
    it('renders all three as 46px backplates marked with data-window-control', async () => {
      const { container } = await renderTitleBar();
      const controls = Array.from(container.querySelectorAll('[data-window-control]'));
      expect(controls.map((control) => control.getAttribute('data-window-control'))).toEqual([
        'minimize',
        'maximize',
        'close',
      ]);
      for (const control of controls) {
        // 46px is the native caption width, so the three make up the standard
        // 138px cluster flush to the right edge — and it is also the width the
        // measured snap-overlay box has to line up with (the overlay follows
        // the DOM, so this stays honest if it ever changes).
        expect(control.className).toContain('w-[46px]');
        expect(control.className).toContain('shrink-0');
      }
    });

    it('runs the caption cluster full-bleed down the bar', async () => {
      const { container } = await renderTitleBar();
      const cluster = container.querySelector('[data-window-control]')!.parentElement!;
      // A real caption strip fills the height of its title bar rather than
      // floating as three centred chips.
      expect(cluster.className).toContain('self-stretch');
      expect(cluster.className).toContain('shrink-0');
    });

    it('carries the VS Code hover and pressed fills as class literals', async () => {
      await renderTitleBar();
      for (const name of ['Minimize window', 'Maximize window']) {
        const button = screen.getByRole('button', { name });
        expect(button.className).toContain('hover:bg-caption-hover');
        expect(button.className).toContain('active:bg-caption-pressed');
        // The old generic card/status hovers are gone — a caption backplate is
        // a translucent tint, not an opaque chip.
        expect(button.className).not.toContain('hover:bg-bg-card');
        expect(button.className).not.toContain('bg-status-error');
      }
      const close = screen.getByRole('button', { name: 'Close window' });
      expect(close.className).toContain('hover:bg-caption-close-hover');
      expect(close.className).toContain('active:bg-caption-close-pressed');
      expect(close.className).toContain('hover:text-white');
    });

    it('drops the HTML tooltip that native caption buttons do not have', async () => {
      await renderTitleBar();
      // `title` also used to be the source of the accessible name; it now has
      // to come from `aria-label` alone, so pin both halves of that move.
      for (const name of ['Minimize window', 'Maximize window', 'Close window']) {
        const button = screen.getByRole('button', { name });
        expect(button.hasAttribute('title')).toBe(false);
        expect(button.getAttribute('aria-label')).toBe(name);
      }
    });

    it('paints the caption glyphs as filled 16x16 codicon shapes', async () => {
      const { container } = await renderTitleBar();
      const glyphs = Array.from(container.querySelectorAll('[data-window-control] svg'));
      expect(glyphs).toHaveLength(3);
      for (const glyph of glyphs) {
        expect(glyph.getAttribute('viewBox')).toBe('0 0 16 16');
        expect(glyph.getAttribute('fill')).toBe('currentColor');
        // Filled outlines, not the 18px stroke-2 figures they replaced — the
        // stroke weight was most of what read as "not quite Windows".
        expect(glyph.getAttribute('stroke')).toBeNull();
        // 16px as a literal: the app's root font is 13px, so `h-4` would be 13.
        expect(glyph.getAttribute('class')).toContain('h-[16px]');
        expect(glyph.getAttribute('class')).toContain('w-[16px]');
      }
    });

    it('dims the caption glyphs while the window is inactive', async () => {
      await renderTitleBar();
      // Focused on mount → full strength.
      expect(captionGlyphClass('Minimize window')).not.toContain('opacity-60');

      // A focus change the OS drives (alt-tab, taskbar click) dims every
      // caption glyph, not just one of them.
      await act(async () => { focusHandler!({ payload: false }); });
      expect(captionGlyphClass('Minimize window')).toContain('opacity-60');
      expect(captionGlyphClass('Maximize window')).toContain('opacity-60');
      expect(captionGlyphClass('Close window')).toContain('opacity-60');
      // Only the glyph dims — the backplate must stay full-strength so hovering
      // an inactive window's button still reads as a live control.
      const button = screen.getByRole('button', { name: 'Minimize window' });
      expect(button.className).not.toContain('opacity-60');

      await act(async () => { focusHandler!({ payload: true }); });
      expect(captionGlyphClass('Minimize window')).not.toContain('opacity-60');
    });

    it('dims the caption glyphs when the window is already unfocused at mount', async () => {
      // The initial query covers launching behind another window, where no
      // focus-change event is ever delivered to this webview.
      windowApi.isFocused.mockResolvedValue(false);
      await renderTitleBar();
      expect(captionGlyphClass('Minimize window')).toContain('opacity-60');
    });

    it('swaps the maximise glyph for the restore outline on the resize re-query', async () => {
      await renderTitleBar();
      const maximizePath = screen
        .getByRole('button', { name: 'Maximize window' })
        .querySelector('path')!
        .getAttribute('d');
      windowApi.isMaximized.mockResolvedValue(true);
      await act(async () => { resizeHandler!(); });
      const restorePath = screen
        .getByRole('button', { name: 'Restore window' })
        .querySelector('path')!
        .getAttribute('d');
      expect(restorePath).not.toBe(maximizePath);
      // Still the same single-writer rule: the glyph follows the re-query, and
      // the two codicon figures are genuinely different shapes (the restore
      // one is the overlapped pair).
      expect(maximizePath).toBeTruthy();
      expect(restorePath).toBeTruthy();
    });
  });

  describe('modal wiring (icons moved from the Sidebar header)', () => {
    // Both modals are lazy surfaces (`src/components/lazySurfaces.ts`), so the
    // dialog arrives after the chunk does. The assertions wait for the dialog
    // rather than assuming the import resolved inside the click's act().
    it('passes the requested Settings pane through and resets normal opens to General', async () => {
      await renderTitleBar();
      act(() => useUIStore.getState().openAppSettings('providers'));
      expect((await screen.findByRole('dialog', { name: 'App settings' })).getAttribute('data-initial-tab')).toBe('providers');
      fireEvent.click(screen.getByRole('button', { name: 'stub-close-settings' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
      expect((await screen.findByRole('dialog', { name: 'App settings' })).getAttribute('data-initial-tab')).toBe('general');
    });
    it('opens and closes the App Settings modal', async () => {
      await renderTitleBar();
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
      expect(await screen.findByRole('dialog', { name: 'App settings' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'stub-close-settings' }));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('opens and closes the Remote Access modal', async () => {
      await renderTitleBar();
      fireEvent.click(screen.getByRole('button', { name: 'Open mobile remote access' }));
      expect(await screen.findByRole('dialog', { name: 'Remote access' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'stub-close-remote' }));
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  describe('navigation cluster (issue #1375; grid search #1609)', () => {
    it('the labelled search field opens the command palette in files mode', async () => {
      await renderTitleBar();
      expect(useUIStore.getState().omnibarOpen).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Search or open' }));
      expect(useUIStore.getState().omnibarOpen).toBe(true);
      expect(useUIStore.getState().omnibarMode).toBe('files');
    });

    it('the Usage action opens the inspector on the host-global Usage destination', async () => {
      await renderTitleBar();
      expect(useUIStore.getState().probeOpen).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Open Usage' }));
      expect(useUIStore.getState().probeOpen).toBe(true);
      expect(useUIStore.getState().probeTab).toBe('usage');
    });

    it('mirrors the Usage surface state in aria-expanded (closed by default, open when active)', async () => {
      await renderTitleBar();
      const usage = screen.getByRole('button', { name: 'Open Usage' });
      expect(usage.getAttribute('aria-expanded')).toBe('false');
      act(() => {
        useUIStore.setState({ probeOpen: true, probeTab: 'usage' });
      });
      expect(usage.getAttribute('aria-expanded')).toBe('true');
    });

    it('keeps visible labels inside accessible names (WCAG 2.5.3) on the utility pills', async () => {
      await renderTitleBar();
      // SC 2.5.3 Label in Name: the accessible name must contain the
      // visible text, or voice dictation ("click Mobile") can't find the
      // control. Pin it for every pill.
      for (const [name, visible] of [
        ['Open Usage', 'Usage'],
        ['Open settings', 'Settings'],
        ['Open mobile remote access', 'Mobile'],
      ] as const) {
        const button = screen.getByRole('button', { name });
        const labelSpan = button.querySelector('span');
        expect(labelSpan?.textContent).toBe(visible);
        expect(name.toLowerCase()).toContain(visible.toLowerCase());
      }
    });

    describe('More disclosure', () => {
      const more = () => screen.getByRole('button', { name: 'More' });

      async function renderNarrowTitleBar() {
        return renderTitleBarAt(1280);
      }

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it('is absent while the utilities are in the bar', async () => {
        await renderTitleBar();
        expect(screen.getByRole('button', { name: 'Open Usage' })).toBeTruthy();
        expect(screen.queryByTestId('titlebar-overflow')).toBeNull();
        expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
      });

      it('renders nothing until the trigger is clicked', async () => {
        await renderNarrowTitleBar();
        expect(screen.queryByTestId('titlebar-overflow-panel')).toBeNull();
        expect(more().getAttribute('aria-expanded')).toBe('false');
        expect(more().title).toBe('Usage, terminal text size, settings, mobile access and help');

        fireEvent.click(more());
        expect(more().getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByRole('dialog', { name: 'Tools' })).toBeTruthy();
      });

      it('opens Usage in the inspector, closes the disclosure, and restores focus', async () => {
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
          cb(0);
          return 1;
        });
        try {
          await renderNarrowTitleBar();
          const trigger = more();
          fireEvent.click(trigger);
          fireEvent.click(screen.getByTestId('titlebar-overflow-usage'));

          expect(useUIStore.getState()).toMatchObject({ probeOpen: true, probeTab: 'usage' });
          expect(screen.queryByTestId('titlebar-overflow-panel')).toBeNull();
          expect(document.activeElement).toBe(trigger);
        } finally {
          raf.mockRestore();
        }
      });

      it('toggles closed and closes on Escape', async () => {
        await renderNarrowTitleBar();
        const trigger = more();
        fireEvent.click(trigger);
        expect(screen.getByTestId('titlebar-overflow-panel')).toBeTruthy();
        fireEvent.click(trigger);
        expect(screen.queryByTestId('titlebar-overflow-panel')).toBeNull();

        fireEvent.click(trigger);
        expect(screen.getByTestId('titlebar-overflow-panel')).toBeTruthy();
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('titlebar-overflow-panel')).toBeNull();
      });

      it('closes on an outside click', async () => {
        await renderNarrowTitleBar();
        fireEvent.click(more());
        fireEvent.mouseDown(document.body);
        expect(screen.queryByTestId('titlebar-overflow-panel')).toBeNull();
      });
    });

    it('carries the responsive degradation classes (labels, chip, flex floors)', async () => {
      const { container } = await renderTitleBar();
      // #2421 — pill and switcher labels no longer collapse to bare glyphs.
      // Narrow tiers MOUNT different controls instead (the compact
      // ViewSelector, utilities folded into More; pinned per tier in
      // `title-bar-compact.test.tsx`), so whatever is mounted is labelled.
      // A hide class here would bring back the row of unlabelled symbols.
      for (const name of ['Open mobile remote access', 'Open Usage', 'Open settings']) {
        const label = screen.getByRole('button', { name }).querySelector('span');
        expect(label?.className).not.toContain('hidden');
      }
      const selectorLabel = screen.getByTestId('view-selector').querySelector('span');
      expect(selectorLabel?.className ?? '').not.toContain('hidden');
      // The kbd chip still hides FIRST when narrowing, at the
      // labelled-switcher tier (1699px) — user-facing affordances outlast the
      // decorative keyboard hint. Class literals are the contract — they MUST
      // stay as literal strings (not template literals) so Tailwind v4's
      // source scanner compiles them.
      const chip = container.querySelector('kbd');
      expect(chip?.className).toContain('max-[1699px]:hidden');
      // #2421 — and it also yields to the field's OWN width: at 1700px
      // the All Nodes scope with a status filter has the field at ~158px, where the chip
      // left the label as "S." beside a full "Ctrl+Shift+K". The field is a
      // size container; the label, icon and chip need about 208px of content
      // width, so below 216px the chip goes and the label keeps the room.
      expect(screen.getByTestId('titlebar-command-search').className).toContain('@container');
      expect(chip?.className).toContain('@max-[216px]:hidden');
      // Responsive palette width (PR #1623 review; fluid since #2421): the
      // field is 260px (20rem at the 13px root) on narrow windows and grows
      // toward its VS Code-parity 640px only out of the width the centred
      // grid's side tracks do not need — `100vw - 1820px`, which is
      // `2 * 902 + 16`: the pinned side track is 902px and the widest measured
      // left cluster is 898px (the labelled segments, a scope label at its
      // 16rem cap, the grid search and the wordmark — measured on macOS,
      // whose traffic lights live in that cluster and make it the wider of
      // the two chrome layouts). The old fixed 640px
      // step at 1786px squeezed that cluster to 573px and truncated the scope
      // label to "All m…" at 1920px. Pin the literal so a rebase back to a
      // fixed step fails.
      const searchButton = screen.getByTestId('titlebar-command-search');
      expect(searchButton.className).toContain('w-[clamp(20rem,calc(100vw_-_1820px),640px)]');
      expect(searchButton.className).not.toContain('min-[1786px]:w-[640px]');
      // Flex floor: the palette field's wrapper must never collapse below
      // its yield-first floor.
      const searchWrapper = searchButton.parentElement!;
      expect(searchWrapper.className).toContain('min-w-0');
    });

    it('keeps the utility pills borderless like the switcher segments (#1609)', async () => {
      await renderTitleBar();
      for (const name of ['Open Usage', 'Open settings', 'Open mobile remote access']) {
        const pill = screen.getByRole('button', { name });
        expect(pill.className).not.toContain('border');
        expect(pill.className).toContain('hover:bg-bg-card');
      }
    });

    it('keeps filters unchanged while Single is shown', async () => {
      useUIStore.setState({ viewMode: 'single', lastNonSingleMode: 'mesh', gridSearchQuery: 'runner' });
      await renderTitleBar();
      expect(screen.getByTestId('grid-controls').hidden).toBe(true);
      act(() => useUIStore.getState().exitSingleMode());
      expect(screen.getByTestId('grid-controls').hidden).toBe(false);
      expect(useUIStore.getState().gridSearchQuery).toBe('runner');
      const filter = screen.getByTestId('grid-filter-trigger');
      expect(filter.getAttribute('data-active')).toBe('true');
      fireEvent.click(filter);
      expect((screen.getByTestId('grid-search-input') as HTMLInputElement).value).toBe('runner');
    });

    it('does not refocus search on returning from Single without a new search request', async () => {
      useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all', focusGridSearchRequest: 0 });
      await renderTitleBar();
      expect(screen.queryByTestId('grid-search-input')).toBeNull();
      act(() => useUIStore.getState().focusScopedSearch());
      expect(document.activeElement).toBe(screen.getByTestId('grid-search-input'));
      act(() => useUIStore.getState().setViewMode('single'));
      const destination = screen.getByRole('button', { name: 'Open settings' });
      destination.focus();
      expect(document.activeElement).toBe(destination);
      act(() => useUIStore.getState().exitSingleMode());
      expect(document.activeElement).toBe(destination);
    });

    it('shows the filter control in the All Nodes scope', async () => {
      await renderTitleBar();
      expect(screen.getByTestId('grid-controls')).toBeTruthy();
    });

    it('mounts the grid filter control beside the View selector in every view but Single (#1609, #2683)', async () => {
      await renderTitleBar();
      act(() => {
        useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all' });
      });
      const controls = screen.getByTestId('grid-controls');
      const cell = controls.parentElement!;
      expect(cell.contains(screen.getByTestId('view-selector'))).toBe(true);
      const paletteField = screen.getByTestId('titlebar-command-search');
      expect(cell.contains(paletteField)).toBe(false);
    });

    it('keeps the stored name filter across view switches', async () => {
      // The query persists in the store/localStorage (#988 contract), so
      // returning to the scope restores the previous search. The store value
      // is never reset by a mode change.
      await renderTitleBar();
      act(() => {
        useUIStore.setState({ viewMode: 'all', gridSearchQuery: 'alpha' });
      });
      act(() => {
        useUIStore.setState({ viewMode: 'pinned' });
      });
      expect(useUIStore.getState().gridSearchQuery).toBe('alpha');
      fireEvent.click(screen.getByTestId('grid-filter-trigger'));
      expect((screen.getByTestId('grid-search-input') as HTMLInputElement).value).toBe('alpha');
    });
  });

  describe('view selector scope (#2074)', () => {
    const MESH_A: Mesh = {
      id: 1, name: 'demo-1', path: '/repo/1', branch: 'main', position: 0,
      color: null, layout: 'grid', use_worktree: false, created_at: '2026-01-01',
      github_owner: null, github_repo: null, github_last_synced: null, pre_spawn_pool_size: 0,
    };
    const MESH_B: Mesh = { ...MESH_A, id: 2, name: 'demo-2', path: '/repo/2', position: 1 };
    const NODE: AgentNode = {
      id: 1, mesh_id: 1, name: 'agent-a', path: '/repo/1', branch: 'main',
      env: 'wsl', provider: 'claude', status: 'running', cli_session_id: null,
      use_worktree: false, source_issue: null, worktree_name: null,
      created_at: '2026-01-01', position: 0, scratchpad: '', sandbox: false,
      source_pr: null, head_repo_owner: null, head_repo_clone_url: null,
      source_pr_pinned_sha: null, is_pinned: true, archived: false,
    };
    const NODE_OTHER_MESH: AgentNode = { ...NODE, id: 2, mesh_id: 2, name: 'agent-b', is_pinned: false };
    const NODE_SAME_MESH: AgentNode = { ...NODE, id: 3, mesh_id: 1, name: 'agent-c', position: 1, is_pinned: false };

    const selector = () => screen.getByTestId('view-selector');
    const queryPicker = () => screen.queryByRole('dialog', { name: 'View and scope' });
    const picker = () => screen.getByRole('dialog', { name: 'View and scope' });

    beforeEach(() => {
      // meshStore FIRST: the uiStore mesh→mode subscription fires
      // synchronously and would clobber the viewMode set after it.
      useMeshStore.setState({
        meshes: [MESH_A, MESH_B],
        meshesById: new Map([[1, MESH_A], [2, MESH_B]]),
        selectedMeshId: null,
        loading: false,
        error: null,
      });
      useUIStore.setState({
        viewMode: 'all',
        lastNonSingleMode: 'all',
        gridSearchQuery: '',
        gridProviderFilter: null,
        gridStatusFilter: null,
        openScopePickerRequest: 0,
      });
      seedAgentNodes([NODE, NODE_OTHER_MESH, NODE_SAME_MESH]);
    });

    it('mounts the View selector in the left cell ahead of the grid search bar', async () => {
      act(() => {
        useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all' });
      });
      await renderTitleBar();
      const cell = selector().parentElement!.parentElement!;
      const children = Array.from(cell.children);
      const selectorIndex = children.indexOf(selector().parentElement!);
      const controlsIndex = children.indexOf(screen.getByTestId('grid-controls'));
      expect(selectorIndex).toBeGreaterThanOrEqual(0);
      expect(controlsIndex).toBeGreaterThan(selectorIndex);
    });

    it('names the derived Mesh when the scope is Mesh-scoped', async () => {
      act(() => {
        enterMesh(1);
      });
      await renderTitleBar();
      expect(selector().getAttribute('aria-label')).toBe('Mesh Grid · demo-1');
      expect(selector().textContent).toContain('demo-1');
      // The Mesh-scoped label is the Mesh name and nothing else — the other
      // Mesh must not leak into it.
      expect(selector().textContent).not.toContain('demo-2');
    });

    it('names the Mesh id when the scoped Mesh is not in the loaded list', async () => {
      // `deriveScope` reports a null name for a Mesh it has never seen
      // (deleted mid-session, or still loading); the indicator shows the id
      // rather than inventing a label.
      act(() => {
        useMeshStore.setState({ meshes: [MESH_B], meshesById: new Map([[2, MESH_B]]) });
        enterMesh(1);
      });
      await renderTitleBar();
      expect(selector().getAttribute('aria-label')).toBe('Mesh Grid · Mesh #1');
    });

    it.each([
      ['all', null, 'All Nodes · all meshes · 3 nodes'],
      ['pinned', 1, 'Pinned · all meshes · 1 node'],
    ] as [ViewMode, number | null, string][])(
      'renders the honest cross-Mesh label and count in the %s view (%#)',
      async (viewMode, selectedMeshId, label) => {
        act(() => {
          if (selectedMeshId !== null) useMeshStore.setState({ selectedMeshId });
          useUIStore.setState({ viewMode, lastNonSingleMode: viewMode });
        });
        await renderTitleBar();
        expect(selector().getAttribute('aria-label')).toBe(label);
        expect(selector().textContent).toContain('all meshes');
        // A cross-Mesh mode must never name a Mesh — pinned legitimately keeps
        // a sidebar selection, and that Mesh is NOT the scope the grid is
        // showing.
        expect(selector().textContent).not.toContain('demo-1');
      },
    );

    it('reports an empty narrowed All scope', async () => {
      act(() => useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all', gridSearchQuery: 'no-such-node' }));
      await renderTitleBar();
      expect(selector().getAttribute('aria-label')).toBe('All Nodes · all meshes · 0 nodes');
    });

    it('says so honestly in Mesh Grid with no Mesh selected', async () => {
      act(() => {
        useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });
      });
      await renderTitleBar();
      expect(selector().getAttribute('aria-label')).toBe('Mesh Grid · no mesh selected');
    });

    describe('Mesh picker', () => {
      /** rAF made synchronous so the focus return is observable, matching
          the tools-overflow disclosure's convention. */
      function mockRaf() {
        return vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
          cb(0);
          return 1;
        });
      }

      it('activation opens the picker and exposes its expanded state and target', async () => {
        await renderTitleBar();
        const trigger = selector();
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
        expect(trigger.getAttribute('aria-controls')).toBeNull();

        fireEvent.click(trigger);
        const panel = picker();
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        expect(trigger.getAttribute('aria-controls')).toBe(panel.id);
        expect(within(panel).getByRole('button', { name: 'demo-1' })).toBeTruthy();
        expect(within(panel).getByRole('button', { name: 'demo-2' })).toBeTruthy();
        // Nothing is selected in the All Nodes view, so no row claims to be
        // the current scope.
        expect(within(panel).getByRole('button', { name: 'demo-1' }).getAttribute('aria-current')).toBeNull();
      });

      it('opens on an open request, and opening never chooses a Mesh', async () => {
        await renderTitleBar();
        expect(selector().getAttribute('aria-expanded')).toBe('false');

        act(() => {
          useUIStore.getState().requestOpenScopePicker();
        });

        // Asking is not choosing: the panel is open with both Meshes listed
        // and the selection untouched, so the canvas keeps its honest
        // "no Mesh selected" state behind the panel.
        expect(picker()).toBeTruthy();
        expect(useMeshStore.getState().selectedMeshId).toBeNull();
      });

      it('re-opens on the next request after a dismissal', async () => {
        // No idempotency guard on the counter: a second Mesh Grid press must
        // bump again, or a user who dismissed the panel could never get it
        // back without a mode change.
        await renderTitleBar();
        act(() => {
          useUIStore.getState().requestOpenScopePicker();
        });
        expect(queryPicker()).toBeTruthy();
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(queryPicker()).toBeNull();

        act(() => {
          useUIStore.getState().requestOpenScopePicker();
        });

        expect(queryPicker()).toBeTruthy();
        expect(useUIStore.getState().openScopePickerRequest).toBe(2);
      });

      it('stays closed on mount — the request counter starts at zero', async () => {
        await renderTitleBar();
        expect(queryPicker()).toBeNull();
      });

      it('marks the selected Mesh as the current scope in the picker', async () => {
        act(() => {
          enterMesh(1);
        });
        await renderTitleBar();
        fireEvent.click(selector());
        const panel = picker();
        expect(within(panel).getByRole('button', { name: 'demo-1' }).getAttribute('aria-current')).toBe('true');
        expect(within(panel).getByRole('button', { name: 'demo-2' }).getAttribute('aria-current')).toBeNull();
      });

      it('Escape closes the picker without changing scope and returns focus to the trigger', async () => {
        const raf = mockRaf();
        try {
          act(() => {
            enterMesh(1);
          });
          await renderTitleBar();
          const trigger = selector();
          fireEvent.click(trigger);
          expect(queryPicker()).toBeTruthy();

          fireEvent.keyDown(document, { key: 'Escape' });
          expect(queryPicker()).toBeNull();
          expect(trigger.getAttribute('aria-expanded')).toBe('false');
          expect(document.activeElement).toBe(trigger);
          // Escape is dismissal, not a decision: scope is untouched.
          expect(useMeshStore.getState().selectedMeshId).toBe(1);
          expect(useUIStore.getState().viewMode).toBe('mesh');
        } finally {
          raf.mockRestore();
        }
      });

      it('closes on an outside mousedown without changing scope', async () => {
        await renderTitleBar();
        fireEvent.click(selector());
        fireEvent.mouseDown(document.body);
        expect(queryPicker()).toBeNull();
        expect(useMeshStore.getState().selectedMeshId).toBeNull();
      });

      it('choosing a Mesh moves the canvas and the Probe destinations together', async () => {
        // #2073 removed the Probe Context Pins, so the Probe destinations
        // follow `selectedMeshId` — one write moves both, and they cannot
        // disagree afterwards.
        const raf = mockRaf();
        try {
          await renderTitleBar();
          const probe = renderHook(() => useProbeContext());
          expect(probe.result.current.subjectLabel).toBe('Mesh');
          const trigger = selector();
          fireEvent.click(trigger);
          fireEvent.click(within(picker()).getByRole('button', { name: 'demo-2' }));

          expect(useMeshStore.getState().selectedMeshId).toBe(2);
          expect(useUIStore.getState().viewMode).toBe('mesh');
          expect(probe.result.current.subjectLabel).toBe('Mesh: demo-2');
          expect(probe.result.current.mode).toBe('following');
          // The picker closes, focus returns to the trigger, and the control
          // now names the Mesh it moved to.
          expect(queryPicker()).toBeNull();
          expect(document.activeElement).toBe(trigger);
          expect(trigger.getAttribute('aria-label')).toBe('Mesh Grid · demo-2');
        } finally {
          raf.mockRestore();
        }
      });

      // #2070 review — the picker used to call bare `selectMesh`, so choosing
      // the Mesh already in scope just closed the panel and left the canvas
      // cross-Mesh, while the sidebar and the omnibar returned it to that
      // Mesh's grid. All three now run `navigation.enterMesh`, so the same
      // pick means the same scope everywhere.
      it('returns the canvas to that Mesh Grid when the picker re-picks the Mesh already in scope', async () => {
        const raf = mockRaf();
        try {
          act(() => {
            useMeshStore.setState({ selectedMeshId: 1 });
            useUIStore.setState({ viewMode: 'pinned', lastNonSingleMode: 'pinned' });
          });
          await renderTitleBar();
          fireEvent.click(selector());
          fireEvent.click(within(picker()).getByRole('button', { name: 'demo-1' }));

          expect(useUIStore.getState().viewMode).toBe('mesh');
          expect(useMeshStore.getState().selectedMeshId).toBe(1);
          expect(queryPicker()).toBeNull();
          expect(document.activeElement).toBe(selector());
        } finally {
          raf.mockRestore();
        }
      });

      it('selects a different Mesh and returns the canvas to its grid from a cross-Mesh view', async () => {
        const raf = mockRaf();
        try {
          act(() => {
            useMeshStore.setState({ selectedMeshId: 1 });
            useUIStore.setState({ viewMode: 'pinned', lastNonSingleMode: 'pinned' });
          });
          await renderTitleBar();
          fireEvent.click(selector());
          fireEvent.click(within(picker()).getByRole('button', { name: 'demo-2' }));

          expect(useMeshStore.getState().selectedMeshId).toBe(2);
          expect(useUIStore.getState().viewMode).toBe('mesh');
        } finally {
          raf.mockRestore();
        }
      });

      // A `role="dialog"` the user never hears about is not reachable by a
      // screen reader: the panel opens with focus still on the trigger, so the
      // press that hands over the picker announces nothing. Focus moves INTO
      // the panel; Escape still hands it back to the trigger.
      it('moves focus into the panel on open so the dialog is announced', async () => {
        const raf = mockRaf();
        try {
          await renderTitleBar();
          const trigger = selector();
          fireEvent.click(trigger);
          const panel = picker();
          expect(panel.contains(document.activeElement)).toBe(true);

          fireEvent.keyDown(document, { key: 'Escape' });
          expect(document.activeElement).toBe(trigger);
        } finally {
          raf.mockRestore();
        }
      });

      // #2081 review — the focus move above reverses previously deliberate
      // "no focus move" behaviour. It is defensible for a `role="dialog"`
      // (an unannounced dialog is indistinguishable from a broken control),
      // but nothing pinned it, so it could regress silently. These two cases
      // pin it from BOTH routes that can open the panel.
      it('moves focus into the panel when it opens on a request, not just a click', async () => {
        // The Mesh Grid segment's route: a producer outside this component
        // bumps the counter and the panel opens with no click on the trigger
        // at all, so focus is still wherever the last real interaction left
        // it. Without the focus move this press announces nothing.
        const raf = mockRaf();
        try {
          await renderTitleBar();
          // Park focus somewhere unrelated, so "focus is inside the dialog"
          // cannot pass by accident.
          const other = document.createElement('button');
          document.body.appendChild(other);
          other.focus();
          expect(document.activeElement).toBe(other);

          act(() => {
            useUIStore.getState().requestOpenScopePicker();
          });

          const panel = picker();
          expect(panel.contains(document.activeElement)).toBe(true);
          // The panel itself takes focus, never a Mesh row: Enter must not be
          // able to pick a Mesh the user only looked at.
          expect(document.activeElement).toBe(panel);
          other.remove();
        } finally {
          raf.mockRestore();
        }
      });

      it('returns focus to the trigger when dismissed by an outside click', async () => {
        // Outside-click dismissal used to call `setOpen(false)` directly,
        // which unmounts the focused panel and drops focus to <body> — a
        // keyboard user who opened the picker, clicked away and came back
        // had lost their place entirely. It now returns focus exactly like
        // Escape: both dismissals are "not a decision", so both hand the
        // user back where they were.
        try {
          await renderTitleBar();
          const trigger = selector();
          fireEvent.click(trigger);
          expect(queryPicker()).toBeTruthy();

          fireEvent.mouseDown(document.body);
          // Focus is restored one animation frame later, after the browser has
          // moved focus for the click and React has unmounted the panel (#2421).
          await new Promise<void>(done => requestAnimationFrame(() => done()));

          expect(queryPicker()).toBeNull();
          expect(trigger.getAttribute('aria-expanded')).toBe('false');
          expect(document.activeElement).toBe(trigger);
          // Dismissal is still not a decision: the scope is untouched.
          expect(useUIStore.getState().viewMode).toBe('all');
          expect(useMeshStore.getState().selectedMeshId).toBeNull();
        } finally {
          // no frame mock: the real frame is what this test is about
        }
      });

      it('reports an empty Mesh list rather than an empty picker', async () => {
        act(() => {
          useMeshStore.setState({ meshes: [], meshesById: new Map() });
        });
        await renderTitleBar();
        fireEvent.click(selector());
        const panel = picker();
        expect(panel.textContent).toContain('No meshes yet');
        expect(within(within(panel).getByRole('group', { name: 'Mesh' })).queryAllByRole('button')).toHaveLength(0);
      });
    });
  });

  describe('zoom in Relay (interface text size)', () => {
    afterEach(() => {
      setTextScale(1);
      useUIStore.setState({ shellMode: 'workspace' });
    });

    it('sizes the interface text, which is what Relay draws, instead of terminal text', async () => {
      useUIStore.setState({ shellMode: 'relay' });
      await renderTitleBar();
      expect(screen.queryByRole('button', { name: 'Zoom terminal text size' })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Zoom interface text size' }));
      const slider = within(screen.getByTestId('zoom-panel')).getByRole('slider', { name: 'Interface text size' });
      expect(within(screen.getByTestId('zoom-panel')).queryByRole('slider', { name: 'Terminal text size' })).toBeNull();

      fireEvent.change(slider, { target: { value: '125' } });
      expect(currentTextScale()).toBe(1.25);
      expect(document.documentElement.style.getPropertyValue('--ui-text-scale')).toBe('1.25');
      expect(screen.getByTestId('zoom-value').textContent).toBe('125%');
    });
  });

  describe('zoom slider (terminal text size)', () => {
    it('opens a text-size popover from the Zoom pill immediately left of Usage', async () => {
      await renderTitleBar();
      const zoom = screen.getByRole('button', { name: 'Zoom terminal text size' });
      expect(zoom.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByTestId('zoom-panel')).toBeNull();

      fireEvent.click(zoom);
      expect(screen.getByTestId('zoom-panel')).toBeTruthy();
      expect(zoom.getAttribute('aria-expanded')).toBe('true');

      // Ordering contract: the zoom trigger precedes the Usage pill in the
      // right-hand utility cluster.
      const cluster = zoom.parentElement!.parentElement!;
      const labels = Array.from(cluster.querySelectorAll('button')).map(
        (button) => button.getAttribute('aria-label'),
      );
      expect(labels.indexOf('Zoom terminal text size')).toBeLessThan(
        labels.indexOf('Open Usage'),
      );
    });

    it('shows the current size and drives it from the slider', async () => {
      await renderTitleBar();
      fireEvent.click(screen.getByRole('button', { name: 'Zoom terminal text size' }));

      const slider = screen.getByTestId('zoom-slider') as HTMLInputElement;
      expect(Number(slider.value)).toBe(TERMINAL_FONT_SIZE_DEFAULT);
      expect(screen.getByTestId('zoom-value').textContent).toBe(`${TERMINAL_FONT_SIZE_DEFAULT}px`);

      fireEvent.change(slider, { target: { value: '16' } });
      expect(terminalFontSize()).toBe(16);
      expect(screen.getByTestId('zoom-value').textContent).toBe('16px');
    });

    it('reflects zoom changes made outside the control (keyboard / wheel)', async () => {
      await renderTitleBar();
      fireEvent.click(screen.getByRole('button', { name: 'Zoom terminal text size' }));

      act(() => {
        setTerminalFontSize(14);
      });

      expect((screen.getByTestId('zoom-slider') as HTMLInputElement).value).toBe('14');
      expect(screen.getByTestId('zoom-value').textContent).toBe('14px');
    });

    it('resets to the default size', async () => {
      await renderTitleBar();
      act(() => {
        setTerminalFontSize(18);
      });
      fireEvent.click(screen.getByRole('button', { name: 'Zoom terminal text size' }));

      fireEvent.click(screen.getByTestId('zoom-reset'));

      expect(terminalFontSize()).toBe(TERMINAL_FONT_SIZE_DEFAULT);
      expect(screen.getByTestId('zoom-value').textContent).toBe(`${TERMINAL_FONT_SIZE_DEFAULT}px`);
    });

    it('closes on Escape and on outside mousedown', async () => {
      await renderTitleBar();
      const zoom = screen.getByRole('button', { name: 'Zoom terminal text size' });

      fireEvent.click(zoom);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('zoom-panel')).toBeNull();

      fireEvent.click(zoom);
      expect(screen.getByTestId('zoom-panel')).toBeTruthy();
      fireEvent.mouseDown(document.body);
      expect(screen.queryByTestId('zoom-panel')).toBeNull();
    });

    it('keeps the trigger, panel and slider free of drag regions', async () => {
      await renderTitleBar();
      const zoom = screen.getByRole('button', { name: 'Zoom terminal text size' });
      expect(zoom.hasAttribute('data-tauri-drag-region')).toBe(false);
      expect(zoom.querySelector('[data-tauri-drag-region]')).toBeNull();

      fireEvent.click(zoom);
      expect(screen.getByTestId('zoom-panel').getAttribute('data-tauri-drag-region')).toBe('false');
      expect(screen.getByTestId('zoom-slider').hasAttribute('data-tauri-drag-region')).toBe(false);
    });

    it('returns focus to the trigger when dismissed with Escape', async () => {
      // The focus restore runs in requestAnimationFrame (mirroring
      // BuildRunDropdown); run it synchronously in jsdom.
      const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
      try {
        await renderTitleBar();
        const zoom = screen.getByRole('button', { name: 'Zoom terminal text size' });
        zoom.focus();
        fireEvent.click(zoom);
        expect(screen.getByTestId('zoom-panel')).toBeTruthy();

        fireEvent.keyDown(document, { key: 'Escape' });

        expect(screen.queryByTestId('zoom-panel')).toBeNull();
        expect(document.activeElement).toBe(zoom);
      } finally {
        raf.mockRestore();
      }
    });

    it('wires the disclosure contract: aria-controls, aria-valuetext, hidden glyphs', async () => {
      await renderTitleBar();
      const zoom = screen.getByRole('button', { name: 'Zoom terminal text size' });
      // Closed: no aria-controls pointing at an absent panel.
      expect(zoom.getAttribute('aria-controls')).toBeNull();

      fireEvent.click(zoom);
      const panel = screen.getByTestId('zoom-panel');
      expect(zoom.getAttribute('aria-controls')).toBe(panel.id);
      expect(panel.id).not.toBe('');

      const slider = screen.getByTestId('zoom-slider');
      expect(slider.getAttribute('aria-valuetext')).toBe(`${TERMINAL_FONT_SIZE_DEFAULT}px`);

      // The decorative A/A swatches must not be announced.
      const glyphs = Array.from(panel.querySelectorAll('span')).filter(
        (span) => span.textContent === 'A',
      );
      expect(glyphs).toHaveLength(2);
      for (const glyph of glyphs) expect(glyph.getAttribute('aria-hidden')).toBe('true');
    });

    it('disables Reset at the default size and re-enables it after a change', async () => {
      await renderTitleBar();
      fireEvent.click(screen.getByRole('button', { name: 'Zoom terminal text size' }));

      const reset = screen.getByTestId('zoom-reset') as HTMLButtonElement;
      expect(reset.disabled).toBe(true);
      expect(reset.className).toContain('disabled:text-text-muted');

      fireEvent.change(screen.getByTestId('zoom-slider'), { target: { value: '15' } });
      expect(reset.disabled).toBe(false);

      fireEvent.click(reset);
      expect(terminalFontSize()).toBe(TERMINAL_FONT_SIZE_DEFAULT);
      expect(reset.disabled).toBe(true);
    });
  });

  describe('popovers opt out of the deep drag region', () => {
    it.each([
      ['view-selector', 'view-selector-panel'],
      ['grid-filter-trigger', 'grid-search-input'],
    ])('%s panel does not drag the window', async (trigger, inside) => {
      await renderTitleBar();
      act(() => {
        useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all' });
      });
      fireEvent.click(screen.getByTestId(trigger));
      expect(screen.getByTestId(inside).closest('[data-tauri-drag-region]')!.getAttribute('data-tauri-drag-region')).toBe('false');
    });
  });
});
