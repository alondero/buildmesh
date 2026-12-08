import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  _resetShortcutRateGatesForTests,
  dispatchShortcut,
  shortcutBindings,
} from '../../src/lib/shortcutDispatch';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { makeAgentNode } from './helpers/makeAgentNode';
import { seedAgentNodes } from './helpers/seedAgentNodes';

describe('jump-to-next-awaiting dispatch (issue #64)', () => {
  beforeEach(() => {
    _resetShortcutRateGatesForTests();
    seedAgentNodes([]);
    useMeshStore.setState({ selectedMeshId: null });
    useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('binds CommandOrControl+Period → action jump-to-next-awaiting on both platforms', () => {
    for (const mac of [true, false]) {
      const binding = shortcutBindings(mac).find(b => b.action === 'jump-to-next-awaiting');
      expect(binding?.key, `mac=${mac}`).toBe('CommandOrControl+Period');
    }
  });

  it('uses CommandOrControl (not bare Ctrl/Cmd) so the binding matches both platforms', () => {
    // Regression guard: a future change that hard-codes `Ctrl+Period` would
    // leave macOS users without a way to cycle. The accelerator must use the
    // platform-aware `CommandOrControl` combinator.
    const keys = shortcutBindings(false).map(b => b.key);
    expect(keys).not.toContain('Ctrl+Period');
    expect(keys).not.toContain('Cmd+Period');
  });

  it('moves focus to the next awaiting node when the action is fired', () => {
    seedAgentNodes([
      makeAgentNode({ id: 1, mesh_id: 1, position: 0, status: 'running' }),
      makeAgentNode({ id: 2, mesh_id: 1, position: 1, status: 'awaiting_input' }),
    ], 1);

    expect(dispatchShortcut('jump-to-next-awaiting')).toBe('handled');
    expect(useAgentNodeStore.getState().activeNodeId).toBe(2);
  });

  it('leaves the active node alone when nothing is awaiting input', () => {
    // The "no-op" case must not steal focus from the user's current prompt.
    seedAgentNodes([makeAgentNode({ id: 1, mesh_id: 1, position: 0, status: 'running' })], 1);
    expect(dispatchShortcut('jump-to-next-awaiting')).toBe('handled');
    expect(useAgentNodeStore.getState().activeNodeId).toBe(1);
  });
});
