import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LaunchConfigurationEditor } from '../../src/components/Providers/LaunchConfigurationEditor';
import type { LaunchTarget } from '../../src/types/generated/LaunchTarget';
import { LaunchConfigurations } from '../../src/components/Providers/LaunchConfigurations';
import type { ProviderPairing } from '../../src/types/generated/ProviderPairing';
import type { SpawnConfiguration } from '../../src/types/generated/SpawnConfiguration';

const targets: LaunchTarget[] = [{ id: 'claude:minimax', harness_id: 'claude', harness_name: 'Claude Code', provider_name: 'MiniMax', models: [{ id: 'MiniMax-M3', name: 'MiniMax M3', surface: 'anthropic', efforts: [] }], efforts: ['low', 'high'], route_attached: false, manual_model: false, supports_model: true, supports_model_effort_discovery: false, supports_extra_args: true, supports_agent: false }];
const route: ProviderPairing = { harness_id: 'claude', provider_id: 'minimax', surface: 'anthropic', base_url: 'https://api.minimax.io/anthropic', model_tiers: { default: 'MiniMax-M3', opus: null, fable: null, sonnet: null, haiku: null, small_fast: null } };

function selectModel(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Model', exact: true }));
  fireEvent.click(screen.getByRole('option', { name }));
}

