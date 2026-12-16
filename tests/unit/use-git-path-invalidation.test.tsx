import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { emit } from '@tauri-apps/api/event';
import { useGitPathInvalidation } from '../../src/hooks/useGitPathInvalidation';
import { GIT_CHANGED } from '../../src/lib/events';

// Force the helper to behave as on Windows so the case-insensitive +
// backslash normalisation branches run regardless of the host running
// the suite. Mirrors the other primitive-level tests.
vi.mock('../../src/lib/platform', () => ({
  isMac: false,
  isWindows: true,
}));

describe('useGitPathInvalidation (issue #357)', () => {
  it('invokes the callback on a matching GIT_CHANGED event for the watched path', async () => {
    const cb = vi.fn();
    renderHook(() => useGitPathInvalidation('/repo', cb));
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/repo' });
    });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('does NOT invoke the callback for an event on a different path', async () => {
    const cb = vi.fn();
    renderHook(() => useGitPathInvalidation('/repo', cb));
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/other' });
    });
    expect(cb).not.toHaveBeenCalled();
  });

  it('unsubscribes on unmount — no callbacks after the component is gone', async () => {
    const cb = vi.fn();
    const { unmount } = renderHook(() => useGitPathInvalidation('/repo', cb));
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/repo' });
    });
    expect(cb).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/repo' });
    });
    expect(cb).toHaveBeenCalledTimes(1); // unchanged
  });

  it('drops the OLD-path callback when path changes mid-mount (race fix, issue #357)', async () => {
    // The hand-rolled `useEffect(() => subscribeGitPathInvalidation(path, cb))`
    // pattern has a race: when `path` changes, the cleanup unsubscribes
    // the old path and the new effect re-subscribes the new path. An
    // event that fires AFTER the cleanup but BEFORE the new subscription
    // resolves can re-invoke the *old* `cb` against the *new* component.
    // The hook flips a `cancelled` flag in the cleanup, so any in-flight
    // or queued callback invocation that races the path change is
    // short-circuited.
    //
    // Pin: after the path change, an emit on the OLD path must NOT
    // invoke the new cb. (The OLD path's subscription is unsubscribed
    // in the cleanup, so the listener is gone — this test pins the
    // listener teardown. The cancelled-flag protection is the second
    // line of defense for the gap between the cleanup's
    // `cancelled = true` and the listener's removal.)
    const cb = vi.fn();
    const { rerender, unmount } = renderHook(
      ({ path }: { path: string }) => useGitPathInvalidation(path, cb),
      { initialProps: { path: '/old' } }
    );

    await act(async () => {
      await emit(GIT_CHANGED, { path: '/old' });
    });
    expect(cb).toHaveBeenCalledTimes(1);

    // Switch paths — the cleanup unsubscribes /old, the next effect
    // subscribes /new.
    rerender({ path: '/new' });
    // Emit on the OLD path — the /old subscription is gone, so the
    // hook's listener is the only thing in the mock set for /old. With
    // the cleanup having unsubscribed, this emit must reach zero
    // subscribers and the cb must NOT be called.
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/old' });
    });
    expect(cb).toHaveBeenCalledTimes(1); // unchanged

    // Emit on the NEW path — the new subscription fires.
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/new' });
    });
    expect(cb).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('drops the callback when the path becomes null/undefined (disables the subscription)', async () => {
    const cb = vi.fn();
    const { rerender } = renderHook(
      ({ path }: { path: string | null }) => useGitPathInvalidation(path, cb),
      { initialProps: { path: '/repo' as string | null } }
    );
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/repo' });
    });
    expect(cb).toHaveBeenCalledTimes(1);

    rerender({ path: null });
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/repo' });
    });
    expect(cb).toHaveBeenCalledTimes(1); // unchanged
  });

  it('invokes the latest callback after a rerender with a new callback identity', async () => {
    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const { rerender } = renderHook(
      ({ cb }: { cb: () => void }) =>
        useGitPathInvalidation('/repo', cb),
      { initialProps: { cb: cb1 } }
    );

    await act(async () => {
      await emit(GIT_CHANGED, { path: '/repo' });
    });
    expect(cb1).toHaveBeenCalledTimes(1);
    expect(cb2).not.toHaveBeenCalled();

    rerender({ cb: cb2 });
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/repo' });
    });
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb1).toHaveBeenCalledTimes(1);
  });
});

describe('useGitPathInvalidation extraPaths (issue #1519)', () => {
  it('invokes the callback for events under an extra dir outside the watched root', async () => {
    const cb = vi.fn();
    renderHook(() => useGitPathInvalidation('/repo/mesh', cb, { extraPaths: ['/tmp/wt'] }));
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/tmp/wt/my-node' });
    });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('still matches the watched root and legacy worktree prefix with extras set', async () => {
    const cb = vi.fn();
    renderHook(() => useGitPathInvalidation('/repo/mesh', cb, { extraPaths: ['/tmp/wt'] }));
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/repo/mesh/.claude/worktrees/n' });
    });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('does NOT invoke for unrelated paths even with extras set', async () => {
    const cb = vi.fn();
    renderHook(() => useGitPathInvalidation('/repo/mesh', cb, { extraPaths: ['/tmp/wt'] }));
    await act(async () => {
      await emit(GIT_CHANGED, { path: '/elsewhere/x' });
    });
    expect(cb).not.toHaveBeenCalled();
  });
});
