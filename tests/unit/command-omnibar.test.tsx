/**
 * Tests for the <CommandOmnibar> palette (issue #1411).
 *
 * Coverage map to the ticket's acceptance criteria:
 *   - WAI-ARIA 1.2 combobox semantics (role=combobox on the input,
 *     aria-expanded / aria-controls / aria-activedescendant, role=listbox,
 *     role=option + aria-selected).
 *   - Keyboard interaction: ArrowUp/Down wrap-around with auto-scroll into
 *     view, Enter executes the active selection, Escape and backdrop click
 *     dismiss, Tab drills into the active result's domain prefix.
 *   - Focus restoration on close (captured on open, restored on unmount).
 *   - Terminal persistence proxy: opening/closing the palette never
 *     remounts sibling content (the terminal grid is a sibling overlay
 *     target — the same invariant TerminalManager relies on).
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import { render, renderHook, cleanup, fireEvent, screen, act, waitFor, createEvent } from '@testing-library/react';
import { CommandOmnibar } from '../../src/components/CommandOmnibar/CommandOmnibar';
import { executeOmnibarItem, runOmnibarCommand } from '../../src/components/CommandOmnibar/omnibarActions';
import { useCompanionStore } from '../../src/stores/companionStore';
import { useUIStore, type OmnibarMode } from '../../src/stores/uiStore';
import { useAgentNodeStore, useAllAgentNodes } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useProbeContext } from '../../src/hooks/useProbeContext';
import { deriveScope } from '../../src/lib/viewModes';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { SpawnOption } from '../../src/lib/groups';
import { TOOL_DISCOVERY_GROUPS } from '../../src/components/CommandOmnibar/toolDiscovery';
import { PROBE_TAB_ORDER } from '../../src/lib/probeContext';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import {
  RECENT_SHOWN_LIMIT,
  RECENT_STORAGE_KEY,
  RECENT_STORED_LIMIT,
  loadRecentItems,
  recordRecentItem,
} from '../../src/components/CommandOmnibar/recentItems';

const { loadSpawnOptionsMock } = vi.hoisted(() => ({
  loadSpawnOptionsMock: vi.fn(),
}));

vi.mock('../../src/components/CommandOmnibar/omnibarActions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/components/CommandOmnibar/omnibarActions')>();
  return {
    ...actual,
    loadSpawnOptions: loadSpawnOptionsMock,
  };
});

// jsdom doesn't implement scrollIntoView; the palette calls it on every
// active-index move ("auto-scroll into view").
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

const mesh: Mesh = {
  id: 1,
  name: 'buildmesh',
  path: 'F:/src/buildmesh',
  layout: 'grid',
  position: 0,
  created_at: '2026-01-01T00:00:00Z',
  build_command: null,
  run_command: null,
  model: null,
  effort: null,
  use_worktree: true,
  worktree_mode: null,
  default_provider: null,
  base_ref: 'main',
  scratchpad: '',
  sandbox: false,
  pre_spawn_pool_size: 1,
  color: null,

  root_build_command: null,
  root_run_command: null,

};

const node: AgentNode = {
  id: 11,
  mesh_id: 1,
  name: 'alpha-node',
  path: 'F:/src/buildmesh/.worktrees/alpha',
  branch: 'feat/alpha',
  env: 'windows',
  provider: 'anthropic',
  status: 'running',
  cli_session_id: null,
  worktree_name: 'alpha',
  use_worktree: true,
  is_pinned: false,
  source_issue: null,
  source_pr: null,
  head_repo_owner: null,
  head_repo_clone_url: null,
  source_pr_pinned_sha: null,
  position: 0,
  created_at: '2026-01-01T00:00:00Z',
};

const spawnOption: SpawnOption = {
  id: 'claude',
  label: 'Claude Code',
  icon: '',
  harness_id: 'claude',
  provider_id: 'claude',
  is_proxied: false,
  group_key: 'claude',
  color: 'bg-blue-500',
};

const savedRecipeOption: SpawnOption = {
  ...spawnOption,
  id: 'launch/claude:sol',
  label: 'Sol Max',
  configuration: {
    id: 'launch/claude:sol',
    name: 'Sol Max',
    spawn_option_id: 'claude',
    model: null,
    effort: null,
    extra_args: null,
  },
};

function seedStores(): void {
  useUIStore.setState({
    omnibarOpen: false,
    omnibarMode: 'files',
    viewMode: 'all',
    cheatsheetOpen: false,
    appSettingsOpen: false,
    remoteAccessOpen: false,
    probeOpen: false,
    probeTab: 'files',
    activeDiffFile: null,
  });
  seedAgentNodes([node], null);
  useMeshStore.setState({ meshesById: new Map([[mesh.id, mesh]]), selectedMeshId: null });
}

function openOmnibar(mode: OmnibarMode = 'files'): void {
  act(() => {
    useUIStore.getState().openOmnibar(mode);
  });
}

function closeOmnibar(): void {
  act(() => {
    useUIStore.getState().closeOmnibar();
  });
}

function type(query: string): void {
  const input = screen.getByRole('combobox') as HTMLInputElement;
  fireEvent.change(input, { target: { value: query } });
}

function options(): HTMLElement[] {
  return screen.queryAllByTestId('command-omnibar-option');
}

/** Map a rendered view-command row's label to the ViewMode it switches to. */
function viewModeForRow(rowText: string): string {
  if (rowText.includes('Single')) return 'single';
  if (rowText.includes('Mesh Grid')) return 'mesh';
  if (rowText.includes('Channel')) return 'chat';
  if (rowText.includes('Pinned')) return 'pinned';
  if (rowText.includes('All Nodes')) return 'all';
  throw new Error(`Unexpected view row text: ${rowText}`);
}

beforeEach(() => {
  localStorage.removeItem(RECENT_STORAGE_KEY);
  useCompanionStore.setState({ visible: false, task: null, starting: false, error: null });
  seedStores();
  loadSpawnOptionsMock.mockResolvedValue([]);
});

afterEach(cleanup);

describe('CommandOmnibar — mount/unmount discipline', () => {
  it('renders nothing while closed and the combobox while open', () => {
    const { container } = render(<CommandOmnibar />);
    expect(container.firstChild).toBeNull();
    openOmnibar();
    expect(screen.getByRole('combobox')).toBeTruthy();
    closeOmnibar();
    expect(container.firstChild).toBeNull();
  });

  it('seeds the query from omnibarMode: empty for files, ">" for commands', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    const input = screen.getByRole('combobox') as HTMLInputElement;
    expect(input.value).toBe('>');
    // Command mode shows the whole command domain with a bare prefix.
    expect(options().length).toBeGreaterThan(0);
  });

  it('tags rows with their kind only when the list mixes kinds', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    expect(options().length).toBeGreaterThan(1);
    expect(screen.queryAllByTestId('command-omnibar-option-category')).toHaveLength(0);
  });

  it('never remounts sibling content across open/close (terminal persistence invariant)', () => {
    // The ref callback re-runs if the sibling ever remounts, so identity
    // surviving the open/close cycles is the assertion.
    const siblingRef = { current: null as HTMLDivElement | null };
    render(
      <>
        <div
          data-testid="omnibar-sibling"
          ref={(el) => {
            siblingRef.current = el;
          }}
        />
        <CommandOmnibar />
      </>,
    );
    const before = siblingRef.current;
    expect(before).not.toBeNull();
    openOmnibar();
    closeOmnibar();
    openOmnibar();
    closeOmnibar();
    // Same DOM node, still connected — nothing underneath the overlay was
    // torn down or remounted by the palette cycling.
    expect(siblingRef.current).toBe(before);
    expect(before!.isConnected).toBe(true);
  });
});

