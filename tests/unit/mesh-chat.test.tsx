import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MeshChat } from '../../src/components/Mesh/MeshChat';
import { useMeshStore } from '../../src/stores/meshStore';
import { useCompanionStore } from '../../src/stores/companionStore';
import { useMeshRooms, postMessage, reportPullRequest, updateComposer, watchMeshRooms } from '../../src/stores/meshRoomStore';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import { lookupOpenPrForNode } from '../../src/hooks/useOpenPr';
import type { OpenPr } from '../../src/lib/tauri/github';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useUIStore } from '../../src/stores/uiStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { makeAgentNode } from './helpers/makeAgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { CompanionTask } from '../../src/types/generated/CompanionTask';

const handoverToAgent = vi.hoisted(() => vi.fn(async () => null as string | null));
vi.mock('../../src/lib/tauri/agent', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/agent')>()),
  handoverToAgent,
}));
const executeCompanionPrompt = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/tauri/agentNode', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/agentNode')>()),
  getNodeGlance: vi.fn(async () => ({ transcript: null, observed_at_ms: 0 })),
}));
const getOpenPrForNode = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/tauri/github', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/github')>()),
  getOpenPrForNode,
}));
vi.mock('../../src/lib/tauri/companion', () => ({
  getCompanionTask: vi.fn(async () => null),
  executeCompanionPrompt,
  cancelCompanionTask: vi.fn(async () => {}),
  respondCompanionConfirmation: vi.fn(async () => {}),
}));

const mesh: Mesh = {
  id: 1, name: 'buildmesh', path: '/repo/buildmesh', layout: 'grid', position: 0, created_at: '2026-01-01',
  build_command: null, run_command: null, model: null, effort: null, use_worktree: false, worktree_mode: null,
  default_provider: null, base_ref: 'main', scratchpad: '', sandbox: false, pre_spawn_pool_size: 0, color: null,
  root_build_command: null, root_run_command: null, circuit_run_capacity: 2, worktree_directory: null,
};

const companionTask = (overrides: Partial<CompanionTask> = {}): CompanionTask => ({
  id: 'task-1', generation: 1, revision: 1, prompt: 'p', status: 'completed', steps: [],
  confirmation: null, response: 'Done.', error: null, navigation: null, mesh_id: 1, ...overrides,
});

function seedNodes() {
  seedAgentNodes([
    makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude' }),
    makeAgentNode({ id: 3, mesh_id: 1, position: 1, name: 'diff-panel-refactor', provider: 'codex' }),
    makeAgentNode({ id: 4, mesh_id: 1, position: 2, name: 'shell', provider: 'terminal' }),
  ]);
}

