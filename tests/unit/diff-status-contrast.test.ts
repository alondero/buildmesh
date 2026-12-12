import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileDiffStatusMeta } from '../../src/lib/status';

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface Rgba extends Rgb {
  a: number;
}

function srgbChannelToLinear(c: number): number {
  const cs = c / 255;
  return cs <= 0.03928 ? cs / 12.92 : Math.pow((cs + 0.055) / 1.055, 2.4);
}

function relativeLuminance({ r, g, b }: Rgb): number {
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const a = relativeLuminance(fg);
  const b = relativeLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function cssColour(value: string): Rgba {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value.trim());
  if (hex) {
    return {
      r: parseInt(hex[1], 16),
      g: parseInt(hex[2], 16),
      b: parseInt(hex[3], 16),
      a: 1,
    };
  }
  const rgba = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i.exec(value.trim());
  if (rgba) {
    return {
      r: Number(rgba[1]),
      g: Number(rgba[2]),
      b: Number(rgba[3]),
      a: Number(rgba[4]),
    };
  }
  throw new Error(`Unsupported colour: ${value}`);
}

function over(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
  };
}

const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');
const APP_CSS = read('src/App.css');
const MOBILE_CSS = read('src/mobile/styles.css');
const THEME_KT = read('android/app/src/main/java/dev/buildmesh/remote/Theme.kt');

function themeTokens(theme: 'dark' | 'light'): Map<string, string> {
  const scope = theme === 'dark'
    ? /@theme\s*\{([\s\S]*?)\n\}/.exec(APP_CSS)?.[1]
    : /\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/.exec(APP_CSS)?.[1];
  if (!scope) throw new Error(`Could not read the ${theme} token scope from src/App.css`);
  const tokens = new Map<string, string>();
  for (const match of scope.matchAll(/--color-([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens.set(match[1], match[2].trim());
  }
  return tokens;
}

function token(theme: 'dark' | 'light', name: string): Rgb {
  const value = themeTokens(theme).get(name);
  if (!value) throw new Error(`Token --color-${name} is not declared for the ${theme} theme`);
  return cssColour(value);
}

function mobileToken(name: string): string {
  const match = new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(MOBILE_CSS);
  if (!match) throw new Error(`Token --${name} is not declared in src/mobile/styles.css`);
  return match[1].trim();
}

function androidColour(name: string): Rgba {
  const literal = new RegExp(`val ${name} = Color\\(0x([0-9a-f]{8})\\)`, 'i').exec(THEME_KT);
  if (!literal) throw new Error(`MeshColors has no literal entry named ${name}`);
  const argb = literal[1];
  return {
    r: parseInt(argb.slice(2, 4), 16),
    g: parseInt(argb.slice(4, 6), 16),
    b: parseInt(argb.slice(6, 8), 16),
    a: parseInt(argb.slice(0, 2), 16) / 255,
  };
}

function sameColour(left: Rgba, right: Rgba): boolean {
  return left.r === right.r && left.g === right.g && left.b === right.b && Math.abs(left.a - right.a) < 0.001;
}

function textTokenName(colorClass: string): string {
  const match = /^text-(.+)$/.exec(colorClass);
  if (!match) throw new Error(`Not a text colour class: ${colorClass}`);
  return match[1];
}

describe('renamed diff-status contrast (#2742)', () => {
  const meta = fileDiffStatusMeta('renamed');

  it('mirrors the renamed dark foreground and wash into the mobile and Android tokens', () => {
    expect(sameColour(cssColour(mobileToken('violet-strong')), cssColour(meta.hex))).toBe(true);
    expect(sameColour(cssColour(mobileToken('violet-strong-dim')), cssColour(meta.hexBg))).toBe(true);
    expect(sameColour(androidColour('violetStrong'), cssColour(meta.hex))).toBe(true);
  });

  it('clears 4.5:1 on the mobile chip as rendered', () => {
    const foreground = cssColour(meta.hex);
    const wash = cssColour(meta.hexBg);
    const background = over(wash, wash.a, token('dark', 'bg-base'));
    const ratio = contrastRatio(foreground, background);
    expect(ratio, `dark mobile renamed badge: ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['dark', 'light'] as const)('clears 4.5:1 for the theme-aware letter over the matching violet wash in the %s theme', (theme) => {
    const foreground = token(theme, textTokenName(meta.color));
    const wash = cssColour(meta.hexBg);
    const background = over(foreground, wash.a, token(theme, 'bg-base'));
    const ratio = contrastRatio(foreground, background);
    expect(ratio, `${theme} renamed badge: ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['dark', 'light'] as const)('the graphic violet baseline fails the same composed measurement in the %s theme', (theme) => {
    const foreground = token(theme, 'accent-violet');
    const background = over(foreground, 0.15, token(theme, 'bg-base'));
    const ratio = contrastRatio(foreground, background);
    expect(ratio, `${theme} graphic violet baseline unexpectedly passed: ${ratio.toFixed(2)}:1`).toBeLessThan(4.5);
  });
});