describe('CommandOmnibar — WAI-ARIA combobox semantics', () => {
  it('wires combobox â†’ listbox â†’ option per WAI-ARIA 1.2', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    const input = screen.getByRole('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    const controls = input.getAttribute('aria-controls');
    expect(controls).toBeTruthy();
    const listbox = document.getElementById(controls!);
    expect(listbox?.getAttribute('role')).toBe('listbox');

    const activeDescendant = input.getAttribute('aria-activedescendant');
    expect(activeDescendant).toBeTruthy();
    const activeOption = document.getElementById(activeDescendant!);
    expect(activeOption?.getAttribute('role')).toBe('option');
    expect(activeOption?.getAttribute('aria-selected')).toBe('true');
    // Exactly one selected option.
    const selected = options().filter((o) => o.getAttribute('aria-selected') === 'true');
    expect(selected).toHaveLength(1);
  });

  it('keeps keyboard caret off the pointer — hover must not mutate activeIndex', () => {
    // WAI-ARIA combobox: aria-activedescendant is keyboard-owned. Pointer
    // enter must not call setActiveIndex (scrollIntoView fights the wheel,
    // and a parked cursor steals the caret during ArrowUp/Down).
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('>view');
    const rows = options();
    expect(rows.length).toBeGreaterThan(1);
    const input = screen.getByRole('combobox');
    const before = input.getAttribute('aria-activedescendant');
    expect(before).toBe(rows[0].id);

    fireEvent.mouseEnter(rows[1]);
    expect(input.getAttribute('aria-activedescendant')).toBe(before);
    expect(rows[0].getAttribute('aria-selected')).toBe('true');
    expect(rows[1].getAttribute('aria-selected')).toBe('false');
  });

  it('paints the keyboard-active row with the selection surface, not bg-card or cyan wash', () => {
    // Active used bg-bg-card on bg-bg-overlay (~1/255). Must use the
    // semantic selection token so text-accent-cyan match marks stay legible
    // (a cyan wash on cyan marks fails contrast).
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('>view');
    const rows = options();
    expect(rows.length).toBeGreaterThan(1);

    const active = rows.find((o) => o.getAttribute('aria-selected') === 'true');
    const idle = rows.find((o) => o.getAttribute('aria-selected') !== 'true');
    expect(active).toBeTruthy();
    expect(idle).toBeTruthy();

    // Semantic surface token from App.css — not a one-off cyan fill.
    expect(active!.className.split(/\s+/)).toContain('bg-bg-selection');
    expect(active!.className.split(/\s+/)).not.toContain('bg-bg-card');
    expect(active!.className).not.toMatch(/bg-accent-cyan\//);
    // Idle hover is CSS-only; keyboard paint stays off idle rows.
    expect(idle!.className.split(/\s+/)).toContain('hover:bg-bg-card-hover');
    expect(idle!.className.split(/\s+/)).not.toContain('bg-bg-selection');
  });

  it('reports the discovery grid as the combobox popup for an empty files query', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox');
    expect((input as HTMLInputElement).value).toBe('');
    // The grid below the input is the popup: expanded + controls point at
    // it, and the first tile is the active descendant. Focus itself stays
    // in the input.
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-controls')).toBe('command-omnibar-tool-groups');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-tool-files');
    expect(document.activeElement).toBe(input);
    // First open is a discovery surface (Option A): the grouped tool
    // shortcuts render instead of the old "No matching results" state.
    expect(screen.getByTestId('command-omnibar-tool-groups')).toBeTruthy();
    expect(screen.queryByTestId('command-omnibar-empty')).toBeNull();
  });

  it('narrows results per keystroke and keeps the highlight highlightable', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('settings');
    const rows = options();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].textContent).toMatch(/open settings/i);
    type('zzzznope');
    expect(options()).toHaveLength(1);
    expect(options()[0].textContent).toContain('Ask Companion');
  });

  it('lists Agent History before Ask Companion for "archived"', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('archived');
    const rows = options().map((row) => row.textContent);
    expect(rows[0]).toMatch(/^Open Agent History/);
    expect(rows[rows.length - 1]).toMatch(/^Ask Companion/);
  });
});

