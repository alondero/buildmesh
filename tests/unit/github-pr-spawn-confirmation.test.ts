import { describe, expect, it, vi, afterEach } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock('../../src/lib/tauri/_invoke', () => ({ _invoke: invokeMock }));

import { createPrNode } from '../../src/lib/tauri/github';

describe('createPrNode shared-branch confirmation', () => {
  afterEach(() => {
    invokeMock.mockReset();
    vi.restoreAllMocks();
  });

  it('asks once and retries with the backend confirmation flag', async () => {
    const draft = { prefill: 'review', node: { id: 9 } };
    invokeMock
      .mockRejectedValueOnce('shared-active-branch: branch feat/x already has an active agent node')
      .mockResolvedValueOnce(draft);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    await expect(createPrNode(3, 42, 'Title', 'feat/x', 'sha')).resolves.toBe(draft);

    expect(confirmSpy).toHaveBeenCalledOnce();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock.mock.calls[0][1].confirmSharedBranch).toBeUndefined();
    expect(invokeMock.mock.calls[1][1].confirmSharedBranch).toBe(true);
  });

  it('keeps the rejection when confirmation is declined', async () => {
    invokeMock.mockRejectedValueOnce('shared-active-branch: branch feat/x already has an active agent node');
    vi.spyOn(window, 'confirm').mockReturnValue(false);

    await expect(createPrNode(3, 42, 'Title', 'feat/x', 'sha')).rejects.toMatch(/shared-active-branch/);

    expect(invokeMock).toHaveBeenCalledTimes(1);
  });
});
