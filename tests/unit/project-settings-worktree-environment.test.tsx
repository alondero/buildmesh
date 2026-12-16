import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { ProjectSettingsWorktreeEnvironmentSection } from '../../src/components/Probe/ProjectSettingsWorktreeEnvironmentSection';
import type { WorktreeEnvironment } from '../../src/types/generated/WorktreeEnvironment';
import type { WorktreeEnvironmentSuggestion } from '../../src/types/generated/WorktreeEnvironmentSuggestion';
import type { ResolvedWorktreeVariable } from '../../src/types/generated/ResolvedWorktreeVariable';

const mockInvoke = vi.mocked(invoke);

const BUILT_INS: ResolvedWorktreeVariable[] = [
  { name: 'BUILDMESH_WORKTREE_SLOT', value: '1', built_in: true },
  { name: 'BUILDMESH_WORKTREE_PORT', value: '21000', built_in: true },
];

interface Backend {
  stored: WorktreeEnvironment;
  suggestion: WorktreeEnvironmentSuggestion;
  saves: WorktreeEnvironment[];
  preview: (environment: WorktreeEnvironment) => ResolvedWorktreeVariable[];
}

function installBackend(overrides: Partial<Backend> = {}): Backend {
  const backend: Backend = {
    stored: { setup_command: null, variables: [] },
    suggestion: { environment: { setup_command: null, variables: [] }, findings: [], agent_prompt: null },
    saves: [],
    preview: (environment) => [
      ...BUILT_INS,
      ...environment.variables.map((row) => ({ name: row.name, value: row.value, built_in: false })),
    ],
    ...overrides,
  };
  mockInvoke.mockImplementation(async (command: string, args?: unknown) => {
    const payload = (args ?? {}) as { environment?: WorktreeEnvironment };
    switch (command) {
      case 'get_mesh_worktree_environment':
        return backend.stored;
      case 'update_mesh_worktree_environment':
        backend.saves.push(payload.environment!);
        backend.stored = payload.environment!;
        return backend.stored;
      case 'preview_worktree_variables':
        return backend.preview(payload.environment!);
      case 'detect_mesh_worktree_environment':
        return backend.suggestion;
      default:
        throw new Error(`unexpected command ${command}`);
    }
  });
  return backend;
}