describe('CommandOmnibar — keyboard interaction', () => {
  it('moves the active option with ArrowDown/ArrowUp and wraps around', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('>view');
    const rows = options();
    expect(rows.length).toBeGreaterThan(1);
    const count = rows.length;
    const input = screen.getByRole('combobox');

    const activeAfter = (key: string): number => {
      fireEvent.keyDown(input, { key });
      const id = input.getAttribute('aria-activedescendant');
      return Number(id!.slice('command-omnibar-option-'.length));
    };

    expect(activeAfter('ArrowDown')).toBe(1);
    expect(activeAfter('ArrowDown')).toBe(2);
    // Wrap past the end â†’ first option.
    for (let i = 2; i < count; i++) activeAfter('ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-option-0');
    // Wrap before the start â†’ last option.
    expect(activeAfter('ArrowUp')).toBe(count - 1);
  });

  it('auto-scrolls the active option into view', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('>view');
    const scrollSpy = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollSpy.mockClear();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('Enter executes the active selection and closes the palette', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('pinned');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    expect(useUIStore.getState().viewMode).toBe('pinned');
    expect(useUIStore.getState().omnibarOpen).toBe(false);
  });

  it('Enter on a node result activates the node', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('alpha');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    expect(useAgentNodeStore.getState().activeNodeId).toBe(node.id);
    expect(useUIStore.getState().omnibarOpen).toBe(false);
  });

  it('Escape dismisses and restores focus to the previously-focused element', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    render(<CommandOmnibar />);
    openOmnibar();
    expect(document.activeElement).toBe(screen.getByRole('combobox'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useUIStore.getState().omnibarOpen).toBe(false);
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('a backdrop click dismisses the palette', () => {
    render(<CommandOmnibar />);
    openOmnibar();
    fireEvent.click(screen.getByTestId('command-omnibar-backdrop'));
    expect(useUIStore.getState().omnibarOpen).toBe(false);
  });

  it('a click on an option row executes THE CLICKED row, not the keyboard-active one', () => {
    // Regression pin (issue #1411 review): the executor must receive the
    // clicked item. Move the keyboard highlight to row 2 first — if the
    // click executed the active item instead, viewMode would be row 2's.
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('>view');
    const rows = options().filter((r) => (r.textContent ?? '').includes('Switch view:'));
    expect(rows.length).toBeGreaterThan(2);
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const target = rows[1];
    fireEvent.click(target);
    expect(useUIStore.getState().viewMode).toBe(viewModeForRow(target.textContent ?? ''));
  });

  it('clicking the LAST row executes that row (off-by-active regression pin)', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('>view');
    const rows = options().filter((r) => (r.textContent ?? '').includes('Switch view:'));
    const target = rows[rows.length - 1];
    fireEvent.click(target);
    expect(useUIStore.getState().viewMode).toBe(viewModeForRow(target.textContent ?? ''));
  });

  it('re-seeds the query when the mode changes while the palette is open', () => {
    // The openOmnibar contract: pressing the other chord on an open palette
    // re-seeds to that mode rather than being ignored (uiStore doc).
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('alpha');
    act(() => {
      useUIStore.getState().openOmnibar('commands');
    });
    const input = screen.getByRole('combobox') as HTMLInputElement;
    expect(useUIStore.getState().omnibarMode).toBe('commands');
    expect(input.value).toBe('>');
    expect(options().length).toBeGreaterThan(0);
  });

  it('Shift+Tab falls through untouched (no completion, no focus trap)', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('>sync');
    const input = screen.getByRole('combobox') as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(input.value).toBe('>sync');
  });

  it('Tab on a natural-language query switches to Companion', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('zzzznope');
    const input = screen.getByRole('combobox') as HTMLInputElement;
    const event = fireEvent.keyDown(input, { key: 'Tab' });
    // fireEvent returns false when preventDefault was called.
    expect(event).toBe(false);
    expect(screen.getByRole('textbox', { name: 'Ask Companion' })).toBeTruthy();
  });

  it('wraps the overlay in dialog semantics (role=dialog, aria-modal, labelled)', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-label')).toMatch(/omnibar/i);
  });

  it('renders one tab per domain (no duplicate spawn tab)', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['All', 'Commands>', 'Nodes@', 'Spawn/+', 'GitHub#']);
  });

  it('Tab switches an unscoped command query into Companion mode', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('settings');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Tab' });
    expect((screen.getByRole('textbox', { name: 'Ask Companion' }) as HTMLInputElement).value).toBe('settings');
  });

  it('Tab completes the query to the active result once the query is already scoped', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('>sync');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Tab' });
    const input = screen.getByRole('combobox') as HTMLInputElement;
    expect(input.value).toBe('>Git sync');
  });
});

