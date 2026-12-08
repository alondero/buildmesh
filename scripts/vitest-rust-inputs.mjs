// The Rust paths a Vitest contract test reads.
//
// Cargo compilation does not enforce these invariants: `ipc-contract.test.ts`
// compares `lib.rs` registration with the frontend invoke callers, and
// `async-command-blocking.test.ts` walks the command and HTTP route sources.
// Both CI's language classification and the local gate plan decide from this
// one list, so a change to a file a JavaScript test reads cannot run only the
// Rust graph while that test reports green-by-skip (issue #2323).
//
// A Vitest file that starts reading another src-tauri file must add it here;
// `tests/agent-infra/harness.test.mjs` pins a snapshot of every referencing
// line so a new reference forces that audit.
export const VITEST_READS_FROM_SRC_TAURI = [
  'capabilities/',
  'Cargo\\.',
  'tauri[^/]*\\.json$',
  'src/(?:$|commands/|services/mod\\.rs$|startup/mod\\.rs$|http/routes/|lib\\.rs$|agent/process/commands\\.rs$|agent/provider/adapters/opencode(?:2)?_attention_plugin\\.(?:js|ts)$)',
];

const VITEST_RUST_INPUT = new RegExp(`^src-tauri/(?:${VITEST_READS_FROM_SRC_TAURI.join('|')})`);

export function vitestReadsSrcTauri(path) {
  return VITEST_RUST_INPUT.test(String(path).replaceAll('\\', '/'));
}
