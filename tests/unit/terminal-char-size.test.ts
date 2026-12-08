import { describe, expect, it, vi } from 'vitest';
import { charSizeServiceOf, measureGlyphs } from '../../src/components/Terminal/charSizeService';

function terminalWith(service: unknown): unknown {
  return { _core: { _charSizeService: service } };
}

describe('xterm glyph measurement adapter', () => {
  it('invokes the private char-size service once', () => {
    const measure = vi.fn();
    const term = terminalWith({ measure });

    expect(measureGlyphs(term)).toBe(true);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(charSizeServiceOf(term)).not.toBeNull();
  });

  it('reports a missing hook instead of throwing', () => {
    expect(measureGlyphs({})).toBe(false);
    expect(charSizeServiceOf({ _core: {} })).toBeNull();
    expect(measureGlyphs({ _core: { _charSizeServiceV2: { measure: vi.fn() } } })).toBe(false);
  });

  it('ignores a service whose measure is not callable', () => {
    const term = terminalWith({ measure: 'not-a-function' });

    expect(charSizeServiceOf(term)).toBeNull();
    expect(measureGlyphs(term)).toBe(false);
  });

  it('survives a non-object terminal', () => {
    for (const term of [null, undefined, 7, 'terminal', []]) {
      expect(charSizeServiceOf(term)).toBeNull();
      expect(measureGlyphs(term)).toBe(false);
    }
  });
});