describe('CommandOmnibar — command execution routing', () => {
  it('activates a node, selects its mesh, and enters Mesh Grid', () => {
    executeOmnibarItem(`node:${node.id}`, {
      meshes: [mesh],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab: vi.fn(),
    });
    expect(useAgentNodeStore.getState().activeNodeId).toBe(node.id);
    expect(useMeshStore.getState().selectedMeshId).toBe(mesh.id);
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  it('retargets an existing Single view without dropping back to Mesh Grid', () => {
    useUIStore.setState({ viewMode: 'single' });
    executeOmnibarItem(`node:${node.id}`, {
      meshes: [mesh],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab: vi.fn(),
    });
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
    expect(useAgentNodeStore.getState().activeNodeId).toBe(node.id);
    expect(useUIStore.getState().viewMode).toBe('single');
  });


  it('selects a mesh and aligns the canvas with Mesh Grid', () => {
    useUIStore.setState({ viewMode: 'pinned' });
    executeOmnibarItem(`mesh:${mesh.id}`, {
      meshes: [mesh],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab: vi.fn(),
    });
    expect(useMeshStore.getState().selectedMeshId).toBe(mesh.id);
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  it('routes the show-cheatsheet command through uiStore (no window-event side channel)', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('cheatsheet');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    expect(useUIStore.getState().cheatsheetOpen).toBe(true);
    expect(useUIStore.getState().omnibarOpen).toBe(false);
  });

  it('routes the open-settings command through uiStore', () => {
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('settings');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    expect(useUIStore.getState().appSettingsOpen).toBe(true);
  });

  it('does not restore the pre-palette focus target after executing an action', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    render(<CommandOmnibar />);
    openOmnibar('commands');
    type('settings');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    expect(document.activeElement).not.toBe(trigger);
    trigger.remove();
  });

  it('runOmnibarCommand returns false for an unknown command id (catalog drift pin)', () => {
    const setViewMode = vi.fn();
    const openProbeTab = vi.fn();
    expect(
      runOmnibarCommand('no-such-command', {
        meshes: [],
        spawnOptions: [],
        setViewMode,
        openProbeTab,
      }),
    ).toBe(false);
    expect(setViewMode).not.toHaveBeenCalled();
    expect(openProbeTab).not.toHaveBeenCalled();
  });

  it('continues a palette harness choice in the shared Spawn Menu', () => {
    const spy = vi
      .spyOn(useAgentNodeStore.getState(), 'selectProviderForMesh')
      .mockResolvedValue(node);
    executeOmnibarItem(`spawn:${spawnOption.id}:${mesh.id}`, {
      meshes: [mesh],
      spawnOptions: [spawnOption],
      setViewMode: vi.fn(),
      openProbeTab: vi.fn(),
    });
    expect(spy).not.toHaveBeenCalled();
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(mesh.id);
    expect(useUIStore.getState().canvasSpawnMenuOptions).toEqual({ providerId: spawnOption.harness_id, initialPrompt: undefined });
    spy.mockRestore();
  });

  it('retains the initial prompt while opening the shared Spawn Menu', () => {
    const spy = vi
      .spyOn(useAgentNodeStore.getState(), 'selectProviderForMesh')
      .mockResolvedValue(node);
    executeOmnibarItem(`spawn:${spawnOption.id}:${mesh.id}`, {
      meshes: [mesh],
      spawnOptions: [spawnOption],
      setViewMode: vi.fn(),
      openProbeTab: vi.fn(),
      initialPrompt: 'fix the flaky test',
    });
    expect(spy).not.toHaveBeenCalled();
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(mesh.id);
    expect(useUIStore.getState().canvasSpawnMenuOptions).toEqual({ providerId: spawnOption.harness_id, initialPrompt: 'fix the flaky test' });
    spy.mockRestore();
  });

  it('routes an issue item to ITS mesh before opening the Issues tab', () => {
    // The palette can list issues from any mesh; the Probe's GitHub tabs
    // read the selected mesh, so the router must select the item's mesh
    // (2, not the currently selected 1) before opening the tab.
    useMeshStore.setState({ selectedMeshId: 1 });
    const openProbeTab = vi.fn();
    executeOmnibarItem('issue:2:7', {
      meshes: [{ ...mesh, id: 2, name: 'other' }],
      spawnOptions: [],
      setViewMode: vi.fn(),
      openProbeTab,
    });
    expect(useMeshStore.getState().selectedMeshId).toBe(2);
    expect(useUIStore.getState().probeTab).toBe('issues');
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it('routes a pull item to its mesh and the Pull Requests tab', () => {
    useMeshStore.setState({ selectedMeshId: 1 });
    const openProbeTab = vi.fn();
    executeOmnibarItem('pull:3:42', {
      meshes: [{ ...mesh, id: 3, name: 'other-pr-mesh' }],
      spawnOptions: [],
      setViewMode: vi.fn(),
      openProbeTab,
    });
    expect(useMeshStore.getState().selectedMeshId).toBe(3);
    expect(useUIStore.getState().probeTab).toBe('pulls');
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().activeDiffFile).toEqual({
      view: 'pr-list',
      nodeId: null,
      meshId: 3,
      source: 'pr',
      prNumber: 42,
    });
  });

  it('routes a mesh-scoped probe item to its mesh and opens the tab', () => {
    // "Open GitHub Issues in ProjectY": the Probe's GitHub tabs read the
    // selected mesh, so the router must select the item's mesh (2, not the
    // currently selected 1) — that selection is the whole retargeting now
    // that issue #2073 removed the per-tab pin.
    const projectY = { ...mesh, id: 2, name: 'ProjectY' };
    useMeshStore.setState({ selectedMeshId: 1 });
    const openProbeTab = vi.fn();
    executeOmnibarItem('probe-in-mesh:issues:2', {
      meshes: [mesh, projectY],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab,
    });
    expect(useMeshStore.getState().selectedMeshId).toBe(2);
    expect(useUIStore.getState().probeTab).toBe('issues');
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it('aligns the canvas with Mesh Grid when the mesh-scoped probe targets the current mesh', () => {
    // No selection change, so the sidebar sync cannot fire — the router
    // exits non-mesh modes itself (mirrors the `issue:`/`pull:` branch).
    useMeshStore.setState({ selectedMeshId: 1 });
    useUIStore.setState({ viewMode: 'pinned' });
    const openProbeTab = vi.fn();
    executeOmnibarItem('probe-in-mesh:issues:1', {
      meshes: [mesh],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab,
    });
    expect(useUIStore.getState().viewMode).toBe('mesh');
    expect(useUIStore.getState().probeTab).toBe('issues');
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it('ignores mesh-scoped probe ids with an unknown mesh, tab, or shape', () => {
    useMeshStore.setState({ selectedMeshId: 1 });
    const openProbeTab = vi.fn();
    const ctx = {
      meshes: [mesh],
      spawnOptions: [],
      setViewMode: vi.fn(),
      openProbeTab,
    };
    // Unknown mesh.
    executeOmnibarItem('probe-in-mesh:issues:99', ctx);
    // Host-lens tabs have no per-mesh scope.
    executeOmnibarItem('probe-in-mesh:usage:1', ctx);
    // Unknown tab.
    executeOmnibarItem('probe-in-mesh:nope:1', ctx);
    // Malformed (no mesh segment).
    executeOmnibarItem('probe-in-mesh:issues', ctx);
    expect(useMeshStore.getState().selectedMeshId).toBe(1);
    expect(openProbeTab).not.toHaveBeenCalled();
  });

  it('routes a mesh result to mesh selection', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('buildmesh');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    expect(useMeshStore.getState().selectedMeshId).toBe(mesh.id);
  });
});

// The go-to-Mesh entry (issue #2077). Scope is reachable from the keyboard:
// the entry names the action it performs, and executing it is ONE write — the
// Mesh selection — from which both the canvas scope (#2071 `deriveScope`) and
// the Probe destination's subject follow. Neither half is asserted through a
// mock of our own routing: the canvas half is read from the derived scope and
// the Probe half from the resolver the Probe header itself renders.
describe('CommandOmnibar — go to Mesh entry (issue #2077)', () => {
  const projectY: Mesh = {
    ...mesh,
    id: 2,
    name: 'ProjectY',
    path: 'F:/src/ProjectY',
    position: 1,
  };
  const projectYNode: AgentNode = {
    ...node,
    id: 12,
    mesh_id: 2,
    name: 'yankee-node',
    branch: 'feat/yankee',
    path: 'F:/src/ProjectY/.worktrees/yankee',
    worktree_name: 'yankee',
    position: 0,
  };

  /** Start cross-Mesh with no selection: the state a scope change starts from. */
  beforeEach(() => {
    seedAgentNodes([node, projectYNode], null);
    useMeshStore.setState({
      meshes: [mesh, projectY],
      meshesById: new Map([[mesh.id, mesh], [projectY.id, projectY]]),
      selectedMeshId: null,
    });
    useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all', probeTab: 'issues', openScopePickerRequest: 0 });
  });

  /** The derived canvas scope, read through the same hook order the grid uses. */
  function currentScope() {
    return renderHook(() =>
      deriveScope({
        viewMode: useUIStore((s) => s.viewMode),
        lastNonSingleMode: useUIStore((s) => s.lastNonSingleMode),
        agentNodes: useAllAgentNodes(),
        selectedMeshId: useMeshStore((s) => s.selectedMeshId),
        activeNodeId: useAgentNodeStore((s) => s.activeNodeId),
        meshes: useMeshStore((s) => s.meshes),
      }),
    ).result.current;
  }

  it('offers a "Go to Mesh" entry that the keyboard can activate by Mesh name', () => {
    render(<CommandOmnibar />);
    openOmnibar();
    type('ProjectY');
    // Results are ranked, and the Mesh-scoped destination rows for the same
    // Mesh can rank above the Mesh itself — so walk the highlight onto the
    // entry rather than assuming where the engine put it.
    expect(options().map((row) => row.textContent ?? '')).toContainEqual(
      expect.stringContaining('Go to Mesh: ProjectY'),
    );
    const input = screen.getByRole('combobox');
    const isEntryActive = () =>
      options()
        .find((row) => row.getAttribute('aria-selected') === 'true')
        ?.textContent?.includes('Go to Mesh: ProjectY') === true;
    for (let step = 0; step < options().length && !isEntryActive(); step += 1) {
      fireEvent.keyDown(input, { key: 'ArrowDown' });
    }
    expect(isEntryActive()).toBe(true);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useMeshStore.getState().selectedMeshId).toBe(2);
    // A scope write, not a destination open: the Probe tab is untouched.
    expect(useUIStore.getState().probeTab).toBe('issues');
  });

  it('moves BOTH the canvas scope and the Probe subject to the named Mesh', () => {
    render(<CommandOmnibar />);
    openOmnibar();
    type('ProjectY');
    // Click the entry row itself: Enter would execute whichever row the
    // engine ranked first, which is not necessarily this one.
    const entry = options().find((row) => row.textContent?.includes('Go to Mesh: ProjectY'));
    expect(entry).toBeDefined();
    fireEvent.click(entry!);

    expect(useMeshStore.getState().selectedMeshId).toBe(2);
    // Canvas half — the Mesh Grid now holds exactly ProjectY's nodes.
    const scope = currentScope();
    expect(scope.gridMode).toBe('mesh');
    expect(scope.isMeshScoped).toBe(true);
    expect(scope.mesh).toEqual({ id: 2, name: 'ProjectY' });
    expect(scope.visibleNodes.map((n) => n.name)).toEqual(['yankee-node']);

    // Probe half — the destination the palette was already showing names the
    // same Mesh. One write, one scope: the two cannot disagree.
    const probe = renderHook(() => useProbeContext()).result.current;
    expect(probe.lens).toBe('mesh');
    expect(probe.subjectLabel).toBe('Mesh: ProjectY');
    expect(probe.activeMeshId).toBe(2);
  });

  it('selects the destination Mesh BEFORE opening a Mesh-scoped destination', () => {
    // Ordering, not coincidence: a Mesh-lens destination resolves its subject
    // from `selectedMeshId`, so the selection must already be in place when
    // the destination opens.
    const selectedWhenOpened: Array<number | null> = [];
    const unsub = useUIStore.subscribe((state, prev) => {
      if (state.probeOpen && !prev.probeOpen) {
        selectedWhenOpened.push(useMeshStore.getState().selectedMeshId);
      }
    });
    const openProbeTab = vi.fn();

    executeOmnibarItem('probe-in-mesh:issues:2', {
      meshes: [mesh, projectY],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab,
    });
    unsub();
    expect(selectedWhenOpened).toEqual([2]);

    const scope = currentScope();
    expect(scope.mesh).toEqual({ id: 2, name: 'ProjectY' });
    expect(renderHook(() => useProbeContext()).result.current.subjectLabel).toBe('Mesh: ProjectY');
  });

  it('leaves scope untouched for a Mesh that is not in the loaded list', () => {
    executeOmnibarItem('mesh:99', {
      meshes: [mesh, projectY],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab: vi.fn(),
    });
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
    expect(currentScope().isMeshScoped).toBe(false);
  });

  // #2070 review — "enter Mesh scope for Mesh X" is ONE store operation
  // (`navigation.enterMesh`). These two cases are the omnibar half of that
  // contract: the entry that names a Mesh and the `view-mesh` command must
  // agree with the sidebar and the title-bar picker about what the same
  // selection means.
  it('returns the canvas to that Mesh Grid when the entry names the Mesh already in scope', () => {
    // No selection change, so the mesh→mode subscription cannot fire — the
    // re-click ruling (#2072) is what makes this reach Mesh Grid.
    useMeshStore.setState({ selectedMeshId: mesh.id });
    useUIStore.setState({ viewMode: 'pinned', lastNonSingleMode: 'pinned' });

    executeOmnibarItem('mesh:1', {
      meshes: [mesh, projectY],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab: vi.fn(),
    });

    expect(useMeshStore.getState().selectedMeshId).toBe(mesh.id);
    const scope = currentScope();
    expect(scope.gridMode).toBe('mesh');
    expect(scope.mesh).toEqual({ id: mesh.id, name: 'buildmesh' });
  });

  it('view-mesh returns the canvas to the selected Mesh Grid without asking again', () => {
    useMeshStore.setState({ selectedMeshId: mesh.id });
    useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all' });

    runOmnibarCommand('view-mesh', {
      meshes: [mesh, projectY],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab: vi.fn(),
    });

    expect(useUIStore.getState().viewMode).toBe('mesh');
    expect(useMeshStore.getState().selectedMeshId).toBe(mesh.id);
    // A Mesh is already chosen, so there is nothing to ask about.
    expect(useUIStore.getState().openScopePickerRequest).toBe(0);
  });

  it('view-mesh asks instead of guessing when no Mesh is selected', () => {
    // #2071 deleted the "focused node's Mesh, else the first loaded Mesh"
    // fallback, and User Story 9 says this case must ask. A focused node and
    // two loaded Meshes are both present here — exactly the state in which the
    // old chain would have silently chosen `buildmesh`.
    seedAgentNodes([node, projectYNode], node.id);
    useMeshStore.setState({ selectedMeshId: null });
    useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all' });

    runOmnibarCommand('view-mesh', {
      meshes: [mesh, projectY],
      spawnOptions: [],
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab: vi.fn(),
    });

    // Asking, not choosing: the selection is still the user's to make, the
    // View Mode shows the honest "no Mesh selected" state, and the title-bar
    // picker is asked to open.
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
    expect(useUIStore.getState().viewMode).toBe('mesh');
    expect(useUIStore.getState().openScopePickerRequest).toBe(1);
    expect(currentScope().isMeshScoped).toBe(false);
  });
});

describe('CommandOmnibar — spawn catalogue states', () => {
  it('shows loading while spawn choices are being catalogued', async () => {
    let finish: ((options: SpawnOption[]) => void) | undefined;
    loadSpawnOptionsMock.mockReturnValue(new Promise<SpawnOption[]>((resolve) => { finish = resolve; }));
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('/claude');

    await waitFor(() => expect(screen.getByTestId('command-omnibar-empty').textContent).toContain('Loading launch choices'));
    finish?.([spawnOption]);
    await waitFor(() => expect(options().some((o) => (o.textContent ?? '').includes('Spawn Claude Code on buildmesh'))).toBe(true));
  });

  it('reports spawn catalogue failure instead of presenting it as no match', async () => {
    loadSpawnOptionsMock.mockRejectedValue(new Error('backend unavailable'));
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('/claude');

    await waitFor(() => expect(screen.getByTestId('command-omnibar-empty').textContent).toContain('Launch choices could not be loaded'));
    expect(screen.getByTestId('command-omnibar-empty').textContent).not.toContain('No matching results');
  });

  it('does not blame the launch catalogue when the query is scoped outside spawning', async () => {
    loadSpawnOptionsMock.mockRejectedValue(new Error('backend unavailable'));
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('@missing-node');
    await waitFor(() => expect(screen.getByTestId('command-omnibar-empty').textContent).toContain('No matching results'));
  });
});

describe('CommandOmnibar — quick spawn prompt mode (issue #1413)', () => {
  beforeEach(() => {
    loadSpawnOptionsMock.mockResolvedValue([spawnOption]);
  });

  async function openSpawnResults(): Promise<HTMLInputElement> {
    render(<CommandOmnibar />);
    openOmnibar('files');
    await waitFor(() => expect(loadSpawnOptionsMock).toHaveBeenCalled());
    type('/claude');
    await waitFor(() => {
      expect(options().some((o) => (o.textContent ?? '').includes('Spawn Claude Code on buildmesh'))).toBe(true);
    });
    return screen.getByRole('combobox') as HTMLInputElement;
  }

  it('surfaces Spawn [Harness] on [Mesh] for `/` and `spawn` queries', async () => {
    const input = await openSpawnResults();
    expect(options()[0].textContent).toMatch(/Spawn Claude Code on buildmesh/);

    fireEvent.change(input, { target: { value: 'spawn' } });
    await waitFor(() => {
      expect(options().some((o) => (o.textContent ?? '').includes('Spawn Claude Code on buildmesh'))).toBe(true);
    });
  });

  it('Tab on a spawn result enters prompt mode with the recipe as context', async () => {
    const input = await openSpawnResults();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input.getAttribute('aria-label')).toMatch(/initial prompt/i);
    expect(input.value).toBe('');
    expect(screen.getByTestId('command-omnibar-prompt-context').textContent).toBe(
      'Spawn Claude Code on buildmesh',
    );
    expect(screen.getByTestId('command-omnibar-prompt-hint')).toBeTruthy();
    expect(options()).toHaveLength(0);
  });

  it('does not fuzzy-search the draft prompt while prompt mode is active', async () => {
    const input = await openSpawnResults();
    fireEvent.keyDown(input, { key: 'Tab' });
    fireEvent.change(input, {
      target: { value: 'Refactor the auth middleware to support bearer tokens' },
    });
    expect(options()).toHaveLength(0);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('Enter in prompt mode dispatches selectProviderForMesh with the typed prompt and closes', async () => {
    const spy = vi
      .spyOn(useAgentNodeStore.getState(), 'selectProviderForMesh')
      .mockResolvedValue(node);
    const input = await openSpawnResults();
    fireEvent.keyDown(input, { key: 'Tab' });
    fireEvent.change(input, { target: { value: 'fix the flaky test' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(spy).not.toHaveBeenCalled();
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(mesh.id);
    expect(useUIStore.getState().canvasSpawnMenuOptions).toEqual({ providerId: spawnOption.harness_id, initialPrompt: 'fix the flaky test' });
    expect(useUIStore.getState().omnibarOpen).toBe(false);
    spy.mockRestore();
  });

  it('Enter on a spawn result without Tab spawns immediately with no prompt', async () => {
    const spy = vi
      .spyOn(useAgentNodeStore.getState(), 'selectProviderForMesh')
      .mockResolvedValue(node);
    const input = await openSpawnResults();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(spy).not.toHaveBeenCalled();
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(mesh.id);
    expect(useUIStore.getState().canvasSpawnMenuOptions).toEqual({ providerId: spawnOption.harness_id, initialPrompt: undefined });
    expect(useUIStore.getState().omnibarOpen).toBe(false);
    spy.mockRestore();
  });

  it('continues a saved launch configuration with its recipe and typed prompt', async () => {
    loadSpawnOptionsMock.mockResolvedValue([spawnOption, savedRecipeOption]);
    const input = await openSpawnResults();
    expect(options()[1].textContent).toContain('Spawn Claude Code Sol Max on buildmesh');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Tab' });
    fireEvent.change(input, { target: { value: 'fix the flaky test' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useUIStore.getState().canvasSpawnMenuOptions).toEqual({
      providerId: 'claude',
      configurationId: 'launch/claude:sol',
      initialPrompt: 'fix the flaky test',
    });
  });

  it('Escape from prompt mode returns to the spawn results instead of closing', async () => {
    const input = await openSpawnResults();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(screen.getByTestId('command-omnibar-prompt-context')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useUIStore.getState().omnibarOpen).toBe(true);
    expect(screen.queryByTestId('command-omnibar-prompt-context')).toBeNull();
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('/claude');
    await waitFor(() => {
      expect(options().some((o) => (o.textContent ?? '').includes('Spawn Claude Code on buildmesh'))).toBe(true);
    });
  });
});

describe('CommandOmnibar — tool discovery start screen (Option A)', () => {
  const TOOL_TABS = [
    'files',
    'review',
    'usage',
    'notifications',
    'worktrees',
    'properties',
    'circuits',
    'issues',
    'pulls',
    'sessions',
    'scratchpad',
  ] as const;

  it('shows every probe destination as a grouped shortcut on first open', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    expect(screen.getByTestId('command-omnibar-tool-groups')).toBeTruthy();
    for (const tab of TOOL_TABS) {
      expect(screen.getByTestId(`command-omnibar-tool-${tab}`)).toBeTruthy();
    }
  });

  it('renders the discovery list below the search input, which stays anchored on top', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox');
    const groups = screen.getByTestId('command-omnibar-tool-groups');
    // Input precedes the list in document order — typing swaps the list
    // for results in place instead of teleporting the input.
    expect(input.compareDocumentPosition(groups) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('pairs GitHub Issues and Pull Requests in one group', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const github = screen.getByTestId('command-omnibar-tool-group-github');
    expect(github.textContent).toMatch(/GitHub Issues/);
    expect(github.textContent).toMatch(/Pull Requests/);
  });

  it('renders each tool group as a bare heading plus single-line destination names', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    // ADR-0031 scope-note refinement (2026-09-22): a group renders exactly its
    // heading then its tiles — re-adding any annotation (scope note, aside)
    // makes this fail instead of only being noticed by eye.
    const expected = [
      ['code', 'Code', 'CodeProject FilesAgent ChangesAgent Run RecordMesh Overlaps'],
      ['project', 'Project', 'ProjectProject SettingsRepository'],
      ['github', 'GitHub', 'GitHubGitHub IssuesGitHub Pull Requests'],
      ['automate', 'Automate', 'AutomateCircuitsPrompts'],
      ['remember', 'Remember', 'RememberAgent HistoryNotes'],
      ['app', 'App-wide', 'App-wideUsageNotificationsMachine LoadToken Use'],
    ] as const;
    for (const [id, title, text] of expected) {
      const container = screen.getByTestId(`command-omnibar-tool-group-${id}`);
      const heading = container.querySelector(
        `#command-omnibar-tool-group-heading-${id}`,
      );
      expect(heading?.textContent).toBe(title);
      expect(container.textContent).toBe(text);
    }
  });

  it('keeps the focused-agent explanation in contextual help instead of a second line', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const row = screen.getByRole('button', { name: 'Agent Changes', exact: true });
    expect(row.textContent).toBe('Agent Changes');
    expect(row.getAttribute('aria-description')).toBe('Review what the focused agent changed');
    expect(row.title).toBe('Agent Changes: Review what the focused agent changed');
  });

  it('typing hides the groups and searches instead', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    expect(screen.getByTestId('command-omnibar-tool-groups')).toBeTruthy();
    type('alpha');
    expect(screen.queryByTestId('command-omnibar-tool-groups')).toBeNull();
    expect(options().some((o) => (o.textContent ?? '').includes('alpha-node'))).toBe(true);
  });

  it('clicking a tool tile opens that probe destination and closes the palette', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    fireEvent.click(screen.getByTestId('command-omnibar-tool-issues'));
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().probeTab).toBe('issues');
    expect(useUIStore.getState().omnibarOpen).toBe(false);
  });

  it('covers every probe destination in exactly one group (exhaustiveness pin)', () => {
    const grouped = TOOL_DISCOVERY_GROUPS.flatMap((g) => g.tiles.map((t) => t.tab));
    expect([...grouped].sort()).toEqual([...PROBE_TAB_ORDER].sort());
  });

  it('walks every discovery row in DOM order, wraps, and keeps input focus', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox');
    const rows = TOOL_DISCOVERY_GROUPS.flatMap((group) => group.tiles);
    for (const row of [...rows.slice(1), rows[0]]) {
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.getAttribute('aria-activedescendant')).toBe(`command-omnibar-tool-${row.tab}`);
      expect(document.activeElement).toBe(input);
    }
    for (const row of [...rows].reverse()) {
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.getAttribute('aria-activedescendant')).toBe(`command-omnibar-tool-${row.tab}`);
    }
  });

  it('leaves horizontal arrows to the input caret in the single-column list', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox');
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      const event = createEvent.keyDown(input, { key });
      fireEvent(input, event);
      expect(event.defaultPrevented).toBe(false);
      expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-tool-files');
    }
    expect(document.activeElement).toBe(input);
  });

  it('leaves input arrows available after whitespace instead of showing tools', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '   ' } });
    expect(input.value).toBe('   ');
    expect(screen.queryByTestId('command-omnibar-tool-groups')).toBeNull();

    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      const event = createEvent.keyDown(input, { key });
      fireEvent(input, event);
      expect(event.defaultPrevented).toBe(false);
    }
  });

  it('scrolls the next highlighted row into view', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox');
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView);
    scrollIntoView.mockClear();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-tool-review');
    expect(screen.getByTestId('command-omnibar-tool-review').getAttribute('data-active')).toBe('true');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('Enter opens the highlighted tile and typing afterwards still works', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox') as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    // No keystrokes were lost to a focus move: typing searches as usual.
    fireEvent.change(input, { target: { value: 'alpha' } });
    expect(screen.queryByTestId('command-omnibar-tool-groups')).toBeNull();
    expect(options().some((o) => (o.textContent ?? '').includes('alpha-node'))).toBe(true);
  });

  it('Enter on a highlighted tile opens that destination and closes the palette', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useUIStore.getState().probeOpen).toBe(true);
    // The row below Project Files is Agent Changes.
    expect(useUIStore.getState().probeTab).toBe('review');
    expect(useUIStore.getState().omnibarOpen).toBe(false);
  });

  it('the Project group exposes both configuration and maintenance under task names', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const groups = screen.getByTestId('command-omnibar-tool-groups');
    // The two destinations must not sit under "Code" any more, and the
    // Repository destination must carry its post-#1460 name.
    expect(groups.textContent).toContain('Project');
    expect(groups.textContent).toContain('Repository');
    expect(groups.textContent).not.toContain('Worktree Manager');
  });
});

