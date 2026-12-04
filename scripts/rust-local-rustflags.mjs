export const MSVC_NO_PDB_FLAG = '-Clink-arg=/DEBUG:NONE';

function debugSymbolsRequested(value) {
  return typeof value === 'string' && value.trim() !== '' && !['0', 'false'].includes(value.trim().toLowerCase());
}

export function localRustFlags(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return {};
  if (debugSymbolsRequested(env.BUILDMESH_RUST_DEBUG_SYMBOLS)
    || debugSymbolsRequested(env.CARGO_PROFILE_DEV_DEBUG)
    || debugSymbolsRequested(env.CARGO_PROFILE_TEST_DEBUG)) return {};
  const existing = env.RUSTFLAGS?.trim() ?? '';
  if (existing.split(/\s+/).includes(MSVC_NO_PDB_FLAG)) return {};
  return { RUSTFLAGS: [existing, MSVC_NO_PDB_FLAG].filter(Boolean).join(' ') };
}