function type(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

function inputBox() {
  return screen.getByRole('textbox', { name: 'Message', exact: true });
}

beforeEach(() => {
  localStorage.clear();
  getOpenPrForNode.mockReset().mockResolvedValue({ pr: null, remote_state: 'github' });
  handoverToAgent.mockReset().mockResolvedValue(null);
  executeCompanionPrompt.mockReset().mockImplementation(async (prompt: string, meshId?: number) =>
    companionTask({ prompt, mesh_id: meshId ?? null }));
  useMeshStore.setState({ meshes: [mesh], meshesById: new Map([[1, mesh]]), selectedMeshId: 1 });
  useCompanionStore.setState({ task: null, visible: false, starting: false, error: null });
  useMeshRooms.setState({ rooms: {}, nodeNames: {}, readAt: {}, openPrs: {} });
  updateComposer(1, { draft: '', sending: false, error: '' });
  useUIStore.setState({ viewMode: 'chat', lastNonSingleMode: 'mesh' });
  seedNodes();
  Element.prototype.scrollIntoView = vi.fn();
});

describe('MeshChat mention menu', () => {
  it('opens the menu above the chat bar when typing @, excluding terminal nodes', () => {
    render(<MeshChat />);
    const input = inputBox();
    fireEvent.focus(input);
    type(input, '@');
    const menu = screen.getByTestId('mesh-chat-mention-menu');
    expect(menu).toBeTruthy();
    const options = screen.getAllByRole('option');
    const labels = options.map(o => o.textContent);
    expect(labels.some(l => l?.includes('Companion'))).toBe(true);
    expect(labels.some(l => l?.includes('fix-terminal-blank'))).toBe(true);
    expect(labels.some(l => l?.includes('diff-panel-refactor'))).toBe(true);
    expect(labels.some(l => l?.includes('shell'))).toBe(false);
  });

  it('filters options as the query narrows', () => {
    render(<MeshChat />);
    const input = inputBox();
    fireEvent.focus(input);
    type(input, '@diff');
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain('diff-panel-refactor');
  });

  it('navigates with arrows and selects with Enter without sending', async () => {
    render(<MeshChat />);
    const input = inputBox();
    fireEvent.focus(input);
    type(input, '@');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    const selected = screen.getAllByRole('option').findIndex(o => o.getAttribute('aria-selected') === 'true');
    expect(selected).toBe(1);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe('@fix-terminal-blank '));
    expect(screen.queryByTestId('mesh-chat-mention-menu')).toBeNull();
    expect(handoverToAgent).not.toHaveBeenCalled();
    expect(executeCompanionPrompt).not.toHaveBeenCalled();
  });

  it('selects with Tab and with mouse click', async () => {
    render(<MeshChat />);
    const input = inputBox();
    fireEvent.focus(input);
    type(input, '@diff');
    fireEvent.keyDown(input, { key: 'Tab' });
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe('@diff-panel-refactor '));
    type(input, '');
    fireEvent.change(input, { target: { value: '@fix' } });
    fireEvent.click(screen.getAllByRole('option')[0]);
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe('@fix-terminal-blank '));
  });

  it('dismisses the menu with Escape', async () => {
    render(<MeshChat />);
    const input = inputBox();
    fireEvent.focus(input);
    type(input, '@');
    expect(screen.queryByTestId('mesh-chat-mention-menu')).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('mesh-chat-mention-menu')).toBeNull());
  });

  it('stays closed after picking a name that prefixes another node', async () => {
    seedAgentNodes([
      makeAgentNode({ id: 5, mesh_id: 1, position: 0, name: 'api', provider: 'claude' }),
      makeAgentNode({ id: 6, mesh_id: 1, position: 1, name: 'api server', provider: 'claude' }),
    ]);
    render(<MeshChat />);
    const input = inputBox();
    fireEvent.focus(input);
    type(input, '@api');
    fireEvent.click(screen.getAllByRole('option').find(o => o.textContent?.includes('api') && !o.textContent?.includes('server'))!);
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe('@api '));
    expect(screen.queryByTestId('mesh-chat-mention-menu')).toBeNull();
  });

  it('has no legacy Message recipient dropdown', () => {
    render(<MeshChat />);
    expect(screen.queryByLabelText('Message recipient')).toBeNull();
  });
});

