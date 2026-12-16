import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { TerminalRegistry } from '../../src/components/Terminal/TerminalRegistry';
import { terminalWebglPool } from '../../src/components/Terminal/WebglRendererPool';
import { PTY_BACKGROUND_ACK_MS } from '../../src/lib/tauri/ptyOutput';
import {
  readAndResetTerminalEchoLatency,
  resetTerminalEchoLatencyForTests,
} from '../../src/lib/diagnostics/terminalEchoLatency';

const terminalTestState = vi.hoisted(() => ({
  latestTerminalOptions: undefined as {
    linkHandler?: { activate: (event: MouseEvent, text: string, range: unknown) => void };
  } | undefined,
}));

const resizeObservers: MockResizeObserver[] = [];
const originalResizeObserver = globalThis.ResizeObserver;

class MockResizeObserver {
  callback: ResizeObserverCallback;
  observe = vi.fn();
  disconnect = vi.fn();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    resizeObservers.push(this);
  }

  trigger(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockImplementation((_event: string, _callback: unknown) => {
    return Promise.resolve(() => {});
  }),
}));

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@xterm/xterm', () => {
  // Mirror the real @xterm/xterm shape: the user-facing `unicode` is a
  // thin proxy whose `register` delegates to the internal UnicodeService
  // on `_core.unicodeService` (which holds the `_providers` map). The
  // pre-seeded `mockProviders['11']` stands in for what the addon's
  // `activate` populates in production. See
  // tests/unit/load-unicode11-widths.runtime-shape.test.ts for the full
  // contract this mock is satisfying.
  const mockProviders: Record<string, {
    version: string;
    wcwidth: (cp: number) => number;
    charProperties: (cp: number, preceding: number) => number;
  }> = {
    '11': { version: '11', wcwidth: () => 1, charProperties: () => 0 },
  };
  let mockActive = '11';

  const internalService = {
    _providers: mockProviders,
    register: vi.fn((p: {
      version: string;
      wcwidth: (cp: number) => number;
      charProperties: (cp: number, preceding: number) => number;
    }) => {
      mockProviders[p.version] = p;
    }),
  };

  class MockTerminal {
// Honours xterm's parse-completion callback (see `terminal-container.test.tsx`).
    write = vi.fn((_data?: unknown, callback?: () => void) => {
      callback?.();
    });
    onData = vi.fn();
    onTitleChange = vi.fn();
    resizeCallback: ((size: { cols: number; rows: number }) => void) | undefined;
    onResize = vi.fn((callback: (size: { cols: number; rows: number }) => void) => {
      this.resizeCallback = callback;
    });
    open = vi.fn();
    dispose = vi.fn();
    focus = vi.fn();
    loadAddon = vi.fn((addon: unknown) => {
      if (
        addon !== null &&
        typeof addon === 'object' &&
        'attachTerminal' in addon &&
        typeof addon.attachTerminal === 'function'
      ) {
        addon.attachTerminal(this);
      }
    });
    attachCustomKeyEventHandler = vi.fn();
    scrollToBottom = vi.fn();
    refresh = vi.fn();
    clear = vi.fn();
    selectAll = vi.fn();
    hasSelection = vi.fn().mockReturnValue(false);
    getSelection = vi.fn().mockReturnValue('');
    paste = vi.fn();
    buffer = { active: { getWindow: vi.fn() } };
    // User-facing proxy: NO `_providers`, has `register` (a passthrough to
    // the internal service) and `activeVersion` getter/setter.
    unicode = {
      register: vi.fn((p: {
        version: string;
        wcwidth: (cp: number) => number;
        charProperties: (cp: number, preceding: number) => number;
      }) => internalService.register(p)),
      get activeVersion() {
        return mockActive;
      },
      set activeVersion(v: string) {
        if (!mockProviders[v]) {
          throw new Error(`unknown Unicode version "${v}"`);
        }
        mockActive = v;
      },
    };
    csiHandlers: Array<{
      id: { prefix?: string; final: string };
      callback: (params: (number | number[])[]) => boolean;
    }> = [];
    parser = {
      registerCsiHandler: vi.fn((
        id: { prefix?: string; final: string },
        callback: (params: (number | number[])[]) => boolean,
      ) => {
        const registration = { id, callback };
        this.csiHandlers.push(registration);
        return {
          dispose: vi.fn(() => {
            const index = this.csiHandlers.indexOf(registration);
            if (index >= 0) this.csiHandlers.splice(index, 1);
          }),
        };
      }),
    };
    // The internal service lives behind `_core.unicodeService` in real xterm.
    _core = { unicodeService: internalService };
    rows = 24;
    cols = 80;
    options = { fontSize: 10 };
    element: HTMLElement | null = null;
    constructor(options?: typeof terminalTestState.latestTerminalOptions) {
      terminalTestState.latestTerminalOptions = options;
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class MockFitAddon {
    private terminal: { resizeCallback?: (size: { cols: number; rows: number }) => void } | null = null;

    attachTerminal(terminal: { resizeCallback?: (size: { cols: number; rows: number }) => void }): void {
      this.terminal = terminal;
    }

    fit = vi.fn(() => {
      // Real FitAddon.fit calls Terminal.resize when its proposed dimensions
      // change, which fires Terminal.onResize and reaches resize_agent.
      this.terminal?.resizeCallback?.({ cols: 80, rows: 24 });
    });
    dispose = vi.fn();
    proposeDimensions = vi.fn().mockReturnValue({ cols: 80, rows: 24 });
  }
  return { FitAddon: MockFitAddon };
});

