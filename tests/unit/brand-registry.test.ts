import { describe, expect, it } from 'vitest';
import { brandFor } from '../../src/lib/brandRegistry';

describe('brandFor', () => {
  it('resolves a Proxied Spawn Option id to its provider brand', () => {
    expect(brandFor('claude:minimax')).toMatchObject({
      id: 'minimax',
      chipHex: '#6366f1',
      chipClass: 'bg-indigo-500',
    });
  });

  it('returns the same brand record for canonical and alias ids', () => {
    expect(brandFor('claude')).toBe(brandFor('anthropic'));
  });

  it('uses the backend brand id when a native profile id has no recognisable suffix', () => {
    expect(brandFor('kimi-preview-3')).toBeUndefined();
    expect(brandFor('kimi-preview-3', 'kimi')).toBe(brandFor('kimi'));
  });

  it('keeps the provider brand for a proxied option', () => {
    expect(brandFor('claude:minimax', 'minimax')).toBe(brandFor('minimax'));
  });

  it('falls back to suffix parsing when the backend brand id does not resolve', () => {
    expect(brandFor('kimi-wsl-3f2a', 'unknown-brand')).toBe(brandFor('kimi'));
  });

  it('keeps Kimi identity stable across canonical and composite ids', () => {
    const kimi = brandFor('kimi');
    expect(brandFor('claude:kimi')).toBe(kimi);
    expect(kimi).toMatchObject({
      id: 'kimi',
      chipHex: '#00c4c4',
      chipClass: 'bg-cyan-500',
    });
  });

  it('registers Cursor with its official brand treatment', () => {
    expect(brandFor('cursor')).toMatchObject({
      id: 'cursor',
      chipHex: '#1B1913',
      chipClass: 'bg-neutral-900',
    });
  });

  it('registers DeepSeek with its official brand treatment', () => {
    // Issue #1127: the primary brand id is `deepseek` (matching the
    // First-class Model Provider account id), with `dsh` and
    // `deepseek-harness` kept as aliases so the harness-side brand chip
    // still resolves. All four ids (canonical + three aliases) must point
    // at the same Brand record.
    const ds = brandFor('deepseek');
    expect(brandFor('dsh')).toBe(ds);
    expect(brandFor('deepseek-harness')).toBe(ds);
    expect(brandFor('claude:deepseek')).toBe(ds);
    expect(ds).toMatchObject({
      id: 'deepseek',
      chipHex: '#1E88E5',
      chipClass: 'bg-blue-600',
    });
  });

  it('registers Command Code with its official brand treatment', () => {
    const cc = brandFor('commandcode');
    expect(brandFor('cmdc')).toBe(cc);
    expect(brandFor('command-code')).toBe(cc);
    expect(brandFor('claude:commandcode')).toBe(cc);
    expect(cc).toMatchObject({
      id: 'commandcode',
      chipHex: '#8C4EDD',
      chipClass: 'bg-purple-600',
    });
  });

  it('registers Muse Code with the Meta brand treatment', () => {
    const muse = brandFor('muse-code');
    expect(brandFor('muse')).toBe(muse);
    expect(muse).toMatchObject({
      id: 'muse-code',
      chipHex: '#0866FF',
      chipClass: 'bg-blue-600',
    });
    // The official Meta infinity-loop mark ships inline (monochrome via
    // currentColor), not as an image asset or the old placeholder glyph.
    expect(muse?.icon.kind).toBe('inline');
  });

  it('registers Freebuff with its official brand treatment', () => {
    const fb = brandFor('freebuff');
    expect(brandFor('claude:freebuff')).toBe(fb);
    expect(fb).toMatchObject({
      id: 'freebuff',
      chipHex: '#f97316',
      chipClass: 'bg-orange-500',
    });
  });

  it('registers Perch with an orange letter mark', () => {
    const perch = brandFor('perch');
    expect(perch).toMatchObject({
      id: 'perch',
      chipHex: '#c2410c',
      chipClass: 'bg-orange-600',
    });
    expect(perch?.icon.kind).toBe('inline');
  });

  it('registers Devin with its official mark', () => {
    const devin = brandFor('devin');
    expect(devin).toMatchObject({
      id: 'devin',
      chipHex: '#2563eb',
      chipClass: 'bg-blue-600',
    });
    expect(devin?.icon.kind).toBe('inline');
  });

  it('shows Claude Cloud as Claude', () => {
    expect(brandFor('claude-cloud')).toBe(brandFor('anthropic'));
  });

  it('registers Cline with its mascot-green brand treatment', () => {
    // Issue #1773: the native `cline` harness id resolves to its own inline
    // mark (the official CC0 Simple Icons path), not the wire fallback glyph.
    const cline = brandFor('cline');
    expect(cline).toMatchObject({
      id: 'cline',
      chipHex: '#3DDC84',
      chipClass: 'bg-emerald-400',
    });
    expect(cline?.icon.kind).toBe('inline');
  });

  it('returns undefined for an unregistered provider', () => {
    expect(brandFor('claude:custom-account')).toBeUndefined();
    expect(brandFor('mystery')).toBeUndefined();
  });

  // ----- Cross-runtime profile ids (Refs #1713, the structural fix) -----
  //
  // `brandFor` is currently a stringly-typed lookup that has to
  // reverse-engineer the runtime suffix out of the profile id; this block
  // papers over the smell for the runtime suffixes the Rust side emits
  // today (`-wsl[-<hex>]` and `-windows`) so the registered brand mark
  // shows on every cross-runtime row. The structural fix (carry
  // `adapter_id` on `ProviderInfo`, reshape `brandFor` to take structured
  // input, retire these regexes) is tracked in #1713.

  // The WSL auto-detector
  // (`agent/detection.rs::detect_wsl_profiles`) builds profile ids as
  // `<harness>-wsl-<distrohash>` where the hash is the lowercase hex of
  // the WSL distribution name (Ubuntu -> `5562756e7475`). Single source
  // of truth for the hash so the test names don't drift.
  const WSL_DISTRO_HASH_UBUNTU = '5562756e7475';

  it('resolves a bare WSL profile id to its harness brand (muse-wsl -> muse-code)', () => {
    expect(brandFor('muse-wsl')).toBe(brandFor('muse'));
    expect(brandFor('muse-wsl')?.id).toBe('muse-code');
  });

  it(`resolves a hashed WSL profile id to its harness brand (muse-wsl-${WSL_DISTRO_HASH_UBUNTU} -> muse-code)`, () => {
    // The brand lookup must ignore the distro hash and resolve to the
    // same Brand record the bare WSL and native ids do.
    const hashed = `muse-wsl-${WSL_DISTRO_HASH_UBUNTU}`;
    expect(brandFor(hashed)).toBe(brandFor('muse'));
    expect(brandFor(hashed)?.chipHex).toBe('#0866FF');
  });

  it(`resolves other WSL harnesses (codex-wsl, codex-wsl-${WSL_DISTRO_HASH_UBUNTU}) to their harness brand`, () => {
    // The fix must generalise across harnesses — Codex in WSL would
    // otherwise drop to its fallback glyph too.
    expect(brandFor('codex-wsl')).toBe(brandFor('codex'));
    expect(brandFor(`codex-wsl-${WSL_DISTRO_HASH_UBUNTU}`)).toBe(brandFor('codex'));
  });

  it('resolves a Windows-runtime profile id to its harness brand (mcode-windows -> minimax)', () => {
    // The Windows-runtime profile idiom (`detection.rs:300`,
    // `detection.rs:538`) is `<harness>-windows`. `mcode` is an alias
    // for `minimax`; the lookup must reach the brand record via the
    // alias chain, the same way `brandFor('mcode')` does.
    expect(brandFor('mcode-windows')).toBe(brandFor('mcode'));
    expect(brandFor('mcode-windows')?.id).toBe('minimax');
  });

  it('tightens the WSL hash to lowercase hex (muse-wsl-zzzzz fails closed)', () => {
    // The Rust side emits the distro hash as lowercase hex (`hex()` on
    // the distro name). The regex restricts the optional `-<hash>` group
    // to `[0-9a-f]+` so a future format change fails closed (the lookup
    // returns undefined rather than silently aliasing the wrong harness
    // prefix). Pin the failure mode here so a regression to `\w+` is
    // caught immediately.
    expect(brandFor('muse-wsl-zzzzzzzzz')).toBeUndefined();
  });
});