describe('MeshChat send routing', () => {
  it('sends an untagged message to Companion only', async () => {
    render(<MeshChat />);
    const input = inputBox();
    type(input, 'status update please');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(executeCompanionPrompt).toHaveBeenCalled());
    expect(executeCompanionPrompt.mock.calls[0][0]).toBe('status update please');
    expect(handoverToAgent).not.toHaveBeenCalled();
  });

  it('sends @node to the node with a stripped body and skips Companion', async () => {
    render(<MeshChat />);
    const input = inputBox();
    type(input, '@fix-terminal-blank use the existing parser.');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(handoverToAgent).toHaveBeenCalledWith(2, 'use the existing parser.', 1));
    expect(executeCompanionPrompt).not.toHaveBeenCalled();
  });

  it('does not roll back typed control text when the mirrored store render lags behind typing', async () => {
    render(<MeshChat />);
    const input = inputBox() as HTMLTextAreaElement;
    type(input, '@fix-terminal-blank Use the existing parser.');
    act(() => updateComposer(1, { draft: '@fix-terminal-blank se the existing parser.U' }));
    expect(input.value).toBe('@fix-terminal-blank Use the existing parser.');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(handoverToAgent).toHaveBeenCalledWith(2, 'Use the existing parser.', 1));
    expect(executeCompanionPrompt).not.toHaveBeenCalled();
  });

  it('sends @Companion explicitly to Companion with a stripped body', async () => {
    render(<MeshChat />);
    const input = inputBox();
    type(input, '@Companion review the fleet');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(executeCompanionPrompt).toHaveBeenCalled());
    expect(executeCompanionPrompt.mock.calls[0][0]).toBe('review the fleet');
    expect(handoverToAgent).not.toHaveBeenCalled();
  });

  it('fans out to both tagged nodes without calling Companion', async () => {
    render(<MeshChat />);
    const input = inputBox();
    type(input, '@fix-terminal-blank @diff-panel-refactor sync up');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(handoverToAgent).toHaveBeenCalledTimes(2));
    expect(handoverToAgent).toHaveBeenCalledWith(2, 'sync up', 1);
    expect(handoverToAgent).toHaveBeenCalledWith(3, 'sync up', 1);
    expect(executeCompanionPrompt).not.toHaveBeenCalled();
  });

  it('delivers to both when a node and Companion are tagged together', async () => {
    render(<MeshChat />);
    const input = inputBox();
    type(input, '@fix-terminal-blank @Companion review this');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(executeCompanionPrompt).toHaveBeenCalled());
    expect(handoverToAgent).toHaveBeenCalledWith(2, 'review this', 1);
  });

  it('disables Send for a tag-only draft', () => {
    render(<MeshChat />);
    const input = inputBox();
    type(input, '@fix-terminal-blank');
    expect((screen.getByRole('button', { name: 'Send', exact: true }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('preserves only the failed recipient on partial failure', async () => {
    handoverToAgent.mockImplementation(async (nodeId: number) => {
      if (nodeId === 3) throw new Error('Node disconnected');
      return null;
    });
    render(<MeshChat />);
    const input = inputBox();
    type(input, '@fix-terminal-blank @diff-panel-refactor sync up');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Node disconnected'));
    expect((input as HTMLTextAreaElement).value).toBe('@diff-panel-refactor sync up');
  });

  it('applies a partial-failure draft written while the chat was closed', async () => {
    let rejectDiff: (error: Error) => void = () => {};
    handoverToAgent.mockImplementation((nodeId: number) => {
      if (nodeId === 3) return new Promise<null>((_, reject) => { rejectDiff = reject; });
      return Promise.resolve(null);
    });
    const first = render(<MeshChat />);
    type(inputBox(), '@fix-terminal-blank @diff-panel-refactor sync up');
    fireEvent.keyDown(inputBox(), { key: 'Enter' });
    await waitFor(() => expect(handoverToAgent).toHaveBeenCalledTimes(2));
    first.unmount();
    render(<MeshChat />);
    expect((inputBox() as HTMLTextAreaElement).value).toBe('@fix-terminal-blank @diff-panel-refactor sync up');
    act(() => rejectDiff(new Error('Node disconnected')));
    await waitFor(() => expect((inputBox() as HTMLTextAreaElement).value).toBe('@diff-panel-refactor sync up'));
  });

  it('blocks untagged send while Companion is busy but allows node sends', async () => {
    useCompanionStore.setState({ task: companionTask({ status: 'running' }), starting: false });
    render(<MeshChat />);
    const input = inputBox();
    type(input, 'are you there');
    expect((screen.getByRole('button', { name: 'Send', exact: true }) as HTMLButtonElement).disabled).toBe(true);
    type(input, '@fix-terminal-blank go ahead');
    const send = screen.getByRole('button', { name: 'Send', exact: true }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(handoverToAgent).toHaveBeenCalledWith(2, 'go ahead', 1));
    expect(executeCompanionPrompt).not.toHaveBeenCalled();
  });

  it('keeps the draft when delivery fails', async () => {
    handoverToAgent.mockRejectedValue(new Error('Node disconnected'));
    render(<MeshChat />);
    const input = inputBox();
    type(input, '@fix-terminal-blank keep this draft');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Node disconnected'));
    expect((input as HTMLTextAreaElement).value).toBe('@fix-terminal-blank keep this draft');
  });
});

describe('MeshChat node navigation', () => {
  it('opens a node author in Single view and leaves non-node authors inert', () => {
    render(<MeshChat />);
    act(() => {
      postMessage(1, { id: 'node-message', at: 1, author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'Node update' });
      postMessage(1, { id: 'user-message', at: 2, author: 'You', kind: 'user', text: 'User update' });
      postMessage(1, { id: 'assistant-message', at: 3, author: 'Companion', kind: 'assistant', text: 'Companion update' });
    });

    const nodeArticle = within(screen.getByRole('log')).getByText('Node update').closest('article') as HTMLElement;
    fireEvent.click(within(nodeArticle).getByRole('button', { name: 'diff-panel-refactor', exact: true }));

    expect(useAgentNodeStore.getState().activeNodeId).toBe(3);
    expect(useMeshStore.getState().selectedMeshId).toBe(1);
    expect(useUIStore.getState().viewMode).toBe('single');

    const userArticle = screen.getByText('User update').closest('article') as HTMLElement;
    const assistantArticle = screen.getByText('Companion update').closest('article') as HTMLElement;
    expect(within(userArticle).queryByRole('button', { name: 'You', exact: true })).toBeNull();
    expect(within(assistantArticle).queryByRole('button', { name: 'Companion', exact: true })).toBeNull();
  });
});

describe('MeshChat node identity', () => {
  it('greys out the author of a message whose node is no longer active', () => {
    render(<MeshChat />);
    act(() => {
      postMessage(1, { id: 'gone-node', at: 1, author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'Node update' });
    });
    expect(screen.getByRole('button', { name: 'diff-panel-refactor', exact: true })).toBeTruthy();

    act(() => {
      seedAgentNodes([
        makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude' }),
        makeAgentNode({ id: 4, mesh_id: 1, position: 2, name: 'shell', provider: 'terminal' }),
      ]);
    });

    expect(screen.queryByRole('button', { name: 'diff-panel-refactor', exact: true })).toBeNull();
    const author = screen.getByText('diff-panel-refactor', { exact: true });
    expect(author.className).toContain('text-text-muted');
  });

  it('shows the current node name on earlier messages after a rename', () => {
    render(<MeshChat />);
    act(() => {
      postMessage(1, { id: 'renamed', at: 1, author: 'old-parser-name', nodeId: 3, kind: 'node', text: 'Node update' });
    });
    expect(screen.queryByText('old-parser-name', { exact: true })).toBeNull();
    expect(screen.getByRole('button', { name: 'diff-panel-refactor', exact: true })).toBeTruthy();

    act(() => {
      seedAgentNodes([
        makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude' }),
        makeAgentNode({ id: 3, mesh_id: 1, position: 1, name: 'new-parser-name', provider: 'codex' }),
        makeAgentNode({ id: 4, mesh_id: 1, position: 2, name: 'shell', provider: 'terminal' }),
      ]);
    });

    expect(screen.queryByRole('button', { name: 'diff-panel-refactor', exact: true })).toBeNull();
    expect(screen.getByRole('button', { name: 'new-parser-name', exact: true })).toBeTruthy();
  });

  it('updates the recipient label on earlier messages after a rename', () => {
    render(<MeshChat />);
    act(() => {
      postMessage(1, {
        id: 'to-old', at: 1, author: 'You', kind: 'user',
        recipient: 'old-parser-name', recipientNodeId: 3, text: 'please look',
      });
    });
    expect(screen.queryByText('to old-parser-name', { exact: true })).toBeNull();
    expect(screen.getByText('to diff-panel-refactor', { exact: true })).toBeTruthy();

    act(() => {
      seedAgentNodes([
        makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude' }),
        makeAgentNode({ id: 3, mesh_id: 1, position: 1, name: 'new-parser-name', provider: 'codex' }),
        makeAgentNode({ id: 4, mesh_id: 1, position: 2, name: 'shell', provider: 'terminal' }),
      ]);
    });

    expect(screen.queryByText('to diff-panel-refactor', { exact: true })).toBeNull();
    expect(screen.getByText('to new-parser-name', { exact: true })).toBeTruthy();
  });

  it('keeps the last known name on messages after a renamed node leaves the active set', () => {
    const unwatch = watchMeshRooms();
    try {
      render(<MeshChat />);
      act(() => {
        postMessage(1, { id: 'renamed-then-gone', at: 1, author: 'first-name', nodeId: 3, kind: 'node', text: 'Node update' });
      });
      act(() => {
        seedAgentNodes([
          makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude' }),
          makeAgentNode({ id: 3, mesh_id: 1, position: 1, name: 'second-name', provider: 'codex' }),
          makeAgentNode({ id: 4, mesh_id: 1, position: 2, name: 'shell', provider: 'terminal' }),
        ]);
      });
      const article = within(screen.getByRole('log')).getByText('Node update').closest('article') as HTMLElement;
      expect(within(article).getByRole('button', { name: 'second-name', exact: true })).toBeTruthy();

      act(() => {
        seedAgentNodes([
          makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude' }),
          makeAgentNode({ id: 4, mesh_id: 1, position: 2, name: 'shell', provider: 'terminal' }),
        ]);
      });

      expect(within(article).queryByRole('button', { name: 'second-name', exact: true })).toBeNull();
      expect(within(article).getByText('second-name', { exact: true })).toBeTruthy();
      expect(within(article).queryByText('first-name', { exact: true })).toBeNull();
    } finally {
      unwatch();
    }
  });
});

describe('MeshChat pull request reports', () => {
  const pullRequest = (overrides: Partial<OpenPr> = {}): OpenPr => ({
    number: 42, title: 'Fix the parser', url: 'https://github.com/alondero/buildmesh/pull/42',
    draft: false, head_ref: 'fix-parser', head_sha: '', head_repo_owner: '', head_repo_clone_url: '', ...overrides,
  });

  beforeEach(() => {
    resetPathInvalidatedCacheForTests();
    getOpenPrForNode.mockReset().mockResolvedValue({ pr: null, remote_state: 'github' });
  });

  it('reports an open pull request as one chat line', async () => {
    getOpenPrForNode.mockImplementation(async (nodeId: number) => nodeId === 2
      ? { pr: pullRequest(), remote_state: 'github' }
      : { pr: null, remote_state: 'github' });
    render(<MeshChat />);
    const card = await screen.findByTestId('chat-pr-open-42');
    expect(within(card).getByText('Open', { exact: true })).toBeTruthy();
    const link = within(card).getByRole('link', { name: /#42\s+Fix the parser/ });
    expect(link.getAttribute('href')).toBe('https://github.com/alondero/buildmesh/pull/42');
    expect(within(card).getByRole('button', { name: 'fix-terminal-blank', exact: true })).toBeTruthy();
    expect(useMeshRooms.getState().rooms[1].messages.find(m => m.id === 'pr/2/42')?.text)
      .toBe('Pull request #42 is open: Fix the parser — https://github.com/alondero/buildmesh/pull/42');
  });

  it('does not repeat the line for the same pull request', () => {
    const node = makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude' });
    reportPullRequest(node, pullRequest());
    reportPullRequest(node, pullRequest());
    expect(useMeshRooms.getState().rooms[1].messages.filter(m => m.id === 'pr/2/42')).toHaveLength(1);
  });

  it('marks a draft pull request in the line', () => {
    const node = makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude' });
    reportPullRequest(node, pullRequest({ draft: true }));
    expect(useMeshRooms.getState().rooms[1].messages.find(m => m.id === 'pr/2/42')?.text)
      .toBe('Pull request #42 is open (draft): Fix the parser — https://github.com/alondero/buildmesh/pull/42');
  });

  it('serves the shared cache to a remounted chat instead of refetching', async () => {
    getOpenPrForNode.mockImplementation(async (nodeId: number) => nodeId === 2
      ? { pr: pullRequest(), remote_state: 'github' }
      : { pr: null, remote_state: 'github' });
    const first = render(<MeshChat />);
    await waitFor(() => expect(getOpenPrForNode).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(
      useMeshRooms.getState().rooms[1]?.messages.some(m => m.id === 'pr/2/42')).toBe(true));
    const calls = getOpenPrForNode.mock.calls.length;

    first.unmount();
    render(<MeshChat />);

    await act(async () => { await Promise.resolve(); });
    expect(getOpenPrForNode.mock.calls.length).toBe(calls);
    expect(useMeshRooms.getState().rooms[1].messages.filter(m => m.id === 'pr/2/42')).toHaveLength(1);
  });

  it('skips an archived node', () => {
    seedAgentNodes([
      makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'gone', provider: 'claude', status: 'archived' }),
    ]);
    getOpenPrForNode.mockResolvedValue({ pr: pullRequest(), remote_state: 'github' });
    render(<MeshChat />);
    expect(getOpenPrForNode).not.toHaveBeenCalled();
  });

  it('does not poll a glance for an archived node (issue #3141)', async () => {
    const { getNodeGlance } = await import('../../src/lib/tauri/agentNode');
    const glance = vi.mocked(getNodeGlance);
    glance.mockClear();
    seedAgentNodes([
      makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'gone', provider: 'claude', status: 'archived' }),
      makeAgentNode({ id: 3, mesh_id: 1, position: 1, name: 'alive', provider: 'claude', status: 'running' }),
    ]);
    render(<MeshChat />);
    await act(async () => { await Promise.resolve(); });
    expect(glance.mock.calls.map(([nodeId]) => nodeId)).not.toContain(2);
    expect(glance.mock.calls.map(([nodeId]) => nodeId)).toContain(3);
  });

  it('does not leak visibilitychange listeners across resume cycles or unmount', async () => {
    const { getNodeGlance } = await import('../../src/lib/tauri/agentNode');
    const glance = vi.mocked(getNodeGlance);
    glance.mockClear();
    const setVisibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    let adds = 0;
    let removes = 0;
    const originalAdd = document.addEventListener.bind(document);
    const originalRemove = document.removeEventListener.bind(document);
    document.addEventListener = ((type: string, ...rest: unknown[]) => {
      if (type === 'visibilitychange') adds += 1;
      return (originalAdd as (...args: unknown[]) => void)(type, ...rest);
    }) as typeof document.addEventListener;
    document.removeEventListener = ((type: string, ...rest: unknown[]) => {
      if (type === 'visibilitychange') removes += 1;
      return (originalRemove as (...args: unknown[]) => void)(type, ...rest);
    }) as typeof document.removeEventListener;
    vi.useFakeTimers();
    try {
      const beforeMount = adds - removes;
      const view = render(<MeshChat />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(flush);
      expect(glance.mock.calls.length).toBe(3);
      const base = glance.mock.calls.length;
      const baselineNet = adds - removes;

      setVisibility('hidden');
      await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
      await act(flush);
      expect(glance.mock.calls.length).toBe(base);

      setVisibility('visible');
      await act(flush);
      expect(glance.mock.calls.length).toBe(base + 3);
      expect(adds - removes).toBe(baselineNet);

      setVisibility('hidden');
      await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
      await act(flush);
      setVisibility('visible');
      await act(flush);
      expect(glance.mock.calls.length).toBe(base + 6);
      expect(adds - removes).toBe(baselineNet);

      view.unmount();
      expect(adds - removes).toBe(beforeMount);
    } finally {
      document.addEventListener = originalAdd;
      document.removeEventListener = originalRemove;
      setVisibility('visible');
      vi.useRealTimers();
    }
  });

  it('reuses one cache entry inside the freshness window', async () => {
    getOpenPrForNode.mockResolvedValue({ pr: pullRequest(), remote_state: 'github' });
    expect(await lookupOpenPrForNode(2)).toEqual(pullRequest());
    expect(await lookupOpenPrForNode(2)).toEqual(pullRequest());
    expect(getOpenPrForNode).toHaveBeenCalledTimes(1);
  });

  it('looks a node up again once its cache entry leaves the freshness window', async () => {
    getOpenPrForNode.mockResolvedValue({ pr: pullRequest(), remote_state: 'github' });
    expect(await lookupOpenPrForNode(2)).toEqual(pullRequest());
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      expect(await lookupOpenPrForNode(2)).toEqual(pullRequest());
    } finally {
      nowSpy.mockRestore();
    }
    expect(getOpenPrForNode).toHaveBeenCalledTimes(2);
  });

  it('keeps a permanent-negative remote cached for a day', async () => {
    getOpenPrForNode.mockResolvedValue({ pr: null, remote_state: 'missing' });
    expect(await lookupOpenPrForNode(2)).toBeNull();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      expect(await lookupOpenPrForNode(2)).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
    expect(getOpenPrForNode).toHaveBeenCalledTimes(1);
  });
});

describe('MeshChat long messages', () => {
  const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');

  afterEach(() => {
    if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
    else delete (HTMLElement.prototype as unknown as { scrollHeight?: unknown }).scrollHeight;
  });

  function mockContentHeight(marker: string, height: number) {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() { return this.textContent?.includes(marker) ? height : 0; },
    });
  }

  it('offers Show full message when a message is taller than the collapsed cap', async () => {
    const marker = 'Medium length report';
    mockContentHeight(marker, 420);
    render(<MeshChat />);
    act(() => postMessage(1, {
      id: 'tall-message', at: Date.now(), author: 'Companion', kind: 'assistant',
      text: `${marker} that still wraps past the collapsed height in a narrow chat pane.`,
    }));
    const article = (await screen.findByText(new RegExp(marker))).closest('article') as HTMLElement;
    const show = await within(article).findByRole('button', { name: 'Show full message' });
    expect(show.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(show);
    const less = within(article).getByRole('button', { name: 'Show less' });
    expect(less.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(less);
    expect(within(article).getByRole('button', { name: 'Show full message' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('does not add an expansion control to a short message', async () => {
    mockContentHeight('short marker', 0);
    render(<MeshChat />);
    act(() => postMessage(1, {
      id: 'short-message', at: Date.now(), author: 'Companion', kind: 'assistant', text: 'A short marker message.',
    }));
    const article = (await screen.findByText('A short marker message.')).closest('article') as HTMLElement;
    expect(within(article).queryByRole('button', { name: /Show full message|Show less/ })).toBeNull();
  });
});

describe('MeshChat reply', () => {
  it('inserts the node tag and focuses the textarea', async () => {
    render(<MeshChat />);
    act(() => postMessage(1, {
      id: 'm1', at: Date.now(), author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'Parser question?',
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Reply to diff-panel-refactor' }));
    await waitFor(() => expect((inputBox() as HTMLTextAreaElement).value).toBe('@diff-panel-refactor '));
    await waitFor(() => expect(document.activeElement).toBe(inputBox()));
  });

  it('places the reply caret in the click task so no later frame can reorder typed text', () => {
    render(<MeshChat />);
    act(() => postMessage(1, {
      id: 'm1', at: Date.now(), author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'Parser question?',
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Reply to diff-panel-refactor' }));
    const input = inputBox() as HTMLTextAreaElement;
    expect(input.value).toBe('@diff-panel-refactor ');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe('@diff-panel-refactor '.length);
    expect(input.selectionEnd).toBe('@diff-panel-refactor '.length);
  });
});