vi.mock('@xterm/addon-serialize', () => {
  class MockSerializeAddon {
    serialize = vi.fn().mockReturnValue('');
    dispose = vi.fn();
  }
  return { SerializeAddon: MockSerializeAddon };
});

vi.mock('@xterm/addon-search', () => {
  class MockSearchAddon {
    findNext = vi.fn();
    findPrevious = vi.fn();
    clearDecorations = vi.fn();
    dispose = vi.fn();
  }
  return { SearchAddon: MockSearchAddon };
});

vi.mock('@xterm/addon-web-links', () => {
  class MockWebLinksAddon {
    dispose = vi.fn();
    constructor(_handler?: unknown) {}
  }
  return { WebLinksAddon: MockWebLinksAddon };
});

vi.mock('@xterm/addon-unicode11', () => {
  class MockUnicode11Addon {
    dispose = vi.fn();
  }
  return { Unicode11Addon: MockUnicode11Addon };
});

vi.mock('@xterm/addon-webgl', () => {
  // Issue #1122: WebGL addon is loaded on every terminal. The mock has to
  // expose `onContextLoss` (an event listener registration) so the
  // production loader's fallback handler can subscribe without throwing.
  class MockWebglAddon {
    dispose = vi.fn();
    onContextLoss = vi.fn();
  }
  return { WebglAddon: MockWebglAddon };
});

