import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupedProviderMenu } from '../../src/components/Providers/GroupedProviderMenu';
import type { SpawnOption } from '../../src/lib/groups';
import type { SpawnConfiguration } from '../../src/types/generated/SpawnConfiguration';
import type { HarnessModelCatalog } from '../../src/types/generated/HarnessModelCatalog';
import * as api from '../../src/lib/tauri/provider';

vi.mock('../../src/lib/tauri/provider', () => ({
  listProviders: vi.fn(), listSpawnConfigurations: vi.fn(), verifyLaunchConfiguration: vi.fn(), getLaunchTargets: vi.fn(), getHarnessModelCatalog: vi.fn(), saveSpawnConfiguration: vi.fn(), deleteSpawnConfiguration: vi.fn(), reorderSpawnConfigurations: vi.fn(),
}));

const target = { id: 'codex', harness_id: 'codex', harness_name: 'Codex', provider_name: 'OpenAI',
  models: [], efforts: ['low', 'high', 'max'], route_attached: false, manual_model: true, supports_model: true, supports_model_effort_discovery: false, supports_extra_args: true, supports_agent: false };

const option: SpawnOption = {
  id: 'codex', label: 'Codex', harness_id: 'codex', provider_id: null,
  is_proxied: false, group_key: 'codex', color: '', icon: '',
  capabilities: {
    harness_id: 'codex', supports_resume: true, auto_resume_on_startup: true,
    requires_attention_hook: true, produces_readable_transcript: true,
    supports_passive_turn_watcher: false,
    attention_capability: { kind: 'none' },
    supports_model_override: true, supports_effort_override: true,
    supports_extra_args: true, supports_agent: false, supports_prefill: true, is_plain_terminal: false,
    effort_control: { kind: 'inline_config', key: 'effort', allowed: ['low', 'high', 'max'] },
    available_on: ['windows'],
  },
};
const saved: SpawnConfiguration = {
  id: 'sol', name: 'Sol Max', spawn_option_id: 'codex', model: 'gpt-5.6-sol', effort: 'max', extra_args: null,
};
const savedRow = { ...option, id: saved.id, label: saved.name, configuration: saved };
const claudeTarget = { ...target, id: 'claude', harness_id: 'claude', harness_name: 'Claude Code' };

async function openModelPicker() {
  fireEvent.click(await screen.findByRole('button', { name: 'Model', exact: true }));
}

function deferCatalogDiscovery() {
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
  let finish!: (value: HarnessModelCatalog) => void;
  vi.mocked(api.getHarnessModelCatalog).mockImplementation(() => {
    resolveStarted();
    return new Promise((resolve) => { finish = resolve; });
  });
  return { started, finish: (value: HarnessModelCatalog) => finish(value) };
}

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.listProviders).mockResolvedValue([option, savedRow]);
  vi.mocked(api.listSpawnConfigurations).mockResolvedValue([saved]);
  vi.mocked(api.getLaunchTargets).mockResolvedValue([target]);
});