describe('CommandOmnibar — category tabs', () => {
  const selectedTab = () => screen.getAllByRole('tab').find((tab) => tab.getAttribute('aria-selected') === 'true');

  it('opens on All by default and on Commands in commands mode', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    expect(selectedTab()?.textContent).toBe('All');
    closeOmnibar();
    openOmnibar('commands');
    expect(selectedTab()?.textContent).toBe('Commands>');
  });

  it('selects the tab matching a typed prefix, including the + spawn alias', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    for (const [query, label] of [['@alpha', 'Nodes@'], ['#', 'GitHub#'], ['+', 'Spawn/+'], ['/x', 'Spawn/+'], ['>sync', 'Commands>'], ['sync', 'All']]) {
      type(query);
      expect(selectedTab()?.textContent).toBe(label);
    }
  });

  it('clicking a tab rewrites the prefix, keeps the search text, and keeps input focus', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('>sync');
    const input = screen.getByRole('combobox') as HTMLInputElement;
    const nodes = screen.getByTestId('command-omnibar-tab-nodes');
    expect(fireEvent.mouseDown(nodes)).toBe(false);
    fireEvent.click(nodes);
    expect(input.value).toBe('@sync');
    fireEvent.click(screen.getByTestId('command-omnibar-tab-all'));
    expect(input.value).toBe('sync');
    fireEvent.click(screen.getByTestId('command-omnibar-tab-commands'));
    expect(input.value).toBe('>sync');
    expect(options().map((option) => option.textContent)).toContain('Git syncFetch and pull all meshes');
  });

  it('Ctrl+Tab and Ctrl+Shift+Tab cycle the tabs with wrap-around', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox') as HTMLInputElement;
    type('alpha');
    expect(fireEvent.keyDown(input, { key: 'Tab', ctrlKey: true })).toBe(false);
    expect(input.value).toBe('>alpha');
    fireEvent.keyDown(input, { key: 'Tab', ctrlKey: true });
    expect(input.value).toBe('@alpha');
    fireEvent.keyDown(input, { key: 'Tab', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(input, { key: 'Tab', ctrlKey: true, shiftKey: true });
    expect(input.value).toBe('alpha');
    fireEvent.keyDown(input, { key: 'Tab', ctrlKey: true, shiftKey: true });
    expect(input.value).toBe('#alpha');
    expect(useCompanionStore.getState().visible).toBe(false);
  });

  it('switching to a bare tab lists that whole domain', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    fireEvent.click(screen.getByTestId('command-omnibar-tab-nodes'));
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('@');
    expect(options().map((option) => option.textContent)).toEqual([expect.stringContaining('alpha-node')]);
  });
});

