import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNodeUplink, type UplinkReader } from '../../src/hooks/useNodeUplink';
import type { NodeUplink } from '../../src/types/generated/NodeUplink';

const answer = (patch: Partial<NodeUplink> = {}): NodeUplink => ({
  node_id: 1, structured_chat: 'projected', status: 'running', observed_at_ms: 0, status_since_ms: null, updated_at_ms: null,
  revision: 'r1', unchanged: false, since: null, entries: [{ type: 'reply', key: 'a', text: 'a' }], has_earlier: true,
  unavailable: null, sync: 'following', read_only: null, ...patch,
});
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function follow(read: UplinkReader, initial = { nodeId: 1, enabled: true, moment: 'running' }) {
  return renderHook(props => useNodeUplink(props.nodeId, props.enabled, props.moment, read), { initialProps: initial });
}

describe('useNodeUplink', () => {
  it('reads often while the agent works, seldom when it is quiet, and not at all off screen', async () => {
    const read = vi.fn<UplinkReader>(async () => answer());
    const { rerender } = follow(read);
    await pass(0);
    await pass(1_500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][1].revision).toBe('r1');
    read.mockResolvedValue(answer({ status: 'ready', unchanged: true, entries: [] }));
    await pass(1_500);
    await pass(3_000);
    expect(read).toHaveBeenCalledTimes(3);
    await pass(2_000);
    expect(read).toHaveBeenCalledTimes(4);
    rerender({ nodeId: 1, enabled: false, moment: 'running' });
    await pass(60_000);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('reads the whole window again at a turn boundary', async () => {
    const read = vi.fn<UplinkReader>(async () => answer());
    const { rerender } = follow(read);
    await pass(0);
    rerender({ nodeId: 1, enabled: true, moment: 'ready' });
    await pass(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][1].revision).toBeNull();
  });

  it('never shows one node the conversation of another', async () => {
    let finish: (value: NodeUplink) => void = () => undefined;
    const read = vi.fn<UplinkReader>(nodeId => nodeId === 1 ? Promise.resolve(answer()) : new Promise(resolve => { finish = resolve; }));
    const { result, rerender } = follow(read);
    await pass(0);
    expect(result.current.uplink?.entries).toHaveLength(1);
    rerender({ nodeId: 2, enabled: true, moment: 'running' });
    expect(result.current.uplink).toBeNull();
    await act(async () => { finish(answer({ node_id: 2, entries: [] })); });
    expect(result.current.uplink?.entries).toEqual([]);
  });

  it('keeps the conversation through a failed read and recovers', async () => {
    const read = vi.fn<UplinkReader>(async () => answer());
    const { result } = follow(read);
    await pass(0);
    read.mockRejectedValueOnce(new Error('database is locked'));
    await pass(1_500);
    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.uplink?.entries).toHaveLength(1);
    await pass(1_500);
    expect(result.current.error).toBeNull();
  });

  it('reaches further back on request until the limit', async () => {
    const read = vi.fn<UplinkReader>(async () => answer());
    const { result } = follow(read);
    await pass(0);
    act(() => result.current.loadEarlier?.());
    expect(result.current.loadingEarlier).toBe(true);
    await pass(0);
    expect(read.mock.calls[read.mock.calls.length - 1][1]).toEqual({ revision: null, since: null, turns: 120 });
    expect(result.current.loadingEarlier).toBe(false);
    for (let n = 0; n < 2; n += 1) { act(() => result.current.loadEarlier?.()); await pass(0); }
    expect(read.mock.calls[read.mock.calls.length - 1][1].turns).toBe(400);
    expect(result.current.loadEarlier).toBeUndefined();
  });
});