describe('worktree environment settings', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it('loads the stored settings and previews what a node receives', async () => {
    installBackend({
      stored: { setup_command: 'npm ci', variables: [{ name: 'PORT', value: '{port}' }] },
      preview: () => [...BUILT_INS, { name: 'PORT', value: '21000', built_in: false }],
    });

    render(<ProjectSettingsWorktreeEnvironmentSection meshId={7} />);

    expect(await screen.findByDisplayValue('npm ci')).toBeTruthy();
    const preview = await screen.findByTestId('worktree-variables-preview');
    await waitFor(() => expect(within(preview).getByText('PORT=21000')).toBeTruthy());
    expect(within(preview).getByText('BUILDMESH_WORKTREE_PORT=21000')).toBeTruthy();
  });

  it('saves the setup command when the field loses focus', async () => {
    const backend = installBackend();
    const user = userEvent.setup();
    render(<ProjectSettingsWorktreeEnvironmentSection meshId={7} />);

    const input = await screen.findByLabelText(/Setup command/);
    await user.type(input, 'pnpm install');
    await user.tab();

    await waitFor(() => expect(backend.saves).toHaveLength(1));
    expect(backend.saves[0]).toEqual({ setup_command: 'pnpm install', variables: [] });
  });

  it('adds a variable and saves it with the other settings', async () => {
    const backend = installBackend({
      stored: { setup_command: 'npm ci', variables: [] },
      preview: () => [...BUILT_INS, { name: 'API_PORT', value: '21000', built_in: false }],
    });
    const user = userEvent.setup();
    render(<ProjectSettingsWorktreeEnvironmentSection meshId={7} />);
    await screen.findByDisplayValue('npm ci');

    await user.click(screen.getByRole('button', { name: 'Add variable' }));
    await user.type(screen.getByLabelText('Variable 1 name'), 'API_PORT');
    await user.type(screen.getByLabelText('Variable 1 value'), '{{port}');
    await waitFor(() => expect(screen.getByText('API_PORT=21000')).toBeTruthy());
    await user.click(screen.getByRole('button', { name: 'Save variables' }));

    await waitFor(() => expect(backend.saves).toHaveLength(1));
    expect(backend.saves[0]).toEqual({
      setup_command: 'npm ci',
      variables: [{ name: 'API_PORT', value: '{port}' }],
    });
  });

  it('shows a preview rejection and holds the save until the draft changes', async () => {
    const backend = installBackend({
      preview: (environment) => {
        if (environment.variables.length > 0) {
          throw new Error('"1BAD" is not a variable name');
        }
        return BUILT_INS;
      },
    });
    const user = userEvent.setup();
    render(<ProjectSettingsWorktreeEnvironmentSection meshId={7} />);
    await screen.findByLabelText(/Setup command/);

    await user.click(screen.getByRole('button', { name: 'Add variable' }));
    await user.type(screen.getByLabelText('Variable 1 name'), '1BAD');

    expect((await screen.findByRole('alert')).textContent).toContain('"1BAD" is not a variable name');
    expect((screen.getByRole('button', { name: 'Save variables' }) as HTMLButtonElement).disabled).toBe(true);
    expect(backend.saves).toHaveLength(0);
  });

  it('applies detected suggestions beside the settings already present', async () => {
    const backend = installBackend({
      stored: { setup_command: null, variables: [{ name: 'PORT', value: '{port}' }] },
      suggestion: {
        environment: {
          setup_command: 'npm ci',
          variables: [
            { name: 'PORT', value: '{port+5}' },
            { name: 'COMPOSE_PROJECT_NAME', value: 'shop-{slot}' },
          ],
        },
        findings: [
          { kind: 'dependencies', file: 'package-lock.json', detail: 'A new worktree has no installed packages.', covered: true },
          { kind: 'fixed_port', file: 'vite.config.ts', detail: 'The Vite dev server uses port 1420 in every checkout.', covered: false },
        ],
        agent_prompt: 'Make vite.config.ts read its port from the environment.',
      },
    });
    const user = userEvent.setup();
    render(<ProjectSettingsWorktreeEnvironmentSection meshId={7} />);
    await screen.findByDisplayValue('PORT');

    await user.click(screen.getByRole('button', { name: 'Detect from project' }));
    const panel = await screen.findByTestId('worktree-environment-suggestion');
    expect(within(panel).getByText('Needs a change in the project')).toBeTruthy();
    expect(within(panel).getByText(/uses port 1420 in every checkout/)).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Copy instructions for an agent' })).toBeTruthy();

    await user.click(within(panel).getByRole('button', { name: 'Apply suggestions' }));

    await waitFor(() => expect(backend.saves).toHaveLength(1));
    expect(backend.saves[0]).toEqual({
      setup_command: 'npm ci',
      variables: [
        { name: 'PORT', value: '{port}' },
        { name: 'COMPOSE_PROJECT_NAME', value: 'shop-{slot}' },
      ],
    });
  });

  it('says so when detection finds nothing to configure', async () => {
    installBackend();
    const user = userEvent.setup();
    render(<ProjectSettingsWorktreeEnvironmentSection meshId={7} />);
    await screen.findByLabelText(/Setup command/);

    await user.click(screen.getByRole('button', { name: 'Detect from project' }));

    const panel = await screen.findByTestId('worktree-environment-suggestion');
    expect(within(panel).getByText('Nothing in this project needs per-worktree settings.')).toBeTruthy();
    expect(within(panel).queryByRole('button', { name: 'Apply suggestions' })).toBeNull();
  });
});
