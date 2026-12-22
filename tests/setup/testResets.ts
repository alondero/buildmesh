import type { Plugin } from 'vite';

export const TEST_RESETS: Record<string, string> = {
  'src/lib/pathInvalidatedCache.ts': 'resetPathInvalidatedCacheForTests',
  'src/lib/providerCache.ts': 'resetProviderCachesForTests',
  'src/hooks/useProviderList.ts': '__resetSharedProviderListForTests',
  'src/hooks/useEscapeKey.ts': '_resetEscapeKeyStackForTests',
  'src/components/Sidebar/SpawnButtonCluster.tsx': '__resetDefaultChangedListeningForTests',
  'src/lib/streams/circuitRunStream.ts': '__resetCircuitRunStreamForTests',
  'src/lib/streams/providerListStream.ts': '__resetProviderListStreamForTests',
  'src/lib/streams/worktreeDirectoryStream.ts': '__resetWorktreeDirectoryStreamForTests',
  'src/lib/streams/meshSyncWarningStream.ts': '__resetMeshSyncWarningStreamForTests',
};

type ResetRegistry = Set<() => void>;
const REGISTRY = '__buildmeshTestResets';

export function runTestResets(): void {
  const registry = (globalThis as Record<string, unknown>)[REGISTRY] as ResetRegistry | undefined;
  registry?.forEach(reset => reset());
}

export function testResetsPlugin(): Plugin {
  return {
    name: 'buildmesh-test-resets',
    enforce: 'pre',
    transform(code, id) {
      const path = id.replaceAll('\\', '/').replace(/\?.*$/, '');
      const file = Object.keys(TEST_RESETS).find(candidate => path.endsWith(`/${candidate}`));
      if (!file) return null;
      const reset = TEST_RESETS[file];
      if (!new RegExp(`export function ${reset}\\(`).test(code)) {
        throw new Error(`${file} no longer exports ${reset}; update TEST_RESETS in tests/setup/testResets.ts.`);
      }
      return { code: `${code}\n;(globalThis.${REGISTRY} ??= new Set()).add(${reset});\n`, map: null };
    },
  };
}
