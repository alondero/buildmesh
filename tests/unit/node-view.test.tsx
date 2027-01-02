import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/hooks/useProviderList', () => ({
  useProviderList: () => [
    { id: 'claude', harness_id: 'claude', label: 'Claude Code', configuration: null, capabilities: { structured_chat: 'projected' } },
    { id: 'kimi', harness_id: 'kimi', label: 'Kimi Code', configuration: null, capabilities: { structured_chat: 'none' } },
  ],
}));

import { useNodeView } from '../../src/hooks/useNodeView';
import { hasUplink, reportsUplink } from '../../src/lib/status';
import { useUplinkStore } from '../../src/stores/uplinkStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const node = (id: number, provider = 'claude') => ({ id, mesh_id: 1, name: `n${id}`, path: '/a', provider, status: 'ready' }) as AgentNode;
const view = (target: AgentNode) => renderHook(() => useNodeView(target)).result;

beforeEach(() => {
  localStorage.clear();
  useUplinkStore.setState({ preferred: 'terminal', views: {}, composers: {} });
});

describe('which view a node opens in', () => {
  it('is the terminal until someone picks the Uplink, then the Uplink for nodes not seen before', () => {
    const first = view(node(1));
    const second = view(node(2));
    expect(first.current.view).toBe('terminal');
    act(() => first.current.show('uplink'));
    expect(first.current.view).toBe('uplink');
    expect(second.current.view).toBe('terminal');
    expect(view(node(3)).current.view).toBe('uplink');
  });

  it('is always the terminal for a harness without an Uplink', () => {
    useUplinkStore.setState({ preferred: 'uplink' });
    expect(view(node(4, 'kimi')).current).toMatchObject({ available: false, view: 'terminal' });
    expect(useUplinkStore.getState().views[4]).toBeUndefined();
  });

  it('is remembered, and forgotten with the node', () => {
    const first = view(node(1));
    act(() => first.current.show('uplink'));
    expect(JSON.parse(localStorage.getItem('buildmesh.node-views')!)).toEqual({ preferred: 'uplink', views: { 1: 'uplink' } });
    act(() => useUplinkStore.getState().prune(new Set()));
    expect(useUplinkStore.getState().views).toEqual({ 1: 'uplink' });
    useUplinkStore.getState().prune(new Set([2]));
    expect(JSON.parse(localStorage.getItem('buildmesh.node-views')!).views).toEqual({});
  });
});

describe('hasUplink', () => {
  it('reads the live list, and the built-in table until the list arrives', () => {
    expect(hasUplink(node(1))).toBe(true);
    expect(hasUplink(node(1, 'kimi'))).toBe(false);
    expect(hasUplink(node(1, 'terminal'))).toBe(false);
    expect(hasUplink(node(1, 'never-heard-of-it'))).toBe(false);
  });
});

describe('reportsUplink', () => {
  const row = (capabilities?: object) => [{ id: 'claude', harness_id: 'claude', capabilities }] as unknown as Parameters<typeof reportsUplink>[1];

  it('believes only the connected desktop, so an older one keeps its phones on the agent page', () => {
    expect(reportsUplink(node(1), row({ structured_chat: 'projected' }))).toBe(true);
    expect(reportsUplink(node(1), row({ structured_chat: 'none' }))).toBe(false);
    expect(reportsUplink(node(1), row({}))).toBe(false);
    expect(reportsUplink(node(1), row())).toBe(false);
    expect(reportsUplink(node(1), undefined)).toBe(false);
  });
});
