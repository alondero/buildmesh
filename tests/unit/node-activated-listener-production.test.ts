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
    expect(names).toContain('agent-lifecycle');
    expect(names).toHaveLength(9);
  });
});
