/**
 * `node-activated` is emitted only by the HTTP end-to-end test server
 * (`src-tauri/src/commands/test.rs`), never by the shipped backend
 * (issue #3049). The listener module therefore registers it only outside a
 * production build. Vite freezes `import.meta.env.MODE` at build time, so
 * this file evaluates the module with MODE=production to pin the omission.
 *
 * The module registry is re-evaluated here, so this case lives in its own
 * file: resetting modules inside `agent-node-listeners.test.ts` would
 * disturb the handler capture the rest of that file relies on.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { AgentNodeActionSurface } from '../../src/stores/agentNodeListeners';

function makeSurface(): AgentNodeActionSurface {
  return {
    fetchAgentNodes: async () => undefined,
    refreshIfStale: async () => undefined,
    setActiveNode: () => {},
    patchAgentNode: () => {},
    patchCircuitOwnershipState: () => {},
    refreshCircuitOwnerships: async () => undefined,
    setSemanticTurn: () => {},
    findAgentNode: () => undefined,
    removeAgentNode: () => {},
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('@tauri-apps/api/event');
  vi.resetModules();
});

describe('node-activated listener gating (issue #3049)', () => {
  it('subscribes only outside a production build', async () => {
    const { subscribesToNodeActivated } = await import('../../src/stores/agentNodeListeners');

    expect(subscribesToNodeActivated('test')).toBe(true);
    expect(subscribesToNodeActivated('development')).toBe(true);
    expect(subscribesToNodeActivated('production')).toBe(false);
  });

  it('does not register a handler for node-activated in a production build', async () => {
    vi.stubEnv('MODE', 'production');
    vi.resetModules();
    const listen = vi.fn().mockResolvedValue(() => {});
    vi.doMock('@tauri-apps/api/event', () => ({ listen }));

    const { attachAgentNodeListeners } = await import('../../src/stores/agentNodeListeners');
    await attachAgentNodeListeners(makeSurface());

    const names = listen.mock.calls.map(([name]) => name);
    expect(names).not.toContain('node-activated');
    // The rest of the listener set is unchanged.
    expect(names).toContain('agent-lifecycle');
    expect(names).toHaveLength(9);
  });
});
