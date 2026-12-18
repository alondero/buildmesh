export const VITEST_READS_FROM_SRC_TAURI = [
  'capabilities/',
  'Cargo\\.',
  'tauri[^/]*\\.json$',
  'src/(?:$|commands/|services/mod\\.rs$|services/fixtures/|startup/mod\\.rs$|http/routes/|lib\\.rs$|agent/process/commands\\.rs$|agent/provider/adapters/opencode(?:2)?_attention_plugin\\.(?:js|ts)$|process_util_git_timeout_tests\\.rs$)',
];

const VITEST_RUST_INPUT = new RegExp(`^src-tauri/(?:${VITEST_READS_FROM_SRC_TAURI.join('|')})`);

export function vitestReadsSrcTauri(path) {
  return VITEST_RUST_INPUT.test(String(path).replaceAll('\\', '/'));
}