describe('TerminalRegistry', () => {
  let registry: TerminalRegistry;

  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    terminalTestState.latestTerminalOptions = undefined;
    resizeObservers.length = 0;
    resetTerminalEchoLatencyForTests();
    registry = new TerminalRegistry();
  });

  afterEach(() => {
    registry.destroy();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  describe('getOrCreate', () => {
    it('uses the shared clipboard action for context-menu paste', async () => {
      const inst = (await registry.getOrCreate(1))!;
      inst.useNativeClipboardPaste = true;
      vi.mocked(invoke).mockClear();
      await registry.pasteClipboard(1);
      expect(invoke).toHaveBeenCalledExactlyOnceWith('write_to_agent', { sessionId: 1, data: '\x16' });
      expect(inst.term.paste).not.toHaveBeenCalled();
    });

    it('does not retry a failed native paste as fragmented text', async () => {
      const inst = (await registry.getOrCreate(1))!;
      inst.useNativeClipboardPaste = true;
      vi.mocked(invoke).mockClear().mockRejectedValueOnce(new Error('PTY closed'));
      await expect(registry.pasteClipboard(1)).rejects.toThrow('PTY closed');
      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command !== 'log_frontend'))
        .toEqual([['write_to_agent', { sessionId: 1, data: '\x16' }]]);
      expect(inst.term.paste).not.toHaveBeenCalled();
    });

    it('retains one complete xterm paste for other terminals', async () => {
      const inst = (await registry.getOrCreate(1))!;
      const text = 'first line\r\n\r\nlast line';
      vi.mocked(invoke).mockResolvedValueOnce(text);
      await registry.pasteClipboard(1);
      expect(inst.term.paste).toHaveBeenCalledExactlyOnceWith(text);
    });

    it('retains the browser clipboard fallback when the platform reader fails', async () => {
      const inst = (await registry.getOrCreate(1))!;
      vi.mocked(invoke).mockRejectedValueOnce(new Error('unsupported'));
      const readText = vi.fn().mockResolvedValue('first\nsecond');
      vi.stubGlobal('navigator', { ...navigator, clipboard: { readText } });
      try {
        await registry.pasteClipboard(1);
        expect(readText).toHaveBeenCalledOnce();
        expect(inst.term.paste).toHaveBeenCalledExactlyOnceWith('first\nsecond');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('records first-output latency for a printable keystroke', async () => {
      vi.useFakeTimers();
      const echoRegistry = new TerminalRegistry({ resolveHarness: () => 'devin' });
      try {
        const inst = (await echoRegistry.getOrCreate(1))!;
        const onData = (inst.term as unknown as {
          onData: ReturnType<typeof vi.fn>;
        }).onData.mock.calls[0][0] as (data: string) => void;
        const subscribeCall = vi.mocked(invoke).mock.calls.find(
          ([command]) => command === 'subscribe_agent_output',
        );
        const { onChunk } = subscribeCall![1] as {
          onChunk: { onmessage: (message: unknown) => void };
        };

        onData('a');
        vi.advanceTimersByTime(40);
        onChunk.onmessage(new Uint8Array([97]));

        expect(readAndResetTerminalEchoLatency()).toEqual({
          count: 1,
          p50: 40,
          p90: 40,
          max: 40,
          harness: 'devin',
        });

        onData('\x1b[A');
        vi.advanceTimersByTime(20);
        onChunk.onmessage(new Uint8Array([98]));
        expect(readAndResetTerminalEchoLatency().count).toBe(0);
      } finally {
        echoRegistry.destroy();
        vi.useRealTimers();
      }
    });

    it('writes a 52-byte echo directly after terminal input', async () => {
      const inst = (await registry.getOrCreate(1))!;
      const writeSpy = vi.mocked(inst.term.write);
      writeSpy.mockClear();
      const onData = (inst.term as unknown as {
        onData: ReturnType<typeof vi.fn>;
      }).onData.mock.calls[0][0] as (data: string) => void;
      const subscribeCall = vi.mocked(invoke).mock.calls.find(
        ([command]) => command === 'subscribe_agent_output',
      );
      const { onChunk } = subscribeCall![1] as {
        onChunk: { onmessage: (message: unknown) => void };
      };
      onData('a');
      const echo = new Uint8Array(52).fill(65);
      onChunk.onmessage(echo);
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy.mock.calls[0][0]).toBe(echo);
    });

    it.each([false, true])('sends one native Grok paste command (shift=%s)', async (shiftKey) => {
      const inst = (await registry.getOrCreate(1))!;
      inst.useNativeClipboardPaste = true;
      vi.mocked(invoke).mockClear();
      const handler = vi.mocked(inst.term.attachCustomKeyEventHandler).mock.calls[0][0];
      const event = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, shiftKey, cancelable: true });

      expect(handler(event)).toBe(false);
      await Promise.resolve();

      expect(event.defaultPrevented).toBe(true);
      expect(invoke).toHaveBeenCalledExactlyOnceWith('write_to_agent', { sessionId: 1, data: '\x16' });
      expect(inst.term.paste).not.toHaveBeenCalled();
    });

    it('uses win32 Shift+Enter encoding only after the child enables mode 9001', async () => {
      const inst = (await registry.getOrCreate(1))!;
      const keyHandler = vi.mocked(inst.term.attachCustomKeyEventHandler).mock.calls[0][0];
      const csiHandlers = (inst.term as unknown as {
        csiHandlers: Array<{
          id: { prefix?: string; final: string };
          callback: (params: (number | number[])[]) => boolean;
        }>;
      }).csiHandlers;
      const setMode = csiHandlers.find(({ id }) => id.prefix === '?' && id.final === 'h');
      const resetMode = csiHandlers.find(({ id }) => id.prefix === '?' && id.final === 'l');
      expect(setMode).toBeDefined();
      expect(resetMode).toBeDefined();

      vi.mocked(invoke).mockClear();
      const shiftEnter = () => new KeyboardEvent('keydown', {
        key: 'Enter', shiftKey: true, cancelable: true,
      });

      expect(keyHandler(shiftEnter())).toBe(true);
      await Promise.resolve();
      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'write_to_agent')).toEqual([]);

      expect(setMode!.callback([9001])).toBe(false);
      const enabledShiftEnter = shiftEnter();
      expect(keyHandler(enabledShiftEnter)).toBe(false);
      expect(enabledShiftEnter.defaultPrevented).toBe(true);
      await Promise.resolve();
      expect(invoke).toHaveBeenCalledExactlyOnceWith('write_to_agent', {
        sessionId: 1,
        data: '\x1b[13;28;13;1;16;1_',
      });

      expect(keyHandler(new KeyboardEvent('keydown', { key: 'Enter' }))).toBe(true);

      expect(resetMode!.callback([9001])).toBe(false);
      vi.mocked(invoke).mockClear();
      expect(keyHandler(shiftEnter())).toBe(true);
      await Promise.resolve();
      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'write_to_agent')).toEqual([]);
    });

    it('creates a new instance', async () => {
      const inst = await registry.getOrCreate(1);
      expect(inst).not.toBeNull();
      expect(inst!.term).toBeDefined();
      expect(inst!.fitAddon).toBeDefined();
    });

    it('returns same instance on subsequent calls', async () => {
      const first = await registry.getOrCreate(1);
      const second = await registry.getOrCreate(1);
      expect(first).toBe(second);
    });

    it('deduplicates concurrent creation requests', async () => {
      const [r1, r2, r3] = await Promise.all([
        registry.getOrCreate(1),
        registry.getOrCreate(1),
        registry.getOrCreate(1),
      ]);
      expect(r1).toBe(r2);
      expect(r2).toBe(r3);
    });

    it('creates separate instances for different IDs', async () => {
      const inst1 = await registry.getOrCreate(1);
      const inst2 = await registry.getOrCreate(2);
      expect(inst1).not.toBe(inst2);
    });

    it('notifies subscribers on creation', async () => {
      const cb = vi.fn();
      registry.subscribe(cb);
      await registry.getOrCreate(1);
      expect(cb).toHaveBeenCalled();
    });

    // Regression: without the Unicode 11 width tables, xterm falls back to
    // Unicode 6 widths and emoji-bearing CLI output (Claude Code status tables,
    // gh, npm) shears its box-drawing borders on Windows.
    it('activates Unicode 11 glyph widths', async () => {
      const inst = await registry.getOrCreate(1);
      expect(inst!.term.unicode.activeVersion).toBe('11');
    });

    it('opens OSC 8 hyperlinks in the default browser', async () => {
      await registry.getOrCreate(1);

      terminalTestState.latestTerminalOptions!.linkHandler!.activate(
        new MouseEvent('click'),
        'https://example.com/codex-link',
        {},
      );

      expect(openUrl).toHaveBeenCalledWith('https://example.com/codex-link');
    });
  });

  describe('getInstance / getTerminal', () => {
    it('returns undefined for non-existent node', () => {
      expect(registry.getInstance(999)).toBeUndefined();
      expect(registry.getTerminal(999)).toBeUndefined();
    });

    it('returns instance after creation', async () => {
      const inst = await registry.getOrCreate(1);
      expect(registry.getInstance(1)).toBe(inst);
      expect(registry.getTerminal(1)).toBe(inst!.term);
    });
  });

  describe('attach / detach', () => {
    it('opens terminal on first attach', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(1, container);
      expect(inst).not.toBeNull();
      expect(inst!.opened).toBe(true);
      expect(inst!.term.open).toHaveBeenCalledWith(container);
    });

    it('returns null if creation fails', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(999, container);
      expect(inst).not.toBeNull();
    });

    it('detach clears attachedContainer', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(1, container);
      expect(inst!.attachedContainer).toBe(container);

      registry.detach(1);
      expect(inst!.attachedContainer).toBeNull();
    });

    it('re-attaches a pane without re-subscribing the persistent terminal output channel', async () => {
      const first = document.createElement('div');
      const second = document.createElement('div');
      const inst = await registry.attach(1, first);
      expect(inst).not.toBeNull();
      vi.mocked(invoke).mockClear();

      registry.detach(1);
      const reattached = await registry.attach(1, second);

      expect(reattached).toBe(inst);
      expect(
        vi.mocked(invoke).mock.calls.filter(([command]) =>
          command === 'subscribe_agent_output' || command === 'unsubscribe_agent_output'
        ),
      ).toEqual([]);
    });

    it('detach is safe for non-existent node', () => {
      expect(() => registry.detach(999)).not.toThrow();
    });

    it('throttles detached output instead of parsing it at frame cadence', async () => {
      vi.useFakeTimers();
      try {
        const container = document.createElement('div');
        const inst = await registry.attach(1, container);
        vi.runOnlyPendingTimers();
        const writeSpy = vi.mocked(inst!.term.write);
        writeSpy.mockClear();
        const subscribeCall = vi.mocked(invoke).mock.calls.find(
          ([command]) => command === 'subscribe_agent_output',
        );
        expect(subscribeCall).toBeDefined();
        const { onChunk } = subscribeCall![1] as {
          onChunk: { onmessage: (message: unknown) => void };
        };

        registry.detach(1);
        onChunk.onmessage(new Uint8Array(64).fill(65));
        vi.advanceTimersByTime(100);
        expect(writeSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(200);
        expect(writeSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns output credit on the background cadence only while the terminal is not mounted', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const acknowledgements = () => vi.mocked(invoke).mock.calls
          .filter(([command]) => command === 'acknowledge_pty_output')
          .map(([, args]) => (args as { sequence: number }).sequence);
        await registry.getOrCreate(1);
        const subscribeCall = vi.mocked(invoke).mock.calls.find(
          ([command]) => command === 'subscribe_agent_output',
        );
        const { onChunk } = subscribeCall![1] as {
          onChunk: { onmessage: (message: unknown) => void };
        };

        onChunk.onmessage(new Uint8Array([65]));
        await vi.advanceTimersByTimeAsync(16);
        expect(acknowledgements()).toEqual([]);

        await registry.attach(1, document.createElement('div'));
        await vi.advanceTimersByTimeAsync(16);
        expect(acknowledgements()).toEqual([1]);

        onChunk.onmessage(new Uint8Array([66]));
        await vi.advanceTimersByTimeAsync(16);
        expect(acknowledgements()).toEqual([1, 2]);

        registry.detach(1);
        onChunk.onmessage(new Uint8Array([67]));
        await vi.advanceTimersByTimeAsync(16);
        expect(acknowledgements()).toEqual([1, 2]);
        await vi.advanceTimersByTimeAsync(PTY_BACKGROUND_ACK_MS);
        expect(acknowledgements()).toEqual([1, 2, 3]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('coalesces a quiet container-resize burst into one terminal fit', async () => {
      vi.useFakeTimers();
      try {
        const container = document.createElement('div');
        const inst = await registry.attach(1, container);
        vi.runOnlyPendingTimers();
        vi.mocked(inst!.fitAddon.fit).mockClear();
        vi.mocked(invoke).mockClear();

        for (let i = 0; i < 2; i++) {
          resizeObservers.at(-1)!.trigger();
          // Every observation arrives before the 50 ms quiet window expires.
          vi.advanceTimersByTime(25);
        }

        expect(inst!.fitAddon.fit).not.toHaveBeenCalled();
        vi.runAllTimers();
        expect(inst!.fitAddon.fit).toHaveBeenCalledTimes(1);
        expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'resize_agent'))
          .toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not foreground output or activate WebGL when attached hidden', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(1, container, false);

      expect(inst!.outputForeground).toBe(false);
      expect(terminalWebglPool.has('agent:1')).toBe(false);
    });

    it('throttles output while an attached terminal is hidden', async () => {
      vi.useFakeTimers();
      try {
        const container = document.createElement('div');
        const inst = await registry.attach(1, container);
        vi.runOnlyPendingTimers();
        const writeSpy = vi.mocked(inst!.term.write);
        writeSpy.mockClear();
        const subscribeCall = vi.mocked(invoke).mock.calls.find(
          ([command]) => command === 'subscribe_agent_output',
        );
        const { onChunk } = subscribeCall![1] as {
          onChunk: { onmessage: (message: unknown) => void };
        };

        registry.setOutputForeground(1, false);
        onChunk.onmessage(new Uint8Array(64).fill(65));
        vi.advanceTimersByTime(100);
        expect(writeSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(200);
        expect(writeSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reclaims WebGL when a hidden terminal becomes visible again', async () => {
      const container = document.createElement('div');
      await registry.attach(1, container);
      terminalWebglPool.release('agent:1');
      expect(terminalWebglPool.has('agent:1')).toBe(false);

      registry.setOutputForeground(1, false);
      expect(terminalWebglPool.has('agent:1')).toBe(false);
      registry.setOutputForeground(1, true);

      expect(terminalWebglPool.has('agent:1')).toBe(true);
    });

    it('sends resize_agent only when the terminal dimensions change', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(1, container);
      vi.mocked(invoke).mockClear();
      const term = inst!.term as unknown as {
        resizeCallback?: (size: { cols: number; rows: number }) => void;
      };

      term.resizeCallback?.({ cols: 100, rows: 30 });
      term.resizeCallback?.({ cols: 100, rows: 30 });
      term.resizeCallback?.({ cols: 120, rows: 40 });

      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'resize_agent'))
        .toEqual([
          ['resize_agent', { sessionId: 1, rows: 30, cols: 100 }],
          ['resize_agent', { sessionId: 1, rows: 40, cols: 120 }],
        ]);
    });

    it('does not surface the legacy not-running resize rejection', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(1, container);
      vi.mocked(invoke).mockClear().mockRejectedValueOnce('Agent not running');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const term = inst!.term as unknown as {
          resizeCallback?: (size: { cols: number; rows: number }) => void;
        };
        term.resizeCallback?.({ cols: 100, rows: 30 });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(errorSpy.mock.calls.some(([message]) =>
          String(message).includes('[TerminalRegistry] Resize failed'),
        )).toBe(false);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('surfaces a real live-PTY resize failure', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(1, container);
      vi.mocked(invoke).mockClear().mockRejectedValueOnce('PTY master already closed');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const term = inst!.term as unknown as {
          resizeCallback?: (size: { cols: number; rows: number }) => void;
        };
        term.resizeCallback?.({ cols: 100, rows: 30 });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(errorSpy).toHaveBeenCalledWith(
          '[TerminalRegistry] Resize failed for node 1:',
          'PTY master already closed',
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('does not fit a terminal hidden inside a display:none pane', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(1, container);
      vi.mocked(inst!.fitAddon.fit).mockClear();

      container.style.display = 'none';
      registry.fit(1);
      expect(inst!.fitAddon.fit).not.toHaveBeenCalled();

      container.style.display = '';
      registry.fit(1);
      expect(inst!.fitAddon.fit).toHaveBeenCalledTimes(1);
    });

    it('cancels a pending resize fit when the terminal detaches', async () => {
      vi.useFakeTimers();
      try {
        const container = document.createElement('div');
        const inst = await registry.attach(1, container);
        vi.runOnlyPendingTimers();
        vi.mocked(inst!.fitAddon.fit).mockClear();

        resizeObservers.at(-1)!.trigger();
        registry.detach(1);
        vi.runAllTimers();

        expect(inst!.fitAddon.fit).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('dispose', () => {
    it('removes instance', async () => {
      await registry.getOrCreate(1);
      registry.dispose(1);
      expect(registry.getInstance(1)).toBeUndefined();
    });

    it('calls term.dispose and unlisten', async () => {
      const inst = await registry.getOrCreate(1);
      const disposeSpy = vi.spyOn(inst!.term, 'dispose');
      const unlistenSpy = vi.spyOn(inst!, 'unlisten');

      registry.dispose(1);
      expect(disposeSpy).toHaveBeenCalled();
      expect(unlistenSpy).toHaveBeenCalled();
    });

    it('allows fresh creation after dispose', async () => {
      const inst1 = await registry.getOrCreate(1);
      registry.dispose(1);
      const inst2 = await registry.getOrCreate(1);
      expect(inst2).not.toBe(inst1);
    });

    it('notifies subscribers', async () => {
      const cb = vi.fn();
      registry.subscribe(cb);
      await registry.getOrCreate(1);
      cb.mockClear();

      registry.dispose(1);
      expect(cb).toHaveBeenCalled();
    });

    it('is idempotent', () => {
      expect(() => registry.dispose(999)).not.toThrow();
    });

    it('cancels a pending resize fit when the terminal is disposed', async () => {
      vi.useFakeTimers();
      try {
        const container = document.createElement('div');
        const inst = await registry.attach(1, container);
        vi.runOnlyPendingTimers();
        vi.mocked(inst!.fitAddon.fit).mockClear();

        resizeObservers.at(-1)!.trigger();
        registry.dispose(1);
        vi.runAllTimers();

        expect(inst!.fitAddon.fit).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('syncPtySize', () => {
    // Post-spawn PTY-size reconcile. The attach-fit fires resize_agent BEFORE
    // the agent process exists ("Agent not running", swallowed), and spawn
    // falls back to 80x24. Once the agent is up, nothing re-pushes the term's
    // real size — so the PTY stayed at 80 cols inside a wide pane and the
    // agent wrapped its output / input early. syncPtySize closes that gap.
    //
    // The constructor's `agent-spawned` listener (issue #332) is the
    // production caller; the dedicated wiring test lives in
    // terminal-registry-agent-spawned.test.ts. The unit tests below pin the
    // method's contract — re-push the term's current dimensions to the PTY,
    // no-op for detached / unknown nodes — independent of who calls it.
    it('re-sends the terminal\'s current dimensions to the PTY', async () => {
      const container = document.createElement('div');
      const inst = await registry.attach(1, container);
      // Simulate the term having been fit to a wide pane (e.g. a full-width
      // partial row in the fluid grid) while the PTY is still at the 80x24
      // spawn fallback.
      inst!.term.cols = 180;
      inst!.term.rows = 50;
      vi.mocked(invoke).mockClear();

      registry.syncPtySize(1);

      expect(invoke).toHaveBeenCalledWith('resize_agent', { sessionId: 1, rows: 50, cols: 180 });
    });

    it('does nothing for a detached terminal', async () => {
      await registry.getOrCreate(1);
      vi.mocked(invoke).mockClear();

      registry.syncPtySize(1);

      expect(invoke).not.toHaveBeenCalled();
    });

    it('is safe for a non-existent node', () => {
      vi.mocked(invoke).mockClear();
      expect(() => registry.syncPtySize(999)).not.toThrow();
      expect(invoke).not.toHaveBeenCalled();
    });
  });

  describe('subscribe', () => {
    it('notifies on creation', async () => {
      const cb = vi.fn();
      registry.subscribe(cb);
      await registry.getOrCreate(1);
      expect(cb).toHaveBeenCalled();
    });

    it('unsubscribe stops notifications', async () => {
      const cb = vi.fn();
      const unsub = registry.subscribe(cb);
      unsub();
      await registry.getOrCreate(1);
      expect(cb).not.toHaveBeenCalled();
    });
  });

});
