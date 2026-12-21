import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NodeItem } from '../../src/components/Sidebar/NodeItem';
import { getMeshColor } from '../../src/lib/meshColors';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { bareLaunchSnapshot, namedLaunchConfiguration } from './helpers/launchConfiguration';
import type { AgentNode } from '../../src/types/generated/AgentNode';

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 10,
    mesh_id: 3,
    name: 'node-a',
    path: '/tmp/m',
    branch: 'main',
    env: 'wsl',
    provider: 'anthropic',
    status: 'running',
    use_worktree: false,
    created_at: '2026-01-01',
    ...overrides,
  };
}

const meshColor = getMeshColor(3);

describe('NodeItem', () => {
  // The row owns its active bit via the store (issue #1748) — reset it so
  // an `activeNodeId` seeded by one test can't leak into the next.
  beforeEach(() => {
    useAgentNodeStore.setState({ activeNodeId: null });
  });

  it('renders the node name and a status icon with a label', () => {
    render(<NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByText('node-a')).toBeTruthy();
    expect(screen.getByTitle('Running')).toBeTruthy();
  });

  it('includes the frozen launch configuration in the provider icon tooltip', () => {
    render(<NodeItem node={makeNode({ provider: 'opencode', launch_configuration: namedLaunchConfiguration() })} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByTitle('opencode | [GO] Iceman Contributor Free')).toBeTruthy();
  });

  it('keeps an automatic bare-launch snapshot provider-only in the provider icon tooltip', () => {
    render(<NodeItem node={makeNode({ provider: 'opencode', launch_configuration: bareLaunchSnapshot() })} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByTitle('opencode')).toBeTruthy();
    expect(screen.queryByTitle('opencode | OpenCode')).toBeNull();
  });

  it('exposes the node id for e2e selectors', () => {
    const { container } = render(<NodeItem node={makeNode({ id: 99 })} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(container.querySelector('[data-session-id="99"]')).toBeTruthy();
  });

  it('marks the active node with the selection surface', () => {
    useAgentNodeStore.setState({ activeNodeId: 10 });
    const { container } = render(<NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(container.querySelector('[data-session-item]')!.className).toContain('bg-bg-selection');
  });

  it('calls onSelectNode with the row ids when clicked', async () => {
    const onSelectNode = vi.fn();
    render(<NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={onSelectNode} onDeleteNode={() => {}} />);
    await userEvent.click(screen.getByText('node-a'));
    expect(onSelectNode).toHaveBeenCalledWith(10, 3, true);
  });

  it('selects a node with Enter or Space and keeps F2 available for renaming', async () => {
    const user = userEvent.setup();
    const onSelectNode = vi.fn();
    render(<NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={onSelectNode} onDeleteNode={() => {}} />);
    const select = screen.getByRole('button', { name: 'Select node-a' });
    select.focus();
    await user.keyboard('{Enter} ');
    expect(onSelectNode).toHaveBeenCalledTimes(2);
    expect(onSelectNode).toHaveBeenLastCalledWith(10, 3, false);
    expect(screen.queryByRole('textbox')).toBeNull();
    await user.keyboard('{F2}');
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Rename node-a' }));
    expect(onSelectNode).toHaveBeenCalledTimes(2);
  });

  it('calls onDeleteNode when the delete button is clicked', () => {
    const onDeleteNode = vi.fn();
    render(<NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={onDeleteNode} />);
    fireEvent.click(screen.getByTitle('Delete node'));
    expect(onDeleteNode).toHaveBeenCalledTimes(1);
  });

  it('draws each status as one glyph in the same size box so rows align down the sidebar', () => {
    // jsdom can't measure layout, so assert className structure. Every status
    // must share one fixed box; the shape (fill style) is what changes.
    const sizeBoxes = new Set<string>();
    for (const [status, label, shape] of [
      ['running', 'Running', 'solid'],
      ['idle', 'Idle', 'ring'],
      ['pending', 'Starting…', 'dashed'],
      ['awaiting_input', 'Needs attention', 'target'],
      ['error', 'Error', 'cross'],
      ['lost', 'Lost', 'slash'],
      ['suspended', 'Suspended', 'half'],
      ['ready', 'Ready', 'target'],
      ['completed', 'PR opened', 'target'],
      ['archived', 'Archived', 'thin'],
    ] as const) {
      const { container, unmount } = render(
        <NodeItem
          node={makeNode({ status })}
          meshColor={meshColor}
          onSelectNode={() => {}}
          onDeleteNode={() => {}}
        />,
      );
      const glyph = screen.getByRole('img', { name: label });
      expect(glyph.getAttribute('data-shape'), `status=${status}`).toBe(shape);
      expect(container.querySelectorAll('[data-testid="node-status-glyph"]'), `status=${status}`).toHaveLength(1);
      sizeBoxes.add(glyph.className.replace(/\b(status-\S+|text-\S+|animate-\S+)\b/g, '').replace(/\s+/g, ' ').trim());
      unmount();
    }
    expect(sizeBoxes.size).toBe(1);
    expect([...sizeBoxes][0]).toContain('h-5 w-5');
  });

  it('no longer draws a separate text status dot', () => {
    const { container } = render(<NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    for (const dot of ['●', '○', '◌', '✓', '✗', '⊘', '⏸']) {
      expect(container.textContent, dot).not.toContain(dot);
    }
  });

  // Issue #1293 — `hover:brightness-125` is `filter: brightness(...)`,
  // which creates a containing block for `position:fixed` descendants
  // and breaks any overlay mounted inside the row. The row now uses
  // CSS-variable-driven background swaps instead. Pin the absence of
  // the filter utility AND the presence of the variable hooks so a
  // future revert to `brightness` (or an "easier" Tailwind class) is
  // caught at unit-test time.
  describe('inactive row hover uses a surface token, not filter (issue #1293)', () => {
    it('does not include any Tailwind brightness/filter utility on the row', () => {
      const { container } = render(
        <NodeItem
          node={makeNode()}
          meshColor={meshColor}

          onSelectNode={() => {}}
          onDeleteNode={() => {}}
        />,
      );
      const row = container.querySelector('[data-session-item]')!;
      // No `brightness-*` (filter-based) class — `filter` creates a
      // containing block for `position:fixed` and breaks overlays.
      expect(row.className).not.toMatch(/\bbrightness-/);
      // No explicit `filter-*` Tailwind utility either (defensive —
      // we only need to flag the brightness case but a future
      // filter-based hover would also retarget `fixed`).
      expect(row.className).not.toMatch(/\bfilter-/);
    });

    it('carries no mesh tint, so the selected row is the only filled one', () => {
      const { container } = render(
        <NodeItem
          node={makeNode()}
          meshColor={meshColor}

          onSelectNode={() => {}}
          onDeleteNode={() => {}}
        />,
      );
      const row = container.querySelector<HTMLElement>('[data-session-item]')!;
      expect(row.style.getPropertyValue('--mesh-bg')).toBe('');
      expect(row.className).toContain('hover:bg-bg-card-hover');
      expect(row.className).not.toContain('bg-bg-selection');
    });
  });

  it('adds the Circuit orbit to the same glyph only while the node is piloted', () => {
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    const { container, rerender } = render(
      <NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />,
    );
    expect(container.querySelector('[data-orbit]')).toBeNull();

    useAgentNodeStore.setState({ circuitOwnerships: {10: { node_id: 10, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'running', parent_node_id: null }} });
    rerender(<NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByRole('img', { name: 'Running. Circuit active' }).querySelector('[data-orbit="comet"]')).toBeTruthy();
    expect(container.querySelectorAll('[data-testid="node-status-glyph"]')).toHaveLength(1);
  });

  it('uses Circuit ownership for the terminal Done orbit', () => {
    useAgentNodeStore.setState({ circuitOwnerships: {
      10: { node_id: 10, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'completed', parent_node_id: null },
    } });
    const { container } = render(<NodeItem node={makeNode({ status: 'completed' })} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByRole('img', { name: 'PR opened. Circuit done' })).toBeTruthy();
    expect(container.querySelector('[data-orbit]')?.getAttribute('data-orbit')).toBe('closed');
  });

  it('does not suppress lost-conversation recovery for terminal Circuit history', () => {
    const node = makeNode({ status: 'suspended', cli_session_id: '' });
    useAgentNodeStore.setState({ circuitOwnerships: {
      10: { node_id: 10, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'completed', parent_node_id: null },
    } });
    render(<NodeItem node={node} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByRole('img', { name: 'Missing session ID' })).toBeTruthy();
  });

  it('shows the missing session warning as a glyph without the words "No session"', () => {
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    render(<NodeItem node={makeNode({ status: 'suspended', cli_session_id: '' })} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByRole('img', { name: 'Missing session ID' })).toBeTruthy();
    expect(screen.queryByText('No session')).toBeNull();
  });

  it('uses the same waiting and failure presentations as the canvas header', () => {
    useAgentNodeStore.setState({ circuitOwnerships: {10: { node_id: 10, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'running', parent_node_id: null }} });
    const { container, rerender } = render(<NodeItem node={makeNode({ status: 'awaiting_input' })} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByRole('img', { name: 'Needs attention. Circuit waiting' })).toBeTruthy();
    expect(container.querySelector('[data-orbit]')?.getAttribute('data-orbit')).toBe('half');

    useAgentNodeStore.setState({ circuitOwnerships: {10: { node_id: 10, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'failed', parent_node_id: null }} });
    rerender(<NodeItem node={makeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);
    expect(screen.getByRole('img', { name: 'Running. Circuit needs attention' })).toBeTruthy();
    expect(container.querySelector('[data-orbit]')?.getAttribute('data-orbit')).toBe('dashed');
  });
});

describe('NodeItem durable node identity (issue #2987)', () => {
  const writeText = vi.fn();

  beforeEach(() => {
    useAgentNodeStore.setState({ activeNodeId: null, circuitOwnerships: {} });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    writeText.mockReset().mockResolvedValue(undefined);
  });

  const renamedWorktreeNode = () => makeNode({
    id: 21,
    name: 'lanky-knotty-bank',
    path: '/repos/demo',
    branch: 'origin/main',
    use_worktree: true,
    worktree_name: 'upgraded-nipping-buzzard',
    worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
  });

  it('keeps the branch slug off the row of a renamed worktree node', () => {
    render(<NodeItem node={renamedWorktreeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);

    expect(screen.getByText('lanky-knotty-bank')).toBeTruthy();
    expect(screen.queryByTestId('node-item-identity')).toBeNull();
    expect(screen.queryByText('branch: upgraded-nipping-buzzard')).toBeNull();
  });

  it('copies the branch slug from the row context menu without selecting the node', async () => {
    const onSelectNode = vi.fn();
    const { container } = render(<NodeItem node={renamedWorktreeNode()} meshColor={meshColor} onSelectNode={onSelectNode} onDeleteNode={() => {}} />);

    fireEvent.contextMenu(container.querySelector('[data-session-item]')!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy branch name' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('upgraded-nipping-buzzard'));
    expect(onSelectNode).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('places Copy branch name last in the row menu keyboard order', async () => {
    const user = userEvent.setup();
    const { container } = render(<NodeItem node={renamedWorktreeNode()} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />);

    fireEvent.contextMenu(container.querySelector('[data-session-item]')!);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(screen.getByTestId('context-copy-branch'));
    expect(screen.getByTestId('context-copy-branch').getAttribute('tabindex')).toBe('0');
  });

  it('offers Copy branch name in the row menu only for worktree nodes', () => {
    const manual = makeNode({
      id: 22,
      name: 'Security review follow-up',
      use_worktree: true,
      worktree_name: 'bold-keen-brook',
      worktree_path: '/repos/demo/.worktrees/bold-keen-brook',
    });
    const worktreeRender = render(
      <NodeItem node={manual} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />,
    );
    expect(screen.getByText('Security review follow-up')).toBeTruthy();
    expect(screen.queryByTestId('node-item-identity')).toBeNull();
    fireEvent.contextMenu(worktreeRender.container.querySelector('[data-session-item]')!);
    expect(screen.getByTestId('context-copy-branch').textContent).toBe('Copy branch name');
    worktreeRender.unmount();

    const rootRender = render(
      <NodeItem node={makeNode({ id: 23, name: 'root-agent', use_worktree: false })} meshColor={meshColor} onSelectNode={() => {}} onDeleteNode={() => {}} />,
    );
    expect(screen.getByText('root-agent')).toBeTruthy();
    expect(screen.queryByTestId('node-item-identity')).toBeNull();
    fireEvent.contextMenu(rootRender.container.querySelector('[data-session-item]')!);
    expect(screen.getByTestId('pin-toggle')).toBeTruthy();
    expect(screen.queryByTestId('context-copy-branch')).toBeNull();
  });
});
