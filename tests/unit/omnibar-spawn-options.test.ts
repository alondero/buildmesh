import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSpawnOptions } from '../../src/components/CommandOmnibar/omnibarActions';
import { __resetProviderCachesForTests } from '../../src/lib/tauri';
import type { SpawnOption } from '../../src/lib/groups';

const { listProvidersMock } = vi.hoisted(() => ({ listProvidersMock: vi.fn() }));

vi.mock('../../src/lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri')>()),
  listProviders: listProvidersMock,
}));

const codex: SpawnOption = {
  id: 'codex', label: 'Codex', harness_id: 'codex', provider_id: null,
  is_proxied: false, group_key: 'codex', color: '', icon: '', runtime: 'windows',
};
const bareRoute: SpawnOption = {
  ...codex, id: 'codex:minimax', label: 'MiniMax', provider_id: 'minimax', is_proxied: true,
};
const savedRoute: SpawnOption = {
  ...bareRoute,
  id: 'launch/codex-minimax',
  label: 'MiniMax thinking',
  configuration: {
    id: 'launch/codex-minimax', name: 'MiniMax thinking', spawn_option_id: 'codex:minimax',
    model: null, effort: null, extra_args: null,
  },
};

describe('omnibar spawn option loading', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    __resetProviderCachesForTests();
  });

  it('keeps saved configurations while omitting bare nested provider routes', async () => {
    listProvidersMock.mockResolvedValue([codex, bareRoute, savedRoute]);

    await expect(loadSpawnOptions()).resolves.toEqual([
      expect.objectContaining({ id: 'codex' }),
      expect.objectContaining({ id: 'launch/codex-minimax', configuration: expect.objectContaining({ name: 'MiniMax thinking' }) }),
    ]);
  });

  it('rejects when the provider catalogue load fails so the palette can surface the error', async () => {
    listProvidersMock.mockRejectedValue(new Error('backend unavailable'));

    await expect(loadSpawnOptions()).rejects.toThrow('backend unavailable');
  });
});
