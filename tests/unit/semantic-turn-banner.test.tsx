import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { describe, expect, it, vi } from 'vitest';
import { SemanticTurnBanner } from '../../src/components/AgentNodeView/SemanticTurnBanner';

describe('SemanticTurnBanner', () => {
  it('resolves a permission request and re-enables buttons when the action settles', async () => {
    const user = userEvent.setup();
    let finishAction!: () => void;
    const action = new Promise<void>((resolve) => { finishAction = resolve; });
    const onResolve = vi.fn(() => action);
    render(
      <SemanticTurnBanner
        turn={{ node_id: 7, kind: 'permission_request', description: 'Allow edit: src/lib/auth.ts' }}
        isActive
        onResolve={onResolve}
        onFinish={vi.fn()}
      />,
    );

    expect(screen.getByRole('status').textContent).toContain('Allow edit: src/lib/auth.ts');
    expect(screen.getByText('Allow edit: src/lib/auth.ts').className).toContain('truncate');

    await user.click(screen.getByRole('button', { name: 'Allow (Y)' }));
    expect(onResolve).toHaveBeenLastCalledWith('y\r');
    expect((screen.getByRole('button', { name: 'Allow (Y)' }) as HTMLButtonElement).disabled).toBe(true);

    finishAction();
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Allow (Y)' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('re-enables resolution buttons after the action rejects', async () => {
    const user = userEvent.setup();
    let rejectAction!: (error: Error) => void;
    const action = new Promise<void>((_resolve, reject) => { rejectAction = reject; });
    action.catch(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onResolve = vi.fn(() => action);
    render(
      <SemanticTurnBanner
        turn={{ node_id: 7, kind: 'permission_request', description: 'Allow edit: src/lib/auth.ts' }}
        isActive
        onResolve={onResolve}
        onFinish={vi.fn()}
      />,
    );

    try {
      await user.click(screen.getByRole('button', { name: 'Allow (Y)' }));
      expect((screen.getByRole('button', { name: 'Allow (Y)' }) as HTMLButtonElement).disabled).toBe(true);

      rejectAction(new Error('write failed'));
      await waitFor(() => {
        expect((screen.getByRole('button', { name: 'Allow (Y)' }) as HTMLButtonElement).disabled).toBe(false);
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it('re-enables Continue after finishing rejects', async () => {
    const user = userEvent.setup();
    let rejectAction!: (error: Error) => void;
    const action = new Promise<void>((_resolve, reject) => { rejectAction = reject; });
    action.catch(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onFinish = vi.fn(() => action);
    render(
      <SemanticTurnBanner
        turn={{ node_id: 9, kind: 'turn_finished', description: 'Implemented the auth guard.' }}
        isActive
        onResolve={vi.fn()}
        onFinish={onFinish}
      />,
    );

    try {
      await user.click(screen.getByRole('button', { name: 'Continue (Enter)' }));
      expect((screen.getByRole('button', { name: 'Continue (Enter)' }) as HTMLButtonElement).disabled).toBe(true);

      rejectAction(new Error('clear failed'));
      await waitFor(() => {
        expect((screen.getByRole('button', { name: 'Continue (Enter)' }) as HTMLButtonElement).disabled).toBe(false);
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it('uses command copy and ignores accelerators when the node is not active', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    render(
      <SemanticTurnBanner
        turn={{ node_id: 8, kind: 'command_confirmation', description: 'Run: npm test -- --coverage' }}
        isActive={false}
        onResolve={onResolve}
        onFinish={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Approve (Y)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny (N)' })).toBeTruthy();
    await user.keyboard('y');
    expect(onResolve).not.toHaveBeenCalled();
  });

  it('continues from a finished turn with Enter', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    const onFinish = vi.fn();
    render(
      <SemanticTurnBanner
        turn={{ node_id: 9, kind: 'turn_finished', description: 'Implemented the auth guard.' }}
        isActive
        onResolve={onResolve}
        onFinish={onFinish}
      />,
    );

    await user.click(screen.getByRole('status'));
    await user.keyboard('{Enter}');
    expect(onFinish).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Continue (Enter)' })).toBeTruthy();
  });

  it('reads banner totals from the counts-only command, not the full diff', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ additions: 12, deletions: 3 });
    render(
      <SemanticTurnBanner
        turn={{ node_id: 11, kind: 'turn_finished', description: 'Tightened the parser.' }}
        isActive
        onResolve={vi.fn()}
        onFinish={vi.fn()}
      />,
    );

    expect(await screen.findByText('Tightened the parser. (+12 -3)')).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('diff_node_counts_against_base', { nodeId: 11 });
    expect(invoke).not.toHaveBeenCalledWith('diff_node_against_base', expect.anything());
  });
});
