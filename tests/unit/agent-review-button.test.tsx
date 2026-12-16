import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentReviewButton } from '../../src/components/AgentNodeView/AgentReviewButton';
import type { SpawnOption } from '../../src/lib/groups';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { useUIStore } from '../../src/stores/uiStore';
import { __resetHarnessLoginsForTests, publishHarnessLogins } from '../../src/hooks/useHarnessLogins';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const { trigger, list, isRunning } = vi.hoisted(() => ({ trigger: vi.fn(), list: vi.fn(), isRunning: vi.fn() }));
vi.mock('../../src/lib/tauri', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/lib/tauri')>(),
  triggerCircuitFromNode: trigger,
  listCircuits: list,
  isAgentRunning: isRunning,
}));

// The reviewer picker is now the shared Spawn Menu, whose disclosure loads the
// harness's saved Launch Configurations through the provider API.
const { listConfigurations } = vi.hoisted(() => ({ listConfigurations: vi.fn() }));
vi.mock('../../src/lib/tauri/provider', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/lib/tauri/provider')>(),
  listSpawnConfigurations: listConfigurations,
  verifyLaunchConfiguration: vi.fn(), getLaunchTargets: vi.fn().mockResolvedValue([]),
}));

function spawnOption(id: string, label: string): SpawnOption {
  return {
    id,
    label,
    icon: id,
    harness_id: id,
    provider_id: null,
    is_proxied: false,
    group_key: id,
    color: '#fff',
  };
}

/** A Proxied child of `harness` — composite id, clusters under the harness. */
function proxiedOption(id: string, label: string, harness: string): SpawnOption {
  return {
    ...spawnOption(id, label),
    harness_id: harness,
    provider_id: id.split(':')[1],
    is_proxied: true,
    group_key: harness,
  };
}

const PROVIDERS: SpawnOption[] = [
  spawnOption('claude', 'Claude Code'),
  proxiedOption('claude:minimax', 'MiniMax', 'claude'),
  spawnOption('codex', 'Codex'),
  spawnOption('terminal', 'Terminal'),
];

/** The generated Launch Configuration row `reconcile` materialises for a
 *  Spawn Option — what the shared menu's disclosure lists and picks. */
function configurationOption(id: string, name: string, spawnOptionId: string): SpawnOption {
  return {
    ...spawnOption(id, name),
    provider_id: spawnOptionId.includes(':') ? spawnOptionId.split(':')[1] : null,
    is_proxied: spawnOptionId.includes(':'),
    group_key: spawnOptionId.split(':')[0],
    harness_id: spawnOptionId.split(':')[0],
    configuration: { id, name, spawn_option_id: spawnOptionId, model: null, effort: null, extra_args: null },
  };
}

const node = { id: 42, mesh_id: 7, name: 'Fix parser', provider: 'claude', status: 'ready' } as AgentNode;

