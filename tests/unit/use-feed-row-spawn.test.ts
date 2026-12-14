import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useFeedRowSpawn } from '../../src/hooks/useFeedRowSpawn';

describe('useFeedRowSpawn (#2241)', () => {
  it('starts idle: nothing spawning, no dropdown open, no errors', () => {
    const { result } = renderHook(() => useFeedRowSpawn<number>());
    expect(result.current.spawningKey).toBeNull();
    expect(result.current.busy).toBe(false);
    expect(result.current.openDropdownKey).toBeNull();
    expect(result.current.isSpawning(101)).toBe(false);
    expect(result.current.isOpen(101)).toBe(false);
    expect(result.current.errorFor(101)).toBeUndefined();
  });

  it('toggleDropdown opens one row at a time and toggling it again closes it', () => {
    const { result } = renderHook(() => useFeedRowSpawn<number>());
    act(() => result.current.toggleDropdown(101));
    expect(result.current.isOpen(101)).toBe(true);
    act(() => result.current.toggleDropdown(102));
    expect(result.current.isOpen(101)).toBe(false);
    expect(result.current.isOpen(102)).toBe(true);
    act(() => result.current.toggleDropdown(102));
    expect(result.current.openDropdownKey).toBeNull();
  });

  it('marks the row spawning while the action is in flight and clears it after', async () => {
    const { result } = renderHook(() => useFeedRowSpawn<number>());
    let resolveAction!: () => void;
    let runPromise!: Promise<void>;
    act(() => {
      runPromise = result.current.run(101, () =>
        new Promise<void>((resolve) => { resolveAction = resolve; }));
    });
    expect(result.current.isSpawning(101)).toBe(true);
    expect(result.current.busy).toBe(true);
    await act(async () => {
      resolveAction();
      await runPromise;
    });
    expect(result.current.isSpawning(101)).toBe(false);
    expect(result.current.busy).toBe(false);
  });

  it('closes the dropdown after a successful spawn', async () => {
    const { result } = renderHook(() => useFeedRowSpawn<number>());
    act(() => result.current.toggleDropdown(101));
    await act(async () => {
      await result.current.run(101, async () => undefined);
    });
    expect(result.current.openDropdownKey).toBeNull();
    expect(result.current.errorFor(101)).toBeUndefined();
  });

  it('records the failure per row, reports it via onError, and clears spawning', async () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useFeedRowSpawn<number>({ onError }));
    act(() => result.current.toggleDropdown(101));
    await act(async () => {
      await result.current.run(101, async () => { throw new Error('boom'); });
    });
    expect(result.current.errorFor(101)).toBe('boom');
    expect(result.current.errorFor(102)).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 101);
    expect(result.current.isSpawning(101)).toBe(false);
    expect(result.current.isOpen(101)).toBe(true);
  });

  it('clears the row error when a retry starts', async () => {
    const { result } = renderHook(() => useFeedRowSpawn<number>());
    await act(async () => {
      await result.current.run(101, async () => { throw new Error('boom'); });
    });
    expect(result.current.errorFor(101)).toBe('boom');
    await act(async () => {
      await result.current.run(101, async () => undefined);
    });
    expect(result.current.errorFor(101)).toBeUndefined();
  });

  it('works with string keys (archived session ids)', async () => {
    const { result } = renderHook(() => useFeedRowSpawn<string>());
    act(() => result.current.toggleDropdown('s-abc-1'));
    await act(async () => {
      await result.current.run('s-abc-1', async () => { throw new Error('no transcript'); });
    });
    expect(result.current.isOpen('s-abc-1')).toBe(true);
    expect(result.current.errorFor('s-abc-1')).toBe('no transcript');
    expect(result.current.isSpawning('s-abc-1')).toBe(false);
  });
});