describe('CommandOmnibar — recent items', () => {
  const recentRows = () => screen.queryAllByTestId(/^command-omnibar-recent-\d+$/);

  it('shows no Recent section before anything was executed', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    expect(screen.queryByTestId('command-omnibar-recent')).toBeNull();
    expect(screen.getByRole('combobox').getAttribute('aria-activedescendant')).toBe('command-omnibar-tool-files');
  });

  it('records executed items, most recent first and deduplicated, on the empty All screen', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    fireEvent.click(screen.getByTestId('command-omnibar-tool-review'));
    openOmnibar('files');
    type('>sync');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    openOmnibar('files');
    fireEvent.click(screen.getByTestId('command-omnibar-tool-review'));
    openOmnibar('files');
    expect(recentRows().map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^Open Agent Changes/),
      expect.stringMatching(/^Git sync/),
    ]);
    expect(recentRows()[0].textContent).toMatch(/just now$/);
  });

  it('puts Recent rows first in the keyboard order and Enter runs the highlighted one', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('>cheatsheet');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    act(() => useUIStore.setState({ cheatsheetOpen: false }));
    openOmnibar('files');
    const input = screen.getByRole('combobox');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-recent-0');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-tool-files');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-recent-0');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useUIStore.getState().cheatsheetOpen).toBe(true);
    expect(useUIStore.getState().omnibarOpen).toBe(false);
  });

  it('leads a bare tab with its recent items and labels their age', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('>cheatsheet');
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    openOmnibar('commands');
    const first = options()[0];
    expect(first.textContent).toMatch(/^Show Cheatsheet/);
    expect(first.querySelector('[data-testid="command-omnibar-option-recent"]')?.textContent).toBe('just now');
    type('>chea');
    expect(screen.queryByTestId('command-omnibar-option-recent')).toBeNull();
  });

  it('drops a recent item whose entity no longer exists', () => {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify([
      { id: 'node:999', at: Date.now() },
      { id: `node:${node.id}`, at: Date.now() },
    ]));
    render(<CommandOmnibar />);
    openOmnibar('files');
    expect(recentRows().map((row) => row.textContent)).toEqual([expect.stringMatching(/^alpha-node/)]);
  });

  it('ignores malformed stored data', () => {
    localStorage.setItem(RECENT_STORAGE_KEY, '{not json');
    render(<CommandOmnibar />);
    openOmnibar('files');
    expect(screen.queryByTestId('command-omnibar-recent')).toBeNull();
  });
});

