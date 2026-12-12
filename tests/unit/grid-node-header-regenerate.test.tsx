/**
 * Issue #1502 — in-place node regeneration + Regenerate action on the Node toolbar.
 *
 * Pins:
 *  - the shared `RegenerateProviderMenu` pins `Current (<label>)` on top;
 *  - `GridNodeHeader` renders an inline Regenerate toolbar button at
 *    wide/xl/medium tiers whose picker includes the current provider;
 *  - at slim/compact the same picker collapses into the kebab overflow menu;
 *  - picking the current provider fires `regenerateAgentNode(nodeId,
 *    currentProviderId)` (idle) or opens the running-node confirm dialog;
 *  - ArrowLeft on a closed submenu trigger is a no-op (never steals the key);
 *  - the shared provider snapshot recovers after a failed fetch once the
 *    list changes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { __resetProviderCachesForTests } from '../../src/lib/tauri';
import { __resetSharedProviderListForTests } from '../../src/hooks/useProviderList';
import { RegenerateProviderMenu } from '../../src/components/Providers/RegenerateProviderMenu';
import type { ProviderInfo } from '../../src/types/generated/ProviderInfo';
import type { SpawnOption } from '../../src/lib/groups';
import { colorClassForProvider } from '../../src/lib/groups';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { __resetHarnessLoginsForTests, publishHarnessLogins } from '../../src/hooks/useHarnessLogins';

// ----- Fake ResizeObserver (mirrors grid-node-header-responsive.test.tsx) -----
type ROCallback = (entries: Array<Pick<ResizeObserverEntry, 'contentRect'>>) => void;
const roCallbacks = new Map<Element, ROCallback>();
class FakeResizeObserver {
  private cb: ROCallback;
  private observed = new Set<Element>();
  constructor(cb: ROCallback) {
    this.cb = cb;
  }
  observe(el: Element) {
    roCallbacks.set(el, this.cb);
    this.observed.add(el);
  }
  unobserve(el: Element) {
    roCallbacks.delete(el);
    this.observed.delete(el);
  }
  disconnect() {
    for (const el of this.observed) roCallbacks.delete(el);
    this.observed.clear();
  }
}
function fireResize(el: Element, width: number) {
  const cb = roCallbacks.get(el);
  if (!cb) throw new Error('No ResizeObserver registered for element');
  act(() => {
    cb([{ contentRect: { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0 } } as unknown as ResizeObserverEntry]);
  });
}

vi.mock('../../src/components/BuildRun/BuildRunDropdown', () => ({
  BuildRunDropdown: () => <span data-testid="build-run">Build</span>,
}));
vi.mock('../../src/hooks/useGitSummary', () => ({
  useGitSummary: () => ({ summary: null, loading: false, error: null, unavailable: false, stale: false, refresh: vi.fn() }),
}));
vi.mock('../../src/hooks/useOpenPr', () => ({
  useOpenPr: () => ({ pr: null, loading: false, refresh: vi.fn() }),
}));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
const { openInFileManagerMock } = vi.hoisted(() => ({
  openInFileManagerMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/tauri')>();
  return { ...actual, openInFileManager: openInFileManagerMock };
});
const { addToastMock } = vi.hoisted(() => ({ addToastMock: vi.fn() }));
vi.mock('../../src/stores/toastStore', () => ({
  addToast: addToastMock,
  dismissToast: vi.fn(),
}));

import { GridNodeHeader } from '../../src/components/AgentNodeView/GridNodeHeader';
import { PROVIDER_LIST_CHANGED_EVENT } from '../../src/lib/streams/providerListStream';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';

const NODE: AgentNode = {
  id: 1,
  mesh_id: 1,
  name: 'agent-1',
  path: '/repo',
  branch: 'main',
  env: 'wsl',
  provider: 'claude',
  status: 'idle',
  use_worktree: false,
  position: 0,
  created_at: new Date(0).toISOString(),
  scratchpad: '',
  sandbox: false,
  is_pinned: false,
};
const MESH: Mesh = {
  id: 1,
  name: 'demo',
  path: '/repo',
  layout: 'single',
  position: 0,
  created_at: new Date(0).toISOString(),
};

function backendProvider(id: string, label: string, extra: Partial<ProviderInfo> = {}): ProviderInfo {
  const [harness_id, provider_id] = id.includes(':') ? (id.split(':') as [string, string]) : [id, null as unknown as string];
  return {
    id,
    label,
    color: '#fff',
    icon: 'x',
    resumable: true,
    harness_id,
    provider_id: id.includes(':') ? provider_id : null,
    is_proxied: id.includes(':'),
    group_key: harness_id,
    capabilities: { supports_model_override: false, supports_model_effort_discovery: false, supports_effort_override: false, effort_control: 'none' },
    ...extra,
  } as ProviderInfo;
}
const PROVIDERS = [
  backendProvider('claude', 'Claude Code'),
  backendProvider('codex', 'Codex'),
];

function mockProviders(providers: ProviderInfo[] = PROVIDERS) {
  vi.mocked(invoke).mockImplementation((cmd: string) => {
    if (cmd === 'list_providers') return Promise.resolve(providers);
    return Promise.resolve({});
  });
}

function setupState(node: AgentNode = NODE) {
  seedAgentNodes([node], node.id);
  useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
  useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });
}

beforeEach(() => {
  __resetHarnessLoginsForTests();
  roCallbacks.clear();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  __resetProviderCachesForTests();
  __resetSharedProviderListForTests();
  vi.mocked(invoke).mockReset();
  addToastMock.mockClear();
  useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], activeNodeId: null });
  vi.spyOn(useAgentNodeStore.getState(), 'regenerateAgentNode').mockImplementation(
    async (nodeId: number, newProviderId: string) => {
      const existing = useAgentNodeStore.getState().nodesById[nodeId];
      return { ...(existing ?? NODE), provider: newProviderId } as AgentNode;
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function makeSpawnOption(id: string, label = id): SpawnOption {
  const harness_id = id.includes(':') ? id.split(':')[0] : id;
  return {
    id,
    label,
    icon: null,
    harness_id,
    provider_id: harness_id,
    is_proxied: false,
    group_key: harness_id,
    color: colorClassForProvider(id),
  };
}

describe('RegenerateProviderMenu (issue #1502)', () => {
  it('pins Current (<label>) on top with data-is-current', () => {
    render(
      <div role="menu">
        <RegenerateProviderMenu
          providers={[makeSpawnOption('claude', 'Claude Code'), makeSpawnOption('codex', 'Codex')]}
          currentProviderId="claude"
          onPick={() => {}}
        />
      </div>,
    );
    const current = screen.getByTestId('regenerate-submenu-current');
    expect(current.textContent).toMatch(/Current \(Claude Code\)/);
    expect(current.getAttribute('data-is-current')).toBe('true');
    expect(current.getAttribute('data-spawn-id')).toBe('claude');
  });

  it('focuses Current on open with a single shared caret', () => {
    // The shared menu focuses the first row on open.
    render(
      <div role="menu">
        <RegenerateProviderMenu
          providers={[makeSpawnOption('claude', 'Claude Code'), makeSpawnOption('codex', 'Codex')]}
          currentProviderId="claude"
          onPick={() => {}}
        />
      </div>,
    );
    const rows = screen.getAllByRole('menuitem');
    for (const row of rows) {
      const classes = row.className.split(/\s+/);
      expect(classes).not.toContain('hover:bg-bg-card');
      expect(classes).not.toContain('hover:bg-bg-card-hover');
      expect(classes).not.toContain('bg-bg-card');
      expect(classes.includes('bg-bg-selection')).toBe(row === document.activeElement);
    }
    // Identity badge is intact.
    expect(screen.getByTestId('regenerate-submenu-current').getAttribute('data-is-current')).toBe('true');
  });

  it('moves the single caret to the hovered row (caret is focus)', () => {
    render(
      <div role="menu">
        <RegenerateProviderMenu
          providers={[makeSpawnOption('claude', 'Claude Code'), makeSpawnOption('codex', 'Codex')]}
          currentProviderId="claude"
          onPick={() => {}}
        />
      </div>,
    );
    const rows = screen.getAllByRole('menuitem');
    fireEvent.mouseEnter(rows[1]);
    // Hover moved REAL focus — the same channel both hosts' keyboard
    // walks use — and the highlight followed: exactly one lit row.
    expect(document.activeElement).toBe(rows[1]);
    const lit = rows.filter((row) => row.className.split(/\s+/).includes('bg-bg-selection'));
    expect(lit).toEqual([rows[1]]);
    // Keyboard parity: focusing a row directly moves the same caret.
    fireEvent.focus(rows[0]);
    expect(rows[0].className.split(/\s+/)).toContain('bg-bg-selection');
    expect(rows[1].className.split(/\s+/)).not.toContain('bg-bg-selection');
  });

  it('host keyboard walk (stepSubmenuFocus) drives the same caret via focus', () => {
    // Both hosts (sidebar useSubmenu, kebab arrow handling) walk the
    // rows with real focus; the picker must paint off that focus with
    // no second index source to disagree with it.
    render(
      <div role="menu">
        <RegenerateProviderMenu
          providers={[makeSpawnOption('claude', 'Claude Code'), makeSpawnOption('codex', 'Codex'), makeSpawnOption('kimi', 'Kimi')]}
          currentProviderId="claude"
          onPick={() => {}}
        />
      </div>,
    );
    const rows = screen.getAllByRole('menuitem');
    expect(rows).toHaveLength(4);
    // act-wrapped: real focus (what the host walk does) + state flush.
    act(() => { rows[2].focus(); });
    const lit = rows.filter((row) => row.className.split(/\s+/).includes('bg-bg-selection'));
    expect(lit).toEqual([rows[2]]);
  });
});

describe('GridNodeHeader Regenerate toolbar (issue #1502)', () => {
  it('retains the selected login through the running-node confirmation', async () => {
    mockProviders();
    setupState({ ...NODE, provider: 'codex', status: 'running' });
    publishHarnessLogins(['default', 'work'].map(id => ({
      id, harness_id: 'codex', label: id === 'work' ? 'Work' : 'Default',
      home: 'C:/codex/' + id, is_default: id === 'default', signed_in: true,
      email: null, plan: null, same_account_as: null, sign_in: null,
    })));
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireResize(screen.getByTestId('grid-node-header'), 600);
    await userEvent.click(screen.getByLabelText('Agent node actions'));
    await userEvent.click(await screen.findByTestId('grid-regenerate-trigger'));
    await userEvent.click(screen.getByRole('button', { name: 'Codex logins' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Work' }));
    expect(useAgentNodeStore.getState().regenerateAgentNode).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));
    expect(useAgentNodeStore.getState().regenerateAgentNode).toHaveBeenCalledWith(NODE.id, 'codex', {
      configurationId: undefined, loginId: 'work', replaceSelection: true,
    });
  });
  it('keeps additional native configurations and blocks unavailable choices', () => {
    const pick = vi.fn();
    const rows = ['Current recipe', 'Second native', 'Unavailable'].map((label, index) => ({
      ...makeSpawnOption(`launch/${index}`, label), harness_id: 'claude', group_key: 'claude',
      unavailable_reason: index === 2 ? 'Harness missing' : undefined,
    }));
    render(<div role="menu"><RegenerateProviderMenu providers={rows} currentProviderId="launch/0" onPick={pick} /></div>);
    fireEvent.click(screen.getByRole('menuitem', { name: /Second native/ }));
    expect(pick).toHaveBeenCalledWith('launch/1', 'Second native', expect.objectContaining({ replaceSelection: true }));
    pick.mockClear();
    fireEvent.click(screen.getByRole('menuitem', { name: /Unavailable/ }));
    expect(pick).not.toHaveBeenCalled();
  });
  it('offers Regenerate in the action menu at wide tier whose picker includes the current provider', async () => {
    mockProviders();
    setupState();
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const root = screen.getByTestId('grid-node-header');
    fireResize(root, 600);
    fireEvent.click(screen.getByLabelText('Agent node actions'));
    const btn = await screen.findByTestId('grid-regenerate-trigger');
    expect(btn.hasAttribute('disabled')).toBe(false);
    await userEvent.click(btn);
    const submenu = await screen.findByTestId('grid-regenerate-submenu');
    expect(submenu).toBeTruthy();
    const current = await screen.findByTestId('grid-regenerate-submenu-current');
    expect(screen.getAllByRole('menu')).toHaveLength(2);
    expect(current.textContent).toMatch(/Current \(Claude Code\)/);
  });

  it('picking the current provider in place fires regenerateAgentNode(nodeId, currentId) when idle', async () => {
    mockProviders();
    setupState();
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireResize(screen.getByTestId('grid-node-header'), 600);
    fireEvent.click(screen.getByLabelText('Agent node actions'));
    await userEvent.click(await screen.findByTestId('grid-regenerate-trigger'));
    await userEvent.click(await screen.findByTestId('grid-regenerate-submenu-current'));
    await waitFor(() => {
      expect(useAgentNodeStore.getState().regenerateAgentNode).toHaveBeenCalledWith(NODE.id, 'claude');
    });
  });

  it('picking a provider while running opens a confirm dialog; Confirm fires the IPC', async () => {
    mockProviders();
    setupState({ ...NODE, status: 'running' });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireResize(screen.getByTestId('grid-node-header'), 600);
    fireEvent.click(screen.getByLabelText('Agent node actions'));
    await userEvent.click(await screen.findByTestId('grid-regenerate-trigger'));
    await userEvent.click(await screen.findByTestId('grid-regenerate-submenu-current'));
    // Dialog appears instead of immediate IPC.
    expect(await screen.findByText(/Regenerate this node\?/)).toBeTruthy();
    expect(useAgentNodeStore.getState().regenerateAgentNode).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    await waitFor(() => {
      expect(useAgentNodeStore.getState().regenerateAgentNode).toHaveBeenCalledWith(NODE.id, 'claude');
    });
  });

  it('collapses into the kebab menu at slim tier with a Regenerate submenu including current', async () => {
    mockProviders();
    setupState();
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireResize(screen.getByTestId('grid-node-header'), 300);
    // Inline button gone, kebab present.
    expect(screen.queryByTestId('grid-regenerate-button')).toBeNull();
    fireEvent.click(screen.getByLabelText('Agent node actions'));
    const trigger = await screen.findByTestId('grid-regenerate-trigger');
    expect(trigger).toBeTruthy();
    await userEvent.click(trigger);
    const submenu = await screen.findByTestId('grid-regenerate-submenu');
    expect(submenu).toBeTruthy();
    expect(await screen.findByTestId('grid-regenerate-submenu-current')).toBeTruthy();
  });

  it('picking current from the kebab submenu fires regenerateAgentNode in place when idle', async () => {
    mockProviders();
    setupState();
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireResize(screen.getByTestId('grid-node-header'), 300);
    fireEvent.click(screen.getByLabelText('Agent node actions'));
    await userEvent.click(await screen.findByTestId('grid-regenerate-trigger'));
    await userEvent.click(await screen.findByTestId('grid-regenerate-submenu-current'));
    await waitFor(() => {
      expect(useAgentNodeStore.getState().regenerateAgentNode).toHaveBeenCalledWith(NODE.id, 'claude');
    });
  });

  it('disables Regenerate while spawning', async () => {
    mockProviders();
    setupState({ ...NODE, status: 'spawning' });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireResize(screen.getByTestId('grid-node-header'), 600);
    fireEvent.click(screen.getByLabelText('Agent node actions'));
    const btn = await screen.findByTestId('grid-regenerate-trigger');
    expect(btn.hasAttribute('disabled')).toBe(true);
  });

  it('ArrowLeft on the closed kebab Regenerate trigger does not consume the key', async () => {
    // Review nit: ArrowLeft must only fire when the picker is actually
    // open. `fireEvent.keyDown` returns false when nothing calls
    // preventDefault — the pin for "not stolen".
    mockProviders();
    setupState();
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireResize(screen.getByTestId('grid-node-header'), 300);
    fireEvent.click(screen.getByLabelText('Agent node actions'));
    const trigger = await screen.findByTestId('grid-regenerate-trigger');
    await waitFor(() => expect(trigger.hasAttribute('disabled')).toBe(false));
    // Focus the trigger explicitly: kebab autofocus intentionally does not
    // yank focus when the provider list lands mid-open.
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    // Submenu is closed: the key must pass through untouched and the
    // kebab must stay open.
    expect(fireEvent.keyDown(document, { key: 'ArrowLeft' })).toBe(true);
    expect(document.querySelector('[role="menu"]')).toBeTruthy();
  });

  it('recovers after a failed provider fetch once the list changes', async () => {
    // The single-flight slot must not pin future callers to a failed
    // result forever: after `provider-list-changed`, the hook refetches
    // and the picker enables.
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'list_providers') return Promise.reject(new Error('backend booting'));
      return Promise.resolve({});
    });
    setupState();
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireResize(screen.getByTestId('grid-node-header'), 600);
    fireEvent.click(screen.getByLabelText('Agent node actions'));
    const btn = await screen.findByTestId('grid-regenerate-trigger');
    await waitFor(() => expect(btn.hasAttribute('disabled')).toBe(true));
    mockProviders();
    await act(async () => {
      await emit(PROVIDER_LIST_CHANGED_EVENT);
    });
    await waitFor(() => expect(btn.hasAttribute('disabled')).toBe(false));
  });
});