describe('agent workflow title-bar control', () => {
  beforeEach(() => {
    __resetHarnessLoginsForTests();
    trigger.mockReset().mockResolvedValue(91);
    list.mockReset().mockResolvedValue([]);
    // Default: no live agent process. Existing tests use status: 'ready' so
    // the DB status alone makes the button eligible; the liveness check is
    // only consulted for transient statuses (pending/spawning).
    isRunning.mockReset().mockResolvedValue(false);
    listConfigurations.mockReset().mockResolvedValue([]);
    seedAgentNodes([node]);
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    useUIStore.setState({ probeOpen: false, pendingCircuitRunFocus: null });
  });

  it('carries the chosen Harness Login into the review request and selection label', async () => {
    publishHarnessLogins(['default', 'work'].map(id => ({
      id, harness_id: 'codex', label: id === 'work' ? 'Work' : 'Default',
      home: `C:/codex/${id}`, is_default: id === 'default', signed_in: true,
      email: null, plan: null, same_account_as: null, sign_in: null,
    })));
    render(<AgentReviewButton node={node} providerList={PROVIDERS} />);
    await userEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Codex logins' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Work' }));
    expect(screen.queryByTestId('harness-logins')).toBeNull();
    expect(screen.getByTestId('reviewer-provider-selection').textContent).toContain('Codex · Work');
    await userEvent.click(screen.getByRole('button', { name: 'Start review' }));
    await waitFor(() => expect(trigger).toHaveBeenCalledWith(42, null, 3, 'codex', 'work'));
  });

  function renderButton(value: AgentNode = node, providers: SpawnOption[] = PROVIDERS) {
    return render(<AgentReviewButton node={value} providerList={providers} />);
  }

  // A plain shell can never reach a yielded status, so `await_source` and
  // `verdict` would park forever. The button must not mint that run.
  it('keeps the ineligible-harness control focusable and explains why without hover', async () => {
    renderButton({ ...node, provider: 'terminal' });
    const button = screen.getByRole('button', { name: 'Review unavailable — explain why' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.title).toContain('cannot report turn completion');
    const description = document.getElementById(button.getAttribute('aria-describedby') ?? '');
    expect(description?.textContent).toContain('cannot report turn completion');

    button.focus();
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard('{Enter}');

    const dialog = await screen.findByRole('dialog', { name: 'Review unavailable' });
    expect(dialog.textContent).toContain('This harness cannot report turn completion');
    expect(dialog.textContent).toContain('No review circuit will start');
    expect(trigger).not.toHaveBeenCalled();
    const openChanges = within(dialog).getByRole('button', { name: 'Open Agent Changes' });
    await waitFor(() => expect(document.activeElement).toBe(openChanges));
    fireEvent.click(openChanges);

    expect(useUIStore.getState().probeTab).toBe('review');
    expect(useMeshStore.getState().selectedMeshId).toBe(7);
    expect(useAgentNodeStore.getState().activeNodeId).toBe(42);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review unavailable' })).toBeNull());
    expect(trigger).not.toHaveBeenCalled();
  });

  it('still enables an attention-capable harness', () => {
    renderButton({ ...node, provider: 'codex' });
    const button = screen.getByRole('button', { name: 'Start review or circuit' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.title).toBe('Start review or circuit');
  });

  // Issue #1775: Cline provisions a native attention hook, so it is no longer
  // outside the review contract.
  it('enables the control for Cline after its attention hook landed', () => {
    renderButton({ ...node, provider: 'cline' });
    const button = screen.getByRole('button', { name: 'Start review or circuit' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.title).toBe('Start review or circuit');
  });

  // `AgentNode.provider` is an opaque string: it carries legacy ids and
  // user-defined harness profile ids, both of which resolve to a real executor
  // at the spawn seam. Blocking those would remove a working review from the
  // user, so the gate only fires on harnesses it can positively judge.
  it.each(['command-code', 'claude_code', '', 'my-custom-profile'])(
    'does not disable the control for the non-canonical provider id %p',
    provider => {
      renderButton({ ...node, provider });
      const button = screen.getByRole('button', { name: 'Start review or circuit' }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.title).toBe('Start review or circuit');
    },
  );

  // A harness with no hook or watcher hands off through the result file every
  // circuit prompt asks it for, so it can be reviewed and can review.
  it.each(['perch', 'deepseek'])('enables the control for the result-file harness %p', provider => {
    renderButton({ ...node, provider });
    expect((screen.getByRole('button', { name: 'Start review or circuit' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('marks the control unavailable for a Freebuff node', () => {
    renderButton({ ...node, provider: 'freebuff' });
    const button = screen.getByRole('button', { name: 'Review unavailable — explain why' }) as HTMLButtonElement;
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.title).toContain('cannot report turn completion');
  });

  it('offers a result-file harness as a reviewer in the shared menu and refuses Freebuff', () => {
    renderButton(node, [...PROVIDERS, spawnOption('cline', 'Cline'), spawnOption('perch', 'Perch'), spawnOption('freebuff', 'Freebuff')]);
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    const perch = screen.getByRole('menuitem', { name: /Perch/ });
    expect(perch.getAttribute('aria-disabled')).toBe('false');
    expect(perch.textContent).not.toContain('cannot be used as the reviewer');
    const freebuff = screen.getByRole('menuitem', { name: /Freebuff/ });
    expect(freebuff.getAttribute('aria-disabled')).toBe('true');
    expect(freebuff.textContent).toContain('cannot be used as the reviewer');
    // Issue #1775: Cline carries a hook now, so its row is pickable.
    expect(screen.getByRole('menuitem', { name: /Cline/ }).getAttribute('aria-disabled')).toBe('false');
    // Terminal stays filtered out entirely — it is not an agent.
    expect(screen.queryByRole('menuitem', { name: /Terminal/ })).toBeNull();
  });

  it('starts review for a finished agent and opens its Mesh Circuits', async () => {
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    const dialog = screen.getByRole('dialog', { name: 'Start review or circuit' });
    expect(dialog.textContent).toContain('Fix parser');
    fireEvent.change(screen.getByLabelText('Maximum review rounds'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start review' }));
    await waitFor(() => expect(trigger).toHaveBeenCalledWith(42, null, 5, null, undefined));
    await waitFor(() => expect(useUIStore.getState().probeTab).toBe('circuits'));
    expect(useMeshStore.getState().selectedMeshId).toBe(7);
    expect(useAgentNodeStore.getState().activeNodeId).toBe(42);
  });

  it('parametersises the reviewer provider from the shared menu', async () => {
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Codex/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start review' }));
    await waitFor(() => expect(trigger).toHaveBeenCalledWith(42, null, 3, 'codex', undefined));
  });

  it.each(['0', '11', '1.5', ''])('refuses an invalid review round limit %p', value => {
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    fireEvent.change(screen.getByLabelText('Maximum review rounds'), { target: { value } });
    const start = screen.getByRole('button', { name: 'Start review' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(start);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('themes its dropdowns with a defined surface token (regression: bg-surface-raised)', () => {
    // bg-surface-raised was never declared in @theme, so Tailwind v4 emitted
    // no CSS for it: the native controls fell back to the OS white field while
    // inheriting the app's light text — light-on-white in the dark theme.
    // Hold the circuit load pending so its resolved-state update can't land
    // outside act() — this test only inspects the rendered class names.
    list.mockImplementation(() => new Promise(() => {}));
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    const controls = [
      screen.getByLabelText('Workflow'),
      screen.getByLabelText('Maximum review rounds'),
    ];
    for (const control of controls) {
      expect(control.className).not.toContain('bg-surface-raised');
      expect(control.className).toContain('bg-bg-input');
      expect(control.className).toContain('text-text-primary');
    }
  });

  it('renders the shared harness-grouped menu and forwards a Launch Configuration pick', async () => {
    // The reviewer picker reuses the one Spawn Menu (ADR-0016) rather than a
    // native <select>: harness parents at the top, saved configurations in the
    // disclosure. A proxied route is reachable through its generated recipe —
    // exactly as on every other spawn surface.
    listConfigurations.mockResolvedValue([
      { id: 'launch/claude:minimax', name: 'MiniMax', spawn_option_id: 'claude:minimax', model: null, effort: null, extra_args: null },
    ]);
    renderButton(node, [...PROVIDERS, configurationOption('launch/claude:minimax', 'MiniMax', 'claude:minimax')]);
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    const menu = screen.getByRole('menu', { name: 'Select a provider' });
    expect(within(menu).getAllByRole('menuitem').map(item => item.getAttribute('data-spawn-id')))
      .toEqual(['__default', 'claude', 'codex']);
    await userEvent.click(screen.getByRole('button', { name: 'Claude Code configurations' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'MiniMax' }));
    // Picking from the flyout dismisses it, like every other menu surface;
    // the inline picker itself stays so the choice can be revised.
    expect(screen.queryByTestId('spawn-configurations')).toBeNull();
    // The configuration id is what reaches the backend, where it becomes the
    // launch *selection*: `launch_configurations::resolve` applies the recipe's
    // model and effort ahead of the harness's Mesh/application cascade (pinned
    // by the Rust test `native_configuration_resolves_selected_values_before_defaults`).
    expect(screen.getByTestId('reviewer-provider-selection').textContent).toBe('MiniMax');
    fireEvent.click(screen.getByRole('button', { name: 'Start review' }));
    await waitFor(() => expect(trigger).toHaveBeenCalledWith(42, null, 3, 'launch/claude:minimax', undefined));
  });

  it('returns focus to the harness row after a keyboard pick from a configuration flyout', async () => {
    listConfigurations.mockResolvedValue([
      { id: 'launch/claude:minimax', name: 'MiniMax', spawn_option_id: 'claude:minimax', model: null, effort: null, extra_args: null },
    ]);
    renderButton(node, [...PROVIDERS, configurationOption('launch/claude:minimax', 'MiniMax', 'claude:minimax')]);
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    const harness = screen.getByRole('menuitem', { name: 'Claude Code', exact: true });
    harness.focus();
    await userEvent.keyboard('{ArrowRight}');
    await screen.findByRole('menuitem', { name: 'MiniMax' });
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByTestId('spawn-configurations')).toBeNull();
    expect(screen.getByTestId('reviewer-provider-selection').textContent).toBe('MiniMax');
    expect(document.activeElement).toBe(harness);
  });

  it('sends a cross-harness pick without warning about the model', async () => {
    // #1690: a cross-harness pick resolves model and effort from the picked
    // harness's own configuration, so it must not be presented as risky, and
    // the source agent's harness must not gate the choice.
    renderButton({ ...node, provider: 'claude' });
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    expect(screen.getByRole('menuitem', { name: /Codex/ })).toBeTruthy();
    expect(screen.queryByText(/#1690/)).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: /Codex/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start review' }));
    await waitFor(() => expect(trigger).toHaveBeenCalledWith(42, null, 3, 'codex', undefined));
  });

  it('resets the reviewer provider when the dialog is reopened', async () => {
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Codex/ }));
    expect(screen.getByTestId('reviewer-provider-selection').textContent).toBe('Codex');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    expect(screen.getByTestId('reviewer-provider-selection').textContent).toBe('default reviewer');
    fireEvent.click(screen.getByRole('button', { name: 'Start review' }));
    await waitFor(() => expect(trigger).toHaveBeenCalledWith(42, null, 3, null, undefined));
  });

  it('offers saved manual Circuits and passes the selected id', async () => {
    list.mockResolvedValue([
      { id: 3, name: 'My workflow', graph_json: JSON.stringify({ nodes: [{ id: 'trigger', type: { type: 'manual' } }], edges: [] }) },
      { id: 4, name: 'Interval only', graph_json: JSON.stringify({ nodes: [{ id: 'trigger', type: { type: 'interval', interval_seconds: 60 } }], edges: [] }) },
    ]);
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    await screen.findByRole('option', { name: 'My workflow' });
    expect(screen.queryByRole('option', { name: 'Interval only' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Workflow'), { target: { value: '3' } });
    // An authored Circuit carries its reviewer provider in its graph, so the
    // picker is not offered — the flag below only proves the value sent is null,
    // not that the control is hidden.
    expect(screen.queryByRole('menu', { name: 'Select a provider' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start Circuit' }));
    await waitFor(() => expect(trigger).toHaveBeenCalledWith(42, 3, 3, null, undefined));
  });

  it('keeps an actionable backend error in the dialog', async () => {
    trigger.mockRejectedValue('Resume the agent before starting a review.');
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start review' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Resume the agent');
    expect(screen.getByRole('dialog')).not.toBeNull();
  });

  it('opens the active run instead of starting a duplicate', () => {
    useAgentNodeStore.setState({ circuitOwnerships: { 42: { node_id: 42, run_id: 91, circuit_id: 3, circuit_name: 'Review', state: 'running' } } });
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    fireEvent.click(screen.getByRole('button', { name: 'View circuit run #91' }));
    expect(trigger).not.toHaveBeenCalled();
    expect(useUIStore.getState().probeTab).toBe('circuits');
    // The probe opens focused on this exact run.
    expect(useUIStore.getState().pendingCircuitRunFocus).toBe(91);
  });

  it('offers cancellation instead of a competing form for an active run', async () => {
    useAgentNodeStore.setState({ circuitOwnerships: { 42: { node_id: 42, run_id: 91, circuit_id: 3, circuit_name: 'Review', state: 'paused' } } });
    const { cancelCircuitRun } = await import('../../src/lib/tauri');
    const cancel = vi.spyOn(await import('../../src/lib/tauri'), 'cancelCircuitRun').mockResolvedValue();
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Start review or circuit' }));
    expect(screen.queryByRole('button', { name: 'Start review' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel active workflow' }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith(91));
    cancel.mockRestore();
    void cancelCircuitRun;
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('does not let terminal %s history enable an ineligible node', state => {
    useAgentNodeStore.setState({ circuitOwnerships: {
      42: { node_id: 42, run_id: 91, circuit_id: 3, circuit_name: 'Review', state },
    } });
    renderButton({ ...node, status: 'error' });
    expect((screen.getByRole('button', { name: 'Review unavailable — explain why' }) as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
  });

  it.each(['suspended', 'archived', 'error'])('marks starting unavailable for %s agents with the resume reason', status => {
    renderButton({ ...node, status: status as AgentNode['status'] });
    const button = screen.getByRole('button', { name: 'Review unavailable — explain why' }) as HTMLButtonElement;
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.title).toBe('Resume this agent before starting a review.');
  });

  it('explains a resume-required state and still offers Agent Changes', () => {
    renderButton({ ...node, status: 'suspended' });
    fireEvent.click(screen.getByRole('button', { name: 'Review unavailable — explain why' }));
    const dialog = screen.getByRole('dialog', { name: 'Review unavailable' });
    expect(dialog.textContent).toContain('Resume this agent before starting a review.');
    expect(within(dialog).getByRole('button', { name: 'Open Agent Changes' })).toBeTruthy();
    expect(trigger).not.toHaveBeenCalled();
  });

  it('does not offer Agent Changes for an archived node that navigation cannot focus', () => {
    renderButton({ ...node, status: 'archived' });
    fireEvent.click(screen.getByRole('button', { name: 'Review unavailable — explain why' }));
    const dialog = screen.getByRole('dialog', { name: 'Review unavailable' });
    expect(dialog.textContent).toContain('Resume this agent before starting a review.');
    expect(within(dialog).queryByRole('button', { name: 'Open Agent Changes' })).toBeNull();
  });

  // Liveness-based eligibility: the backend's `trigger_circuit_from_node`
  // gate trusts `PROCESS_REGISTRY.is_alive()` over the DB status. A node whose
  // row is still `pending`/`spawning` (in-flight, or stranded by an upstream
  // fire-and-forget swallow) is still eligible if its PTY reader is actually
  // registered — see commands::circuit::trigger_circuit_from_node.
  it.each(['pending', 'spawning'])('enables a %s node whose process is alive', async status => {
    isRunning.mockResolvedValue(true);
    renderButton({ ...node, status: status as AgentNode['status'] });
    // The hook polls the backend; wait for the resolution to land.
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Start review or circuit' }) as HTMLButtonElement).getAttribute('aria-disabled')).toBeNull();
    });
  });

  it.each(['pending', 'spawning'])('keeps a %s node unavailable while its process is not yet alive', status => {
    isRunning.mockResolvedValue(false);
    renderButton({ ...node, status: status as AgentNode['status'] });
    // Default mock returns false synchronously, so the initial state shows disabled.
    expect((screen.getByRole('button', { name: 'Review unavailable — explain why' }) as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
  });

  it('does not poll liveness once the node reaches a terminal status', async () => {
    // A `running` row is eligible purely by status; the liveness check is
    // only consulted while the status is transient. Pin this so a future
    // refactor doesn't waste IPC on every button render.
    const callCount = { n: 0 };
    isRunning.mockImplementation(() => {
      callCount.n += 1;
      return Promise.resolve(true);
    });
    renderButton({ ...node, status: 'running' });
    // Let any pending microtask resolve so we can compare counts after.
    await Promise.resolve();
    expect(callCount.n).toBe(0);
  });
});