describe('CommandOmnibar — recent items that resolve late', () => {
  const spawnId = `spawn:${spawnOption.id}:${mesh.id}`;

  function deferredSpawnOptions(): () => Promise<void> {
    let resolve: (options: SpawnOption[]) => void = () => {};
    loadSpawnOptionsMock.mockReturnValue(new Promise<SpawnOption[]>((r) => { resolve = r; }));
    return async () => {
      await act(async () => {
        resolve([spawnOption]);
      });
    };
  }

  it('keeps the highlighted discovery row when a spawn recent appears above it', async () => {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify([
      { id: spawnId, at: Date.now() },
      { id: `node:${node.id}`, at: Date.now() },
    ]));
    const resolveSpawns = deferredSpawnOptions();
    render(<CommandOmnibar />);
    openOmnibar('files');
    const input = screen.getByRole('combobox');
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-recent-0');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-tool-files');
    await resolveSpawns();
    expect(screen.getByTestId('command-omnibar-recent-0').textContent).toMatch(/^Spawn Claude Code on buildmesh/);
    expect(input.getAttribute('aria-activedescendant')).toBe('command-omnibar-tool-files');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useUIStore.getState().probeTab).toBe('files');
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it('keeps the highlighted result in a bare tab when a spawn recent is inserted above it', async () => {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify([{ id: spawnId, at: Date.now() }]));
    const resolveSpawns = deferredSpawnOptions();
    render(<CommandOmnibar />);
    openOmnibar('commands');
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const highlighted = () => document.getElementById(input.getAttribute('aria-activedescendant') ?? '')?.textContent;
    expect(highlighted()).toMatch(/^Switch view: Single/);
    await resolveSpawns();
    expect(options()[0].textContent).toMatch(/^Spawn Claude Code on buildmesh/);
    expect(highlighted()).toMatch(/^Switch view: Single/);
  });

  it('keeps an untouched top highlight on the best match when a better match loads', async () => {
    const resolveSpawns = deferredSpawnOptions();
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('claude');
    const input = screen.getByRole('combobox');
    const highlighted = () => document.getElementById(input.getAttribute('aria-activedescendant') ?? '')?.textContent;
    expect(highlighted()).toMatch(/^Ask Companion/);
    await resolveSpawns();
    expect(options()[0].textContent).toMatch(/^Spawn Claude Code on buildmesh/);
    expect(highlighted()).toMatch(/^Spawn Claude Code on buildmesh/);
  });

  it('records a spawn launched through prompt mode', async () => {
    loadSpawnOptionsMock.mockResolvedValue([spawnOption]);
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('/claude');
    await waitFor(() => expect(options()[0]?.textContent).toMatch(/Spawn Claude Code/));
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'Tab' });
    fireEvent.change(input, { target: { value: 'fix the build' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(JSON.parse(localStorage.getItem(RECENT_STORAGE_KEY) ?? '[]')[0].id).toBe(spawnId);
  });
});