describe('Spawn configurations', () => {
  it('carries a static live-status limit into default and saved-configuration rows', async () => {
    const perch = { ...option, id: 'perch', label: 'Perch', harness_id: 'perch', group_key: 'perch', capabilities: { ...option.capabilities, requires_attention_hook: false, supports_passive_turn_watcher: false } };
    const perchSaved = { ...saved, spawn_option_id: 'perch' };
    vi.mocked(api.listProviders).mockResolvedValue([perch, { ...perch, id: perchSaved.id, label: perchSaved.name, configuration: perchSaved }]);
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([perchSaved]);
    render(<GroupedProviderMenu providers={[perch]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Perch configurations', exact: true }));
    expect((await screen.findByRole('menuitem', { name: /Spawn with defaults/ })).textContent).toContain('Limited live status');
    expect((await screen.findAllByRole('menuitem', { name: /Sol Max/ }))[0].textContent).toContain('Limited live status');
  });
  it('creates a proxied configuration from the new-configuration submenu', async () => {
    const route = { harness_id: 'codex', provider_id: 'minimax', surface: 'openai' as const, base_url: 'https://api.minimax.io/v1',
      model_tiers: { default: 'MiniMax-M3', opus: null, fable: null, sonnet: null, haiku: null, small_fast: null } };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([target, { ...target, id: 'codex:minimax', provider_name: 'MiniMax',
      route, route_attached: false, default_model: 'MiniMax-M3', manual_model: false,
      models: [{ id: 'MiniMax-M3', name: 'MiniMax M3', surface: 'openai', efforts: ['none', 'high'] }] }]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue({ ...saved, spawn_option_id: 'codex:minimax' });
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    await screen.findByRole('option', { name: 'MiniMax' });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'MiniMax thinking' } });
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'codex:minimax' } });
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      name: 'MiniMax thinking', spawn_option_id: 'codex:minimax', effort: 'high', model: null,
    }), route));
    await screen.findByRole('menuitem', { name: 'Edit Sol Max' });
  });
  it('clones a saved configuration into a separate pre-filled recipe', async () => {
    const clone = { ...saved, id: 'sol-copy', name: 'Sol Max copy', effort: 'high' };
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(clone);
    // The provider list is re-read after the save, so the backend hands back a
    // row for the new configuration alongside the original one.
    vi.mocked(api.listProviders).mockResolvedValue([option, savedRow, { ...option, id: clone.id, label: clone.name, configuration: clone }]);
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Clone Sol Max' }));

    // The clone arrives pre-filled from the clicked recipe: change the effort,
    // keep the rest. Awaiting Model also waits for the launch targets the
    // Harness/Provider selects and Save depend on.
    await screen.findByLabelText('Model');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Sol Max copy');
    expect((screen.getByLabelText('Model') as HTMLInputElement).value).toBe('gpt-5.6-sol');
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe('max');
    // An unsaved clone carries no id, so the menu withholds its Delete action.
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();

    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      id: '', name: 'Sol Max copy', spawn_option_id: 'codex', model: 'gpt-5.6-sol', effort: 'high',
    })));
    // Both recipes coexist: the clone is saved separately and the original is
    // still launchable and editable.
    await screen.findByRole('menuitem', { name: 'Clone Sol Max copy' });
    expect(screen.getByRole('menuitem', { name: 'Edit Sol Max' })).toBeTruthy();
    expect(screen.getByText('Sol Max').closest('button[role="menuitem"]')?.getAttribute('aria-disabled')).toBe('false');
  });

  it('keeps default launch and selects a saved configuration with Alt preserved', async () => {
    const select = vi.fn();
    render(<GroupedProviderMenu providers={[option]} onSelect={select} />);
    const parent = screen.getByRole('menuitem', { name: 'Codex', exact: true });
    fireEvent.click(parent);
    expect(select).toHaveBeenLastCalledWith('codex', false);
    fireEvent.mouseEnter(parent);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sol Max' }), { altKey: true });
    expect(select).toHaveBeenLastCalledWith('codex', true, 'sol');
  });

  it('creates a model-only configuration and exposes only declared effort values', async () => {
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue({ ...saved, name: 'Sol', effort: null });
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    await waitFor(() => expect((screen.getByRole('menuitem', { name: /New configuration/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('menuitem', { name: /New configuration/ }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sol' } });
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Tab' });
    fireEvent.change(await screen.findByLabelText('Model'), { target: { value: 'gpt-5.6-sol' } });
    expect(within(screen.getByLabelText('Effort')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Default', 'low', 'high', 'max']);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    fireEvent.focus(cancel);
    fireEvent.keyDown(cancel, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('menuitem', { name: 'Sol' })).toBeTruthy();
    expect(screen.getByTestId('spawn-configurations')).toBeTruthy();
    expect(api.saveSpawnConfiguration).toHaveBeenCalled();
    expect(api.saveSpawnConfiguration).toHaveBeenCalledWith({
      id: '', name: 'Sol', spawn_option_id: 'codex', model: 'gpt-5.6-sol', effort: null, extra_args: null,
    });
  });

  it('dismisses the browsing flyout on Tab and keeps parent Escape local to the flyout', async () => {
    const onClose = vi.fn();
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} onClose={onClose} />);
    const parent = screen.getByRole('menuitem', { name: 'Codex', exact: true });
    fireEvent.mouseEnter(parent);
    const panel = await screen.findByTestId('spawn-configurations');
    const first = within(panel).getByRole('menuitem', { name: 'Spawn with defaults' });
    fireEvent.keyDown(first, { key: 'Tab' });
    expect(screen.queryByTestId('spawn-configurations')).toBeNull();

    onClose.mockClear();
    fireEvent.mouseEnter(parent);
    await screen.findByTestId('spawn-configurations');
    fireEvent.keyDown(parent, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('spawn-configurations')).toBeNull();
  });

  it('dismisses the browsing flyout on Tab inside a dialog', async () => {
    render(<div role="dialog"><GroupedProviderMenu providers={[option]} onSelect={vi.fn()} /></div>);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    const first = within(await screen.findByTestId('spawn-configurations')).getByRole('menuitem', { name: 'Spawn with defaults' });
    fireEvent.keyDown(first, { key: 'Tab' });
    expect(screen.queryByTestId('spawn-configurations')).toBeNull();
  });

  it('uses one roving tab stop for configuration menu items and moves it with arrows', async () => {
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    const panel = await screen.findByTestId('spawn-configurations');
    const items = within(panel).getAllByRole('menuitem');
    expect(items.filter((item) => item.tabIndex === 0)).toHaveLength(1);
    expect(items.filter((item) => item.tabIndex === -1)).toHaveLength(items.length - 1);
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    // Re-query rather than reusing the pre-keydown nodes: the ArrowDown handler
    // re-renders the list, so `items` may hold nodes that are no longer mounted
    // and `toBe` on one of those fails on identity instead of on behaviour.
    const moved = within(panel).getAllByRole('menuitem');
    expect(document.activeElement).toBe(moved[1]);
    expect(moved[1].tabIndex).toBe(0);
  });

  it('retains failed edits for retry and reports failed deletes', async () => {
    vi.mocked(api.saveSpawnConfiguration).mockRejectedValue(new Error('disk full'));
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('disk full');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Renamed');
    vi.mocked(api.deleteSpawnConfiguration).mockRejectedValueOnce(new Error('delete failed')).mockResolvedValueOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete Launch Configuration?' })).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('delete failed'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete Launch Configuration?' })).getByRole('button', { name: 'Delete' }));
    await screen.findByText('No saved configurations');
    expect(api.deleteSpawnConfiguration).toHaveBeenCalledWith('sol');
  });

  it('removes a saved recipe from its old submenu when its harness changes', async () => {
    const moved = { ...saved, spawn_option_id: 'claude', harness_id: 'claude' };
    const movedRow = { ...option, id: saved.id, label: saved.name, harness_id: 'claude', group_key: 'claude', configuration: moved };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([target, claudeTarget]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(moved);
    vi.mocked(api.listProviders).mockResolvedValue([option, movedRow]);
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    await screen.findByRole('option', { name: 'Claude Code' });
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalled());
    expect(api.listProviders).toHaveBeenCalled();
    await screen.findByText('No saved configurations');
    expect(screen.queryByRole('menuitem', { name: 'Sol Max' })).toBeNull();
    expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({ spawn_option_id: 'claude' }));
  });

  it('refreshes recipe availability after an edit', async () => {
    const unavailableRow = { ...savedRow, unavailable_reason: 'Harness is unavailable' };
    const refreshedRow = { ...savedRow, unavailable_reason: undefined };
    vi.mocked(api.listProviders).mockResolvedValue([option, refreshedRow]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(saved);
    render(<GroupedProviderMenu providers={[option, unavailableRow]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    await screen.findByLabelText('Edit Sol Max');
    const recipe = screen.getByText('Sol Max').closest('button[role="menuitem"]')!;
    expect(recipe.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit Sol Max' }));
    await screen.findByRole('option', { name: 'Codex' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await screen.findByLabelText('Edit Sol Max');
    expect(screen.getByText('Sol Max').closest('button[role="menuitem"]')?.getAttribute('aria-disabled')).toBe('false');
  });

  it('tracks provider availability changes while the submenu stays open', async () => {
    const unavailableRow = { ...savedRow, unavailable_reason: 'Harness is unavailable' };
    const refreshedRow = { ...savedRow, unavailable_reason: undefined };
    const { rerender } = render(<GroupedProviderMenu providers={[option, unavailableRow]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    const recipe = await screen.findByText('Sol Max');
    expect(recipe.closest('button[role="menuitem"]')?.getAttribute('aria-disabled')).toBe('true');

    rerender(<GroupedProviderMenu providers={[option, refreshedRow]} onSelect={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('Sol Max').closest('button[role="menuitem"]')?.getAttribute('aria-disabled')).toBe('false'));
  });

  it('does not let a pending save close a newer draft after Escape', async () => {
    let resolveSave!: (value: SpawnConfiguration) => void;
    vi.mocked(api.saveSpawnConfiguration).mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    await screen.findByRole('option', { name: 'Codex' });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Older edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalled());

    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Keep this draft' } });

    await act(async () => {
      resolveSave({ ...saved, name: 'Older edit' });
      await Promise.resolve();
    });

    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Keep this draft');
    expect(screen.getByRole('form', { name: 'Launch Configuration' })).toBeTruthy();
  });

  it('reports launch-target load failures while editing a saved recipe', async () => {
    vi.mocked(api.getLaunchTargets).mockRejectedValueOnce(new Error('targets unavailable'));
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));

    expect((await screen.findByRole('alert')).textContent).toContain('targets unavailable');
    expect(screen.getByLabelText('Name')).toBeTruthy();
  });

  it('ignores a launch-target response after its editor is cancelled and reopened', async () => {
    let resolveFirst!: (value: typeof target[]) => void;
    let resolveSecond!: (value: typeof target[]) => void;
    vi.mocked(api.getLaunchTargets)
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve; }));
    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));

    await act(async () => {
      resolveSecond([target, claudeTarget]);
      await Promise.resolve();
    });
    await act(async () => {
      resolveFirst([{ ...target, id: 'ghost', harness_id: 'ghost', harness_name: 'Ghost Harness' }]);
      await Promise.resolve();
    });

    const harnesses = screen.getByLabelText('Harness') as HTMLSelectElement;
    expect(Array.from(harnesses.options).map((entry) => entry.value)).toContain('claude');
    expect(Array.from(harnesses.options).map((entry) => entry.value)).not.toContain('ghost');
  });

  it('does not expose effort or extra arguments when unsupported', async () => {
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, efforts: [], supports_extra_args: false, supports_agent: false }]);
    const limited = { ...option, capabilities: { ...option.capabilities!, supports_effort_override: false, supports_extra_args: false, supports_agent: false, effort_control: { kind: 'none' as const } } };
    render(<GroupedProviderMenu providers={[limited]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    await waitFor(() => expect((screen.getByRole('menuitem', { name: /New configuration/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('menuitem', { name: /New configuration/ }));
    expect(await screen.findByLabelText('Model')).toBeTruthy();
    expect(screen.queryByLabelText('Effort')).toBeNull();
    expect(screen.queryByLabelText('Extra arguments')).toBeNull();
  });

  it('ignores an old response after switching harnesses and returns keyboard focus to the parent', async () => {
    let resolveOld!: (value: SpawnConfiguration[]) => void;
    vi.mocked(api.listSpawnConfigurations).mockReturnValueOnce(new Promise((r) => { resolveOld = r; })).mockResolvedValueOnce([]);
    const second = { ...option, id: 'claude', harness_id: 'claude', group_key: 'claude', label: 'Claude Code' };
    render(<GroupedProviderMenu providers={[option, second]} onSelect={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Codex', exact: true }), { key: 'ArrowRight' });
    const parent = screen.getByRole('menuitem', { name: 'Claude Code' });
    fireEvent.mouseEnter(parent);
    await screen.findByText('No saved configurations');
    resolveOld([saved]);
    expect(screen.queryByText('Sol Max')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code configurations', exact: true }));
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Spawn with defaults' }), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(parent);
    expect(screen.queryByTestId('spawn-configurations')).toBeNull();
  });
});

/**
 * The configuration submenu is a side flyout of the harness row it was
 * opened from. It used to place itself with two viewport clamps — flip left
 * when the row had no room on the right, pull up when the panel was taller
 * than the space below the row — and both clamps could strand the panel in
 * the top-left corner of the screen, far from its row.
 */
describe('Spawn configuration submenu placement', () => {
  const rowRect = { top: 400, bottom: 424, left: 100, right: 220, width: 120, height: 24, x: 100, y: 400, toJSON: () => ({}) };
  const collapsedRect = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };

  /**
   * jsdom has no layout and no ResizeObserver, so the observer is a stub the
   * test fires by hand when the panel's content size changes.
   */
  class FakeResizeObserver {
    static instances: FakeResizeObserver[] = [];
    private readonly callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      FakeResizeObserver.instances.push(this);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    static triggerAll() {
      for (const instance of FakeResizeObserver.instances) {
        instance.callback([], instance as unknown as ResizeObserver);
      }
    }
  }

  const setViewport = (width: number, height: number) => {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
  };

  beforeEach(() => {
    FakeResizeObserver.instances = [];
    (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    setViewport(1024, 768);
  });

  it('opens below the harness row when neither side fits', async () => {
    setViewport(400, 768);
    const wideRow = { ...rowRect, left: 30, right: 370, width: 340, x: 30 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(wideRow as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(280);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(600);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    const panel = await screen.findByTestId('spawn-configurations');

    expect(panel.style.left).toBe('90px');
    expect(panel.style.top).toBe('424px');
    expect(panel.style.maxHeight).toBe('336px');
  });

  it('opens above the row when there is no usable room below it', async () => {
    // The row sits at the bottom of the viewport: hanging below it would
    // leave a sliver, so the panel opens upwards with its bottom edge on the
    // row instead of drifting to the top of the screen.
    setViewport(1024, 768);
    const lowRow = { top: 700, bottom: 724, left: 100, right: 220, width: 120, height: 24, x: 100, y: 700, toJSON: () => ({}) };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(lowRow as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(280);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(600);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    const panel = await screen.findByTestId('spawn-configurations');

    expect(panel.style.left).toBe('220px');
    expect(panel.style.top).toBe('124px');
    expect(panel.style.maxHeight).toBe('716px');
  });

  it('keeps the panel inside the viewport when the row is partly below it', async () => {
    // A row at a scroll boundary: only its top half is on screen, so the
    // room above it must not be measured past the viewport's bottom edge.
    setViewport(1024, 768);
    const clippedRow = { top: 750, bottom: 780, left: 100, right: 220, width: 120, height: 24, x: 100, y: 750, toJSON: () => ({}) };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(clippedRow as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(280);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    const panel = await screen.findByTestId('spawn-configurations');

    const top = parseFloat(panel.style.top);
    const maxHeight = parseFloat(panel.style.maxHeight);
    expect(top + maxHeight).toBeLessThanOrEqual(768);
    expect(top).toBeGreaterThanOrEqual(0);
  });

  it('keeps the panel inside the viewport when the row is above it', async () => {
    // The row has been scrolled past the top of the viewport.
    setViewport(1024, 768);
    const aboveRow = { top: -40, bottom: -16, left: 100, right: 220, width: 120, height: 24, x: 100, y: -40, toJSON: () => ({}) };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(aboveRow as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(280);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(600);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    const panel = await screen.findByTestId('spawn-configurations');

    const top = parseFloat(panel.style.top);
    const maxHeight = parseFloat(panel.style.maxHeight);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top + maxHeight).toBeLessThanOrEqual(768);
  });

  it('re-places the panel when the editor content grows', async () => {
    // The editor owns its draft state: switching to a routed provider adds
    // endpoint fields without changing the submenu's props, so the placement
    // has to follow the panel's content size.
    setViewport(1024, 768);
    vi.mocked(api.getLaunchTargets).mockResolvedValue([target, {
      ...target, id: 'codex:minimax', provider_name: 'MiniMax', manual_model: false, default_model: 'MiniMax-M3',
      route: { harness_id: 'codex', provider_id: 'minimax', surface: 'openai', base_url: 'https://api.minimax.io/v1',
        model_tiers: { default: 'MiniMax-M3', opus: null, fable: null, sonnet: null, haiku: null, small_fast: null } },
      route_attached: false, models: [{ id: 'MiniMax-M3', name: 'MiniMax M3', surface: 'openai', efforts: ['none', 'high'] }],
    }]);
    const lowRow = { top: 700, bottom: 724, left: 100, right: 220, width: 120, height: 24, x: 100, y: 700, toJSON: () => ({}) };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(lowRow as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(280);
    const contentHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Clone Sol Max' }));
    await screen.findByLabelText('Model');
    const panel = await screen.findByTestId('spawn-configurations');
    // The short panel opens above the row, its bottom edge on the row.
    expect(panel.style.top).toBe('424px');

    // The editor grows its own form: the provider switch adds the endpoint
    // fields. The submenu's props stay the same, so only the observed
    // content size can move the panel.
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'codex:minimax' } });
    contentHeight.mockReturnValue(900);
    FakeResizeObserver.triggerAll();

    // The panel grows upwards from the row instead of downwards across it
    // and past the viewport.
    await waitFor(() => expect(panel.style.top).toBe('8px'));
    expect(parseFloat(panel.style.top) + parseFloat(panel.style.maxHeight)).toBeLessThanOrEqual(768);
  });

  it('keeps the last placement when the anchor loses its layout', async () => {
    setViewport(1024, 768);
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rowRect as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(280);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    const panel = await screen.findByTestId('spawn-configurations');
    expect(panel.style.left).toBe('220px');
    expect(panel.style.top).toBe('400px');

    // The row is replaced while the submenu is open, so the captured anchor
    // has no layout any more. Measuring it would report a zero rect and
    // snap the panel to the top-left corner of the screen.
    rect.mockReturnValue(collapsedRect as DOMRect);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Clone Sol Max' }));
    await screen.findByLabelText('Model');
    expect(panel.style.left).toBe('220px');
    expect(panel.style.top).toBe('400px');
  });

  it('uses discovered exact models and independent efforts when the harness supports discovery', async () => {
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'codex', effort_storage: 'separate',
      models: [{ id: 'gpt-a', name: 'GPT A', efforts: [
        { id: 'low', name: 'low' }, { id: 'experimental', name: 'experimental' },
      ] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue({ ...saved, name: 'Discovered' });

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Discovered' } });
    await openModelPicker();
    fireEvent.click(await screen.findByRole('option', { name: /GPT A/ }));
    expect(within(screen.getByLabelText('Effort')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Default', 'low', 'experimental']);
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'experimental' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-a', effort: 'experimental',
    })));
  });

  it('does not offer a new custom model after discovery succeeds', async () => {
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'codex', effort_storage: 'separate',
      models: [{ id: 'gpt-a', name: 'GPT A', efforts: [] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([]);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    await openModelPicker();
    await screen.findByRole('option', { name: /GPT A/ });

    expect(screen.queryByRole('option', { name: 'Custom model...' })).toBeNull();
  });

  it('keeps the saved effort and manual model entry for a model-only catalog', async () => {
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'codex', effort_storage: 'undiscovered', allow_unlisted_models: true,
      models: [{ id: 'gpt-a', name: 'GPT A', efforts: [] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([saved]);
    vi.mocked(api.listProviders).mockResolvedValue([option, { ...option, id: saved.id, label: saved.name, configuration: saved }]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(saved);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    await openModelPicker();
    await screen.findByRole('option', { name: /GPT A/ });

    expect(screen.getByRole('option', { name: 'Custom model...' })).toBeTruthy();
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe(saved.effort);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      model: saved.model, effort: saved.effort,
    })));
  });

  it.each([null, 'custom-unmatched'])('preserves a saved effort with a Claude catalog and model %s', async (model) => {
    const configuration: SpawnConfiguration = { ...saved, name: 'Claude recipe', spawn_option_id: 'claude', model, effort: 'high' };
    const claudeOption: SpawnOption = { ...option, id: 'claude', label: 'Claude Code', harness_id: 'claude', group_key: 'claude' };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...claudeTarget, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'anthropic', effort_storage: 'separate', allow_unlisted_models: true,
      models: [{ id: 'sonnet', name: 'Sonnet', efforts: [{ id: 'low', name: 'low' }] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([configuration]);
    vi.mocked(api.listProviders).mockResolvedValue([claudeOption, { ...claudeOption, id: saved.id, label: configuration.name, configuration }]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(configuration);

    render(<GroupedProviderMenu providers={[claudeOption]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Claude recipe' }));
    await openModelPicker();
    await screen.findByRole('option', { name: /Sonnet/ });

    expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe('high');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed configuration' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Renamed configuration', model, effort: 'high',
    })));
  });

  it('keeps an existing unlisted model as a transitional choice after discovery succeeds', async () => {
    const unmatched: SpawnConfiguration = { ...saved, model: 'custom-unmatched' };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'codex', effort_storage: 'separate',
      models: [{ id: 'gpt-a', name: 'GPT A', efforts: [] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([unmatched]);
    vi.mocked(api.listProviders).mockResolvedValue([option, { ...option, id: unmatched.id, label: unmatched.name, configuration: unmatched }]);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    await openModelPicker();
    await screen.findByRole('option', { name: /GPT A/ });

    expect(screen.getByRole('option', { name: 'custom-unmatched (advanced route)' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Custom model...' })).toBeNull();
  });

  it('waits for a discovered model before offering effort choices', async () => {
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'codex', effort_storage: 'separate',
      models: [{ id: 'gpt-a', name: 'GPT A', efforts: [{ id: 'ultra', name: 'ultra' }] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([]);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    await openModelPicker();
    const model = await screen.findByRole('option', { name: /GPT A/ });

    expect(screen.queryByLabelText('Effort')).toBeNull();
    fireEvent.click(model);
    expect(within(screen.getByLabelText('Effort')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Default', 'ultra']);
  });

  it('stores the exact qualified model for encoded effort catalogs', async () => {
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'codex', effort_storage: 'encoded_in_model',
      models: [{ id: 'swe-2-1', name: 'SWE 2.1', efforts: [
        { id: 'low', name: 'low', model: 'swe-2-1-low' },
        { id: 'high', name: 'high', model: 'swe-2-1-high' },
      ] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue({ ...saved, name: 'Encoded' });

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Encoded' } });
    await openModelPicker();
    fireEvent.click(await screen.findByRole('option', { name: /SWE 2.1/ }));
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      model: 'swe-2-1-high', effort: null,
    })));
  });


  it('keeps the ordinary controls usable while discovery is still loading', async () => {
    const discovery = deferCatalogDiscovery();
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([]);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    await discovery.started;
    expect(api.getHarnessModelCatalog).toHaveBeenCalledWith('codex');

    const model = await screen.findByLabelText('Model') as HTMLInputElement;
    expect(model.tagName).toBe('INPUT');
    expect(model.disabled).toBe(false);
    expect(within(screen.getByLabelText('Effort')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Default', 'low', 'high', 'max']);
    await act(async () => discovery.finish({ harness_id: 'codex', effort_storage: 'separate', models: [] }));
  });

  it('clears a pending static effort that the discovered model does not support', async () => {
    const discovery = deferCatalogDiscovery();
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(saved);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    // The catalog request comes from the dialog's mount effect. Awaiting the
    // deferred promise proves the dialog opened, but under full-suite load the
    // spy's call record is not guaranteed to be in place when that promise
    // settles, so wait for the recorded call rather than checking it once
    // (#2932). The wait still fails, with the same message, if the request is
    // never issued.
    await waitFor(() => expect(api.getHarnessModelCatalog).toHaveBeenCalledWith('codex'));
    await discovery.started;
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Exact' } });
    fireEvent.change(await screen.findByLabelText('Model'), { target: { value: 'gpt-a' } });
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'max' } });

    await act(async () => discovery.finish({
      harness_id: 'codex', effort_storage: 'separate',
      models: [{ id: 'gpt-a', name: 'GPT A', efforts: [{ id: 'low', name: 'low' }] }],
    }));

    await waitFor(() => expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe(''));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-a', effort: null,
    })));
  });

  it('clears a hidden independent effort when saving an encoded-effort catalog configuration', async () => {
    const encodedSaved: SpawnConfiguration = { ...saved, model: 'swe-2-1-high', effort: 'high' };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'codex', effort_storage: 'encoded_in_model',
      models: [{ id: 'swe-2-1', name: 'SWE 2.1', efforts: [
        { id: 'low', name: 'low', model: 'swe-2-1-low' },
        { id: 'high', name: 'high', model: 'swe-2-1-high' },
      ] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([encodedSaved]);
    vi.mocked(api.listProviders).mockResolvedValue([option, { ...option, id: encodedSaved.id, label: encodedSaved.name, configuration: encodedSaved }]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(encodedSaved);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    await openModelPicker();
    await screen.findByRole('option', { name: /SWE 2.1/ });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      model: 'swe-2-1-high', effort: null,
    })));
  });


  it('saves the ordinary fallback values immediately while encoded-effort discovery is pending', async () => {
    const discovery = deferCatalogDiscovery();
    const encodedSaved: SpawnConfiguration = { ...saved, model: 'swe-2-1-high', effort: 'high' };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([encodedSaved]);
    vi.mocked(api.listProviders).mockResolvedValue([option, { ...option, id: encodedSaved.id, label: encodedSaved.name, configuration: encodedSaved }]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(encodedSaved);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    await discovery.started;
    expect(api.getHarnessModelCatalog).toHaveBeenCalledWith('codex');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      model: 'swe-2-1-high', effort: 'high',
    })));

    await act(async () => discovery.finish({
      harness_id: 'codex', effort_storage: 'encoded_in_model',
      models: [{ id: 'swe-2-1', name: 'SWE 2.1', efforts: [
        { id: 'high', name: 'high', model: 'swe-2-1-high' },
      ] }],
    }));

    expect(api.saveSpawnConfiguration).toHaveBeenCalledTimes(1);
  });


  it('clears a pending static effort when discovery leaves the model unmatched', async () => {
    const discovery = deferCatalogDiscovery();
    const unmatched: SpawnConfiguration = { ...saved, model: 'custom-unmatched', effort: 'max' };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([unmatched]);
    vi.mocked(api.listProviders).mockResolvedValue([option, { ...option, id: unmatched.id, label: unmatched.name, configuration: unmatched }]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(unmatched);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    await discovery.started;
    expect(api.getHarnessModelCatalog).toHaveBeenCalledWith('codex');

    await act(async () => discovery.finish({
      harness_id: 'codex', effort_storage: 'separate',
      models: [{ id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol', efforts: [
        { id: 'high', name: 'high' },
      ] }],
    }));

    await waitFor(() => expect(screen.queryByLabelText('Effort')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      model: 'custom-unmatched', effort: null,
    })));
  });

  it('clears a pending static effort when discovery leaves the default model unmatched', async () => {
    const blank: SpawnConfiguration = { ...saved, model: null, effort: 'max' };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({
      harness_id: 'codex', effort_storage: 'separate',
      models: [{ id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol', efforts: [
        { id: 'high', name: 'high' },
      ] }],
    });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([blank]);
    vi.mocked(api.listProviders).mockResolvedValue([option, { ...option, id: blank.id, label: blank.name, configuration: blank }]);
    vi.mocked(api.saveSpawnConfiguration).mockResolvedValue(blank);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));
    await waitFor(() => expect(api.getHarnessModelCatalog).toHaveBeenCalledWith('codex'));
    await waitFor(() => expect(screen.queryByLabelText('Effort')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveSpawnConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      model: null, effort: null,
    })));
  });

  it('discovers the catalog for the configuration pinned Harness Login', async () => {
    const pinned: SpawnConfiguration = { ...saved, login_id: 'work' };
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockResolvedValue({ harness_id: 'codex', effort_storage: 'separate', models: [] });
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([pinned]);
    vi.mocked(api.listProviders).mockResolvedValue([option, { ...option, id: pinned.id, label: pinned.name, configuration: pinned }]);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit Sol Max' }));

    await waitFor(() => expect(api.getHarnessModelCatalog).toHaveBeenCalledWith('codex', 'work'));
  });

  it('keeps the freeform model control when discovery fails', async () => {
    vi.mocked(api.getLaunchTargets).mockResolvedValue([{ ...target, supports_model_effort_discovery: true }]);
    vi.mocked(api.getHarnessModelCatalog).mockRejectedValue(new Error('catalog unavailable'));
    vi.mocked(api.listSpawnConfigurations).mockResolvedValue([]);

    render(<GroupedProviderMenu providers={[option]} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Codex configurations', exact: true }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /New configuration/ }));
    await waitFor(() => expect(api.getHarnessModelCatalog).toHaveBeenCalledWith('codex'));

    await waitFor(() => expect((screen.getByLabelText('Model') as HTMLElement).tagName).toBe('INPUT'));
  });

});
