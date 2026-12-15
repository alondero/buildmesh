import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useUIStore } from '../../src/stores/uiStore';

if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mockListeners = vi.hoisted(() => new Map<string, Set<(...args: unknown[]) => void>>());

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockImplementation((event: string, callback: (event: { payload: unknown }) => void) => {
    if (!mockListeners.has(event)) mockListeners.set(event, new Set());
    mockListeners.get(event)!.add(callback as (...args: unknown[]) => void);
    return Promise.resolve(() => mockListeners.get(event)?.delete(callback as (...args: unknown[]) => void));
  }),
  emit: vi.fn().mockImplementation((event: string, payload?: unknown) => {
    mockListeners.get(event)?.forEach(cb => cb({ payload }));
    return Promise.resolve();
  }),
}));

vi.mock('@tauri-apps/api/core', async () => {
  const { MockChannel } = await import('../setup/tauriChannel');
  return {
    invoke: vi.fn().mockImplementation((cmd: string) => {
      if (cmd === 'list_agent_nodes') return Promise.resolve([]);
      if (cmd === 'list_providers') return Promise.resolve([{ id: 'anthropic', label: 'Claude' }]);
      if (cmd === 'get_default_provider') return Promise.resolve('anthropic');
      return Promise.resolve({});
    }),
    Channel: MockChannel,
  };
});

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    write = vi.fn((_data?: unknown, callback?: () => void) => {
      callback?.();
    });
    onData = vi.fn();
    onTitleChange = vi.fn();
    onResize = vi.fn();
    onScroll = vi.fn().mockReturnValue({ dispose: vi.fn() });
    open(container: HTMLElement) {
      const el = document.createElement('div');
      el.className = 'xterm';
      container.appendChild(el);
      this.element = el;
    }
    dispose = vi.fn();
    focus = vi.fn();
    loadAddon = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    scrollToBottom = vi.fn();
    refresh = vi.fn();
    clear = vi.fn();
    selectAll = vi.fn();
    hasSelection = vi.fn().mockReturnValue(false);
    getSelection = vi.fn().mockReturnValue('');
    paste = vi.fn();
    parser = {
      registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })),
    };
    buffer = { active: { getWindow: vi.fn() } };
    unicode = {
      register: vi.fn(),
      get activeVersion() { return '11'; },
      set activeVersion(_v: string) {},
    };
    _core = { unicodeService: { _providers: { '11': { version: '11', wcwidth: () => 1, charProperties: () => 0 } }, register: vi.fn() } };
    rows = 24;
    cols = 80;
    options = { fontSize: 10 };
    element: HTMLElement | null = null;
    constructor(_options?: unknown) {}
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class MockFitAddon {
    fit = vi.fn();
    dispose = vi.fn();
    proposeDimensions = vi.fn((container?: HTMLElement) => {
      const target = container ?? document.querySelector('.xterm')?.parentElement ?? undefined;
      if (!target) return { cols: 80, rows: 24 };
      return {
        cols: Math.max(2, Math.floor(target.offsetWidth / 8)),
        rows: Math.max(2, Math.floor(target.offsetHeight / 16)),
      };
    });
  }
  return { FitAddon: MockFitAddon };
});

vi.mock('@xterm/addon-serialize', () => ({
  SerializeAddon: class { serialize = vi.fn().mockReturnValue(''); dispose = vi.fn(); },
}));
vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class { findNext = vi.fn(); findPrevious = vi.fn(); clearDecorations = vi.fn(); dispose = vi.fn(); },
}));
vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class { dispose = vi.fn(); constructor(_h?: unknown) {} },
}));
vi.mock('@xterm/addon-unicode11', () => ({
  Unicode11Addon: class { dispose = vi.fn(); },
}));

import { AgentTerminal, terminalManager } from '../../src/components/Terminal/Terminal';
import { seedAgentNodes } from '../unit/helpers/seedAgentNodes';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const RUNNING_NODE: AgentNode = {
  id: 3138,
  mesh_id: 1,
  name: 'archived-terminal-node',
  path: '/repo',
  branch: 'main',
  env: 'windows',
  provider: 'anthropic',
  status: 'running',
  use_worktree: false,
  position: 0,
  created_at: new Date(0).toISOString(),
};