describe('Launch Configuration editor', () => {
  it('saves and reopens a MiniMax Code session model reference', async () => {
    const target: LaunchTarget = {
      id: 'mcode', harness_id: 'mcode', harness_name: 'MiniMax Code', provider_name: 'Native authentication',
      models: [], efforts: [], route_attached: false, manual_model: true, supports_model: true, supports_model_effort_discovery: false, supports_extra_args: true, supports_agent: false,
    };
    const value: SpawnConfiguration = {
      id: 'launch/mcode-review', name: 'MiniMax review', spawn_option_id: 'mcode', model: null, effort: null, extra_args: null,
    };
    const save = vi.fn().mockResolvedValue(undefined);
    const editor = render(<LaunchConfigurationEditor value={value} targets={[target]} onSave={save} onCancel={vi.fn()} />);
    expect((screen.getByLabelText('Model') as HTMLInputElement).value).toBe('');
    expect(screen.queryByLabelText('Effort')).toBeNull();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'minimax/MiniMax-M3#variant' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(
      { ...value, model: 'minimax/MiniMax-M3#variant' }, undefined, expect.any(Function),
    ));

    editor.unmount();
    render(<LaunchConfigurationEditor value={save.mock.calls[0][0]} targets={[target]} onSave={save} onCancel={vi.fn()} />);
    expect((screen.getByLabelText('Model') as HTMLInputElement).value).toBe('minimax/MiniMax-M3#variant');
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(value, undefined, expect.any(Function)));
  });

  it('shows effort guidance for WSL profiles and scopes max guidance to the max selection', () => {
    const claude: LaunchTarget = {
      id: 'claude-wsl-ubuntu', harness_id: 'claude-wsl-ubuntu', harness_name: 'Claude Code (WSL: Ubuntu)', provider_name: 'Native authentication',
      models: [], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], route_attached: false,
      manual_model: true, supports_model: true, supports_model_effort_discovery: false, supports_extra_args: true, supports_agent: false,
    };
    render(<LaunchConfigurationEditor
      value={{ id: '', name: '', spawn_option_id: 'claude-wsl-ubuntu', model: null, effort: null, extra_args: null }}
      targets={[claude]} onSave={vi.fn()} onCancel={vi.fn()}
    />);
    const effort = screen.getByLabelText('Effort');
    expect(within(effort).getAllByRole('option').map((option) => option.textContent))
      .toEqual(['Default', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(effort.getAttribute('aria-describedby')).toBe('launch-config-effort-help');
    expect(screen.getByText('Availability depends on the selected model.')).toBeTruthy();
    expect(screen.queryByText('Availability depends on the selected model. Max applies to the launched session.')).toBeNull();

    fireEvent.change(effort, { target: { value: 'max' } });
    expect(screen.getByText('Availability depends on the selected model. Max applies to the launched session.')).toBeTruthy();

    fireEvent.change(effort, { target: { value: 'high' } });
    expect(screen.getByText('Availability depends on the selected model.')).toBeTruthy();
    expect(screen.queryByText('Availability depends on the selected model. Max applies to the launched session.')).toBeNull();
  });

  it('saves an unattached pairing together with the configuration', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<LaunchConfigurationEditor value={{ id: '', name: 'My proxy', spawn_option_id: route.harness_id + ':' + route.provider_id, model: null, effort: null, extra_args: null }} targets={[{ ...targets[0], route, route_attached: false }]} onSave={save} onCancel={vi.fn()} />);
    expect((screen.getByLabelText('Provider endpoint') as HTMLInputElement).value).toBe(route.base_url);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: 'My proxy' }), route, expect.any(Function)));
  });

  it('cancels a custom pairing without saving and resets endpoint when switching providers', () => {
    const save = vi.fn();
    const cancel = vi.fn();
    const native = { ...targets[0], id: 'claude', provider_name: 'Native authentication', route: undefined };
    render(<LaunchConfigurationEditor value={{ id: '', name: 'Proxy', spawn_option_id: targets[0].id, model: null, effort: null, extra_args: null }} targets={[native, { ...targets[0], route, route_attached: false }]} onSave={save} onCancel={cancel} />);
    fireEvent.change(screen.getByLabelText('Provider endpoint'), { target: { value: 'https://other.example' } });
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'claude' } });
    expect(screen.queryByLabelText('Provider endpoint')).toBeNull();
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: targets[0].id } });
    expect((screen.getByLabelText('Provider endpoint') as HTMLInputElement).value).toBe(route.base_url);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });

  it('verifies the selected configuration and invalidates displayed success on model change', async () => {
    const codexRoute = { ...route, harness_id: 'codex', surface: 'openai' as const, base_url: 'https://api.minimax.io/v1' };
    const codex = { ...targets[0], id: 'codex:minimax', harness_id: 'codex', route: codexRoute, route_attached: true, verification_required: true };
    const verify = vi.fn().mockResolvedValue({ status: 'verified', model_id: 'MiniMax-M3', runtime: 'native-windows' });
    let finishSave!: () => void;
    let startRefresh!: () => void;
    const save = vi.fn((_value: SpawnConfiguration, _route: ProviderPairing | undefined, onRefreshing: (() => void) | undefined) => new Promise<void>((resolve) => {
      finishSave = resolve;
      startRefresh = onRefreshing!;
    }));
    render(<LaunchConfigurationEditor value={{ id: '', name: 'Proxy', spawn_option_id: codex.id, model: 'MiniMax-M3', effort: null, extra_args: null }} targets={[codex]} onVerify={verify} onSave={save} onCancel={vi.fn()} />);
    const status = screen.getByRole('status');
    fireEvent.click(screen.getByRole('button', { name: 'Verify provider and model' }));
    await screen.findByText('Verified MiniMax-M3 for native-windows');
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ model: 'MiniMax-M3', spawn_option_id: 'codex:minimax' }), undefined);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(status.textContent).toContain('Verified MiniMax-M3');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(status.textContent).toBe('Saving configuration…');
    await act(async () => { startRefresh(); });
    expect(status.textContent).toBe('Refreshing availability…');
    await act(async () => { finishSave(); });
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(status.textContent).toContain('Verified MiniMax-M3');
    selectModel('Custom model...');
    fireEvent.change(screen.getByLabelText('Custom model'), { target: { value: 'new-model' } });
    expect(screen.getByRole('status').textContent).toContain('verify again');
  });
  it('shows effort choices for the provider default model', () => {
    const codex = { ...targets[0], id: 'codex:minimax', harness_id: 'codex', harness_name: 'Codex',
      default_model: 'MiniMax-M3', efforts: [],
      models: [{ id: 'MiniMax-M3', name: 'M3', surface: 'openai' as const, efforts: ['none', 'high'] }] };
    render(<LaunchConfigurationEditor value={{ id: '', name: 'M3', spawn_option_id: codex.id, model: null, effort: null, extra_args: null }} targets={[codex]} onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByLabelText('Effort')).toBeTruthy();
    expect(within(screen.getByLabelText('Effort')).getAllByRole('option').map(o => o.textContent)).toEqual(['Default', 'none', 'high']);
  });
  it('only deletes after confirmation and preserves the draft on cancellation', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    render(<LaunchConfigurationEditor value={{ id: 'launch/test', name: 'Keep me', spawn_option_id: 'claude:minimax', model: null, effort: null, extra_args: null }} targets={targets} onSave={vi.fn()} onDelete={remove} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Keep me');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });
  it('preserves a draft after a failed save and allows retry', async () => {
    let rejectSave!: (error: Error) => void;
    const save = vi.fn().mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectSave = reject; })).mockResolvedValue(undefined);
    render(<LaunchConfigurationEditor value={{ id: 'launch/test', name: 'My recipe', spawn_option_id: 'claude:minimax', model: 'MiniMax-M3', effort: null, extra_args: null }} targets={targets} onSave={save} onCancel={() => {}} />);
    expect(screen.getByRole('status').textContent).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('status').textContent).toBe('Saving configuration…');
    await act(async () => { rejectSave(new Error('Route unavailable')); });
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.getByRole('button', { name: 'Save' }).closest('fieldset')?.disabled).toBe(false);
    expect(screen.getByRole('alert').textContent).toContain('Route unavailable');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('My recipe');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  });

  it('clones a generated configuration without its ownership or snapshot', async () => {
    const original = { id: 'launch/generated', name: 'MiniMax', spawn_option_id: 'claude:minimax', model: 'MiniMax-M3', effort: null, extra_args: null, generated: { source: 'claude:minimax', catalogue_revision: 1, user_owned: false } };
    const api = { list: vi.fn().mockResolvedValue([original]), targets: vi.fn().mockResolvedValue(targets), save: vi.fn().mockResolvedValue({ ...original, id: 'launch/copy' }), remove: vi.fn() };
    render(<LaunchConfigurations api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Clone MiniMax' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('MiniMax copy');
    expect(screen.getByText('User-owned configuration')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ id: '', generated: undefined, resolved: undefined })));
    await screen.findByRole('button', { name: 'Clone MiniMax' });
  });

  it('ignores a stale list response after the data source changes', async () => {
    let settle!: (value: never[]) => void;
    const oldApi = { list: () => new Promise<never[]>(resolve => { settle = resolve; }), targets: async () => targets, save: vi.fn(), remove: vi.fn() };
    const newApi = { ...oldApi, list: async () => [{ id: 'new', name: 'Latest', spawn_option_id: 'claude:minimax', model: null, effort: null, extra_args: null }] };
    const { rerender } = render(<LaunchConfigurations api={oldApi} />);
    await waitFor(() => expect(settle).toBeTypeOf('function'));
    rerender(<LaunchConfigurations api={newApi} />);
    await screen.findByRole('button', { name: 'Edit Latest' });
    settle([]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Latest' })).not.toBeNull());
  });
  it('saves the catalogue model identity and hides unsupported effort', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<LaunchConfigurationEditor value={{ id: '', name: '', spawn_option_id: 'claude:minimax', model: null, effort: null, extra_args: null }} targets={targets} onSave={save} onCancel={() => {}} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Fast review' } });
    selectModel('MiniMax M3 (MiniMax-M3)');
    expect(screen.queryByLabelText('Effort')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: 'Fast review', model: 'MiniMax-M3', effort: null }), undefined, expect.any(Function)));
  });

  // Issue #2423: the raw inputs are progressively disclosed, but the disclosure
  // does not close over the field that blocks a save.
  it('collapses optional advanced inputs for a new ordinary setup and explains when they are needed', () => {
    render(<LaunchConfigurationEditor value={{ id: '', name: 'Fast review', spawn_option_id: targets[0].id, model: null, effort: null, extra_args: null }}
      targets={targets} onSave={vi.fn()} onCancel={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Advanced options' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(region).not.toBeNull();
    expect(region.hasAttribute('hidden')).toBe(true);
    expect(within(region).getByLabelText('Extra arguments')).toBeTruthy();
    expect(screen.getByText(/Only needed when a provider or harness wants a raw value/)).toBeTruthy();
    // The common fields stay outside the disclosure.
    expect(screen.getByLabelText('Name')).toBeTruthy();
    expect(screen.getByLabelText('Harness')).toBeTruthy();
    expect(screen.getByLabelText('Provider')).toBeTruthy();
    expect(screen.getByLabelText('Model')).toBeTruthy();
  });

  it('opens the disclosure for a configuration that already carries an advanced value', () => {
    render(<LaunchConfigurationEditor value={{ id: 'launch/verbose', name: 'Verbose', spawn_option_id: targets[0].id, model: null, effort: null, extra_args: '--json' }}
      targets={targets} onSave={vi.fn()} onCancel={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Advanced options' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(region.hasAttribute('hidden')).toBe(false);
    expect((within(region).getByLabelText('Extra arguments') as HTMLInputElement).value).toBe('--json');
  });

  it('keeps a required custom model visible and refuses to hide it behind the disclosure', () => {
    render(<LaunchConfigurationEditor value={{ id: '', name: 'Custom', spawn_option_id: targets[0].id, model: null, effort: null, extra_args: null }}
      targets={targets} onSave={vi.fn()} onCancel={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Advanced options' });
    selectModel('Custom model...');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const custom = screen.getByLabelText('Custom model') as HTMLInputElement;
    expect(custom.required).toBe(true);
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(region.hasAttribute('hidden')).toBe(false);

    // Collapsing over a required field is refused and says why.
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('custom model is required');
    expect(region.hasAttribute('hidden')).toBe(false);

    // Choosing a listed model releases the disclosure.
    selectModel('MiniMax M3 (MiniMax-M3)');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps the required endpoint and verification visible outside the disclosure', async () => {
    const codexRoute = { ...route, harness_id: 'codex', surface: 'openai' as const, base_url: 'https://api.minimax.io/v1' };
    const codex = { ...targets[0], id: 'codex:minimax', harness_id: 'codex', route: codexRoute, route_attached: false, verification_required: true };
    const verify = vi.fn().mockResolvedValue({ status: 'verified', model_id: 'MiniMax-M3', runtime: 'native-windows' });
    render(<LaunchConfigurationEditor value={{ id: '', name: 'Proxy', spawn_option_id: codex.id, model: 'MiniMax-M3', effort: null, extra_args: null }}
      targets={[codex]} onVerify={verify} onSave={vi.fn()} onCancel={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Advanced options' });
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(region.hasAttribute('hidden')).toBe(true);
    expect(region.contains(screen.getByLabelText('Provider endpoint'))).toBe(false);
    expect(region.contains(screen.getByRole('button', { name: 'Verify provider and model' }))).toBe(false);
    expect(screen.getByLabelText('Provider endpoint')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Verify provider and model' })).toBeTruthy();
  });

  it('clears the refusal notice when the provider changes', () => {
    const other = { ...targets[0], id: 'claude:other', provider_name: 'Other provider' };
    render(<LaunchConfigurationEditor value={{ id: '', name: 'Switch', spawn_option_id: targets[0].id, model: null, effort: null, extra_args: null }}
      targets={[targets[0], other]} onSave={vi.fn()} onCancel={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Advanced options' });
    selectModel('Custom model...');
    fireEvent.click(toggle);
    expect(screen.getByRole('alert').textContent).toContain('custom model is required');

    // The new provider has no custom model, so the reason for the refusal is
    // gone with it.
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: other.id } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the advanced value in the saved configuration', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<LaunchConfigurationEditor value={{ id: 'launch/verbose', name: 'Verbose', spawn_option_id: targets[0].id, model: null, effort: null, extra_args: '--json' }}
      targets={targets} onSave={save} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Verbose review' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Verbose review', extra_args: '--json' }), undefined, expect.any(Function),
    ));
  });

  it('fetches discovery catalogs through the injected launch-configuration transport', async () => {
    const nativeTarget: LaunchTarget = {
      id: 'codex', harness_id: 'codex', harness_name: 'Codex', provider_name: 'Native authentication',
      models: [], efforts: [], route_attached: false, manual_model: true, supports_model: true,
      supports_model_effort_discovery: true, supports_extra_args: true, supports_agent: false,
    };
    const existing: SpawnConfiguration = { id: 'launch/native', name: 'Native', spawn_option_id: 'codex', model: null, effort: null, extra_args: null };
    const modelCatalog = vi.fn().mockResolvedValue({
      harness_id: 'codex', effort_storage: 'separate',
      models: [{ id: 'gpt-native', name: 'GPT Native', efforts: [] }],
    });
    const api = {
      list: vi.fn().mockResolvedValue([existing]), targets: vi.fn().mockResolvedValue([nativeTarget]),
      save: vi.fn(), remove: vi.fn(), modelCatalog,
    };
    render(<LaunchConfigurations api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Native' }));

    await waitFor(() => expect(modelCatalog).toHaveBeenCalledWith('codex'));
    fireEvent.click(await screen.findByRole('button', { name: 'Model', exact: true }));
    await screen.findByRole('option', { name: /GPT Native/ });
  });

  it('saves the catalog key behind a friendly model name', async () => {
    const target: LaunchTarget = {
      id: 'catalog-cli', harness_id: 'catalog-cli', harness_name: 'Catalog CLI', provider_name: 'Native authentication',
      models: [], efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      route_attached: false, manual_model: true, supports_model: true,
      supports_model_effort_discovery: true, supports_extra_args: true, supports_agent: false,
    };
    const value: SpawnConfiguration = {
      id: 'launch/catalog-test', name: 'Catalog test', spawn_option_id: 'catalog-cli', model: null, effort: null, extra_args: null,
    };
    const modelCatalog = vi.fn().mockResolvedValue({
      harness_id: 'catalog-cli', effort_storage: 'separate', allow_unlisted_models: true,
      models: [
        { id: 'm-abcdef0123', name: 'Muse Spark 1.3', efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] },
        { id: 'm-1111111111', name: 'DeepSeek V4.1 Flash Fast', efforts: [] },
      ],
    });
    const save = vi.fn().mockResolvedValue(undefined);
    render(<LaunchConfigurationEditor value={value} targets={[target]} onSave={save} onCancel={vi.fn()} getModelCatalog={modelCatalog} />);

    await waitFor(() => expect(modelCatalog).toHaveBeenCalledWith('catalog-cli'));
    fireEvent.click(await screen.findByRole('button', { name: 'Model', exact: true }));
    fireEvent.click(await screen.findByRole('option', { name: /Muse Spark 1\.3 \(m-abcdef0123\)/ }));
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'm-abcdef0123', effort: 'high' }), undefined, expect.any(Function),
    ));
  });

});