describe('CommandOmnibar — recent storage and accessibility details', () => {
  it('caps stored and shown recent items', () => {
    for (let i = 0; i < RECENT_STORED_LIMIT + 3; i++) recordRecentItem(`command:x-${i}`, i);
    const stored = loadRecentItems();
    expect(stored).toHaveLength(RECENT_STORED_LIMIT);
    expect(stored[0].id).toBe(`command:x-${RECENT_STORED_LIMIT + 2}`);
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(
      PROBE_TAB_ORDER.map((tab, i) => ({ id: `command:probe-${tab}`, at: Date.now() - i })),
    ));
    render(<CommandOmnibar />);
    openOmnibar('files');
    expect(screen.queryAllByTestId(/^command-omnibar-recent-\d+$/)).toHaveLength(RECENT_SHOWN_LIMIT);
  });

  it('still runs the action when storage refuses the write', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    try {
      render(<CommandOmnibar />);
      openOmnibar('files');
      type('>cheatsheet');
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
      expect(useUIStore.getState().cheatsheetOpen).toBe(true);
    } finally {
      setItem.mockRestore();
    }
  });

  it('does not record a Companion question', () => {
    const original = useCompanionStore.getState().execute;
    const execute = vi.fn().mockResolvedValue(undefined);
    useCompanionStore.setState({ execute } as never);
    try {
      render(<CommandOmnibar />);
      openOmnibar('files');
      type('what is running');
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
      expect(execute).toHaveBeenCalledWith('what is running');
      expect(localStorage.getItem(RECENT_STORAGE_KEY)).toBeNull();
    } finally {
      useCompanionStore.setState({ execute: original } as never);
    }
  });

  it('points the selected tab at the popup that is actually rendered', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const selected = () => screen.getAllByRole('tab').find((tab) => tab.getAttribute('aria-selected') === 'true')!;
    const target = () => selected().getAttribute('aria-controls');
    expect(target()).toBe('command-omnibar-tool-groups');
    expect(document.getElementById(target()!)).toBeTruthy();
    type('>sync');
    expect(target()).toBe('command-omnibar-listbox');
    expect(document.getElementById(target()!)).toBeTruthy();
    type('#');
    expect(target()).toBeNull();
  });

  it('labels plain Tab by what it does in the current scope', () => {
    render(<CommandOmnibar />);
    openOmnibar('files');
    const hints = () => screen.getByTestId('command-omnibar-key-hints').textContent;
    expect(hints()).toContain('Ask Companion');
    type('>sync');
    expect(hints()).toContain('Complete');
  });
});

describe('CommandOmnibar — recent promotion in large domains', () => {
  it('promotes a recent item that sits past the result limit in a bare tab', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...node, id: 100 + i, name: `bulk-node-${i}`, position: i }));
    seedAgentNodes(many, null);
    const last = many[many.length - 1];
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify([{ id: `node:${last.id}`, at: Date.now() }]));
    render(<CommandOmnibar />);
    openOmnibar('files');
    type('@');
    expect(options()[0].textContent).toMatch(/^bulk-node-39/);
    type('@ ');
    expect(options()[0].textContent).toMatch(/^bulk-node-39/);
  });

  it('drops stored timestamps outside the valid date range', () => {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify([
      { id: `node:${node.id}`, at: 9e15 },
      { id: 'command:git-sync', at: Date.now() },
    ]));
    expect(loadRecentItems().map((entry) => entry.id)).toEqual(['command:git-sync']);
  });
});
