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

  it('reveals the full long request on pointer activation without sending a response', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    const onFinish = vi.fn();
    const longDescription =
      'Sample permission: run npm install and execute the repository build script in /home/user/buildmesh';
    render(
      <SemanticTurnBanner
        turn={{ node_id: 2, kind: 'command_confirmation', description: longDescription }}
        isActive
        onResolve={onResolve}
        onFinish={onFinish}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Show full details' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    await user.click(toggle);

    expect(onResolve).not.toHaveBeenCalled();
    expect(onFinish).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const controlsId = toggle.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const region = document.getElementById(controlsId!);
    expect(region?.textContent).toContain(longDescription);
    expect(document.activeElement).toBe(toggle);

    await user.click(screen.getByRole('button', { name: 'Hide full details' }));
    expect(onResolve).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Show full details' }).getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(controlsId!)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Show full details' }));
  });

  it('does not let a disclosure click activate the surrounding card', async () => {
    const user = userEvent.setup();
    const onCardClick = vi.fn();
    render(
      <div onClick={onCardClick}>
        <SemanticTurnBanner
          turn={{ node_id: 2, kind: 'permission_request', description: 'Allow edit: src/lib/auth.ts' }}
          isActive
          onResolve={vi.fn()}
          onFinish={vi.fn()}
        />
      </div>,
    );

    await user.click(screen.getByRole('button', { name: 'Show full details' }));
    expect(screen.getByRole('button', { name: 'Hide full details' })).toBeTruthy();
    expect(onCardClick).not.toHaveBeenCalled();
  });

  it('toggles the full details with keyboard Enter and Space without approving', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    render(
      <SemanticTurnBanner
        turn={{ node_id: 2, kind: 'permission_request', description: 'Allow edit: a/very/long/path/to/auth.ts' }}
        isActive
        onResolve={onResolve}
        onFinish={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Show full details' });
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(onResolve).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(onResolve).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(toggle);

    await user.keyboard(' ');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(onResolve).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle);
    expect(onResolve).not.toHaveBeenCalled();
  });

  it('wraps long unbroken and multiline descriptions inside the expanded region', async () => {
    const user = userEvent.setup();
    const description = 'Run:/home/user/verylongpathwithoutspaces/buildmesh-repository-script\nsecond line: npm test';
    render(
      <SemanticTurnBanner
        turn={{ node_id: 2, kind: 'command_confirmation', description }}
        isActive
        onResolve={vi.fn()}
        onFinish={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Show full details' }));
    const toggle = screen.getByRole('button', { name: 'Hide full details' });
    const region = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(region?.textContent).toContain(description);
    const body = region?.querySelector('p');
    expect(body?.className).toContain('whitespace-pre-wrap');
    expect(body?.className).toContain('[overflow-wrap:anywhere]');
  });

  it('keeps the decision pending after inspection and still sends Approve once', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    render(
      <SemanticTurnBanner
        turn={{ node_id: 2, kind: 'command_confirmation', description: 'Run: npm install in /home/user/buildmesh' }}
        isActive
        onResolve={onResolve}
        onFinish={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Show full details' }));
    await user.click(screen.getByRole('button', { name: 'Hide full details' }));
    expect(onResolve).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Approve (Y)' }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenLastCalledWith('y\r');
  });

  it('collapses expanded details when the request is replaced', async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    const first = (
      <SemanticTurnBanner
        turn={{ node_id: 2, kind: 'permission_request', description: 'First request: allow edit of src/first.ts' }}
        isActive
        onResolve={onResolve}
        onFinish={vi.fn()}
      />
    );
    const { rerender } = render(first);

    await user.click(screen.getByRole('button', { name: 'Show full details' }));
    const expandedToggle = screen.getByRole('button', { name: 'Hide full details' });
    const expandedRegionId = expandedToggle.getAttribute('aria-controls');
    expect(expandedRegionId).toBeTruthy();

    rerender(
      <SemanticTurnBanner
        turn={{ node_id: 2, kind: 'permission_request', description: 'Second request: allow edit of src/second.ts' }}
        isActive
        onResolve={onResolve}
        onFinish={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Show full details' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(expandedRegionId!)).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Second request: allow edit of src/second.ts');
    expect(screen.getByRole('status').textContent).not.toContain('First request: allow edit of src/first.ts');
  });

  it('states explicitly when no further request details were provided', async () => {
    const user = userEvent.setup();
    render(
      <SemanticTurnBanner
        turn={{ node_id: 2, kind: 'permission_request', description: '   ' }}
        isActive
        onResolve={vi.fn()}
        onFinish={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Show full details' }));
    const toggle = screen.getByRole('button', { name: 'Hide full details' });
    const region = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(region?.textContent).toContain('No further details were provided');
    expect(region?.textContent).toContain('terminal');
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