const outputCalls = (command: string) =>
  vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === command);

function latestSubscribeChannel(): { onmessage: (message: unknown) => void } {
  const calls = outputCalls('subscribe_agent_output');
  expect(calls.length).toBeGreaterThan(0);
  return (calls[calls.length - 1]![1] as { onChunk: { onmessage: (message: unknown) => void } }).onChunk;
}

describe('archived node terminal disposal (issue #3138)', () => {
  beforeEach(() => {
    mockListeners.clear();
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'list_agent_nodes') return Promise.resolve([]);
      if (cmd === 'list_providers') return Promise.resolve([{ id: 'anthropic', label: 'Claude' }]);
      if (cmd === 'get_default_provider') return Promise.resolve('anthropic');
      return Promise.resolve({});
    });
    seedAgentNodes([{ ...RUNNING_NODE }], RUNNING_NODE.id);
    useUIStore.setState({ dragTargetNodeId: null });
    terminalManager.dispose(RUNNING_NODE.id);
  });

  afterEach(() => {
    terminalManager.dispose(RUNNING_NODE.id);
    vi.restoreAllMocks();
  });

  it('disposes the xterm and unsubscribes the output channel when the node is archived', async () => {
    render(<AgentTerminal nodeId={RUNNING_NODE.id} />);
    await waitFor(() => expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeDefined());
    const instance = terminalManager.getInstance(RUNNING_NODE.id)!;
    expect(outputCalls('subscribe_agent_output')).toHaveLength(1);

    await act(async () => {
      useAgentNodeStore.getState().patchAgentNode(RUNNING_NODE.id, { status: 'archived' });
    });

    expect(useAgentNodeStore.getState().nodesById[RUNNING_NODE.id]?.status).toBe('archived');
    expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeUndefined();
    expect(instance.term.dispose).toHaveBeenCalled();
    expect(outputCalls('unsubscribe_agent_output')).toHaveLength(1);
    expect(outputCalls('unsubscribe_agent_output')[0]![1]).toMatchObject({
      sessionId: RUNNING_NODE.id,
      channelId: expect.any(Number),
    });
  });

  it('recreates the terminal on restore and replays backend history on the new subscription', async () => {
    const first = render(<AgentTerminal nodeId={RUNNING_NODE.id} />);
    await waitFor(() => expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeDefined());
    const firstInstance = terminalManager.getInstance(RUNNING_NODE.id)!;

    await act(async () => {
      useAgentNodeStore.getState().patchAgentNode(RUNNING_NODE.id, { status: 'archived' });
    });
    expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeUndefined();
    first.unmount();

    await act(async () => {
      useAgentNodeStore.getState().patchAgentNode(RUNNING_NODE.id, { status: 'suspended' });
    });
    const second = render(<AgentTerminal nodeId={RUNNING_NODE.id} />);
    await waitFor(() => expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeDefined());

    const restored = terminalManager.getInstance(RUNNING_NODE.id)!;
    expect(restored).not.toBe(firstInstance);
    expect(outputCalls('subscribe_agent_output')).toHaveLength(2);
    await waitFor(() => expect(restored.attachedContainer).not.toBeNull());

    const history = new TextEncoder().encode('earlier output\r\n');
    latestSubscribeChannel().onmessage(history);
    await waitFor(() => {
      const writes = (restored.term.write as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0]);
      expect(writes).toContainEqual(history);
    });
    const firstWrites = (firstInstance.term.write as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0]);
    expect(firstWrites).not.toContainEqual(history);
    second.unmount();
  });

  it('keeps the same terminal across a remount without archiving (retention regression)', async () => {
    const first = render(<AgentTerminal nodeId={RUNNING_NODE.id} />);
    await waitFor(() => expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeDefined());
    const instance = terminalManager.getInstance(RUNNING_NODE.id)!;
    first.unmount();

    const second = render(<AgentTerminal nodeId={RUNNING_NODE.id} />);
    await waitFor(() => expect(terminalManager.getInstance(RUNNING_NODE.id)).toBe(instance));

    expect(outputCalls('unsubscribe_agent_output')).toHaveLength(0);
    expect(outputCalls('subscribe_agent_output')).toHaveLength(1);
    second.unmount();
  });
});
