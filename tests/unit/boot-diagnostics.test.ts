import { describe, expect, it } from 'vitest';
import { classifyBoot } from '../e2e/utils/boot-diagnostics';

describe('classifyBoot', () => {
  it('calls an empty #root a delayed boot, not a missing control', () => {
    expect(classifyBoot({ rootChildCount: 0, colourButtonCount: 0 })).toBe('delayed-boot');
    expect(classifyBoot({ rootChildCount: -1, colourButtonCount: 0 })).toBe('delayed-boot');
  });

  it('calls a mounted app without the button a missing control', () => {
    expect(classifyBoot({ rootChildCount: 1, colourButtonCount: 0 })).toBe('missing-control');
  });

  it('calls a mounted app with the button booted', () => {
    expect(classifyBoot({ rootChildCount: 1, colourButtonCount: 2 })).toBe('booted');
  });
});
