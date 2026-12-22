/**
 * The Android client's token mirror, recomputed — issue #2612.
 *
 * The native client used to hand-copy three things from the desktop and the
 * shared vocabulary: the Material colour roles (`MeshColors`), the type scale
 * (`BuildmeshTypography`), and the status vocabulary (`MeshColors.status`,
 * `workStatusShape`, `nodeLabel`). No test recomputed them, so the mirrors
 * drifted — the type scale had already left DESIGN.md's mobile scale — and the
 * status mirror failed soft: a status this build did not know rendered as a
 * muted grey dot with a generic label instead of admitting the gap.
 *
 * This file recomputes the mirror from the sources of truth:
 *   - the colour roles against the dark tokens in `src/App.css`
 *   - the status alphas against `src/mobile/styles.css`
 *   - the type scale against DESIGN.md's mobile scale
 *   - the status vocabulary against the generated table, which
 *     `scripts/generate-android-status-table.mjs` derives from `STATUS_CONFIG`
 *
 * The maps below name *which* source answers for *which* mirror entry. They
 * carry no numbers or colours of their own — the sizes come from DESIGN.md's
 * mobile scale and the colours from the stylesheets — so a retune in the
 * source fails here instead of drifting on the phone.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { BRAND_REGISTRY } from '../../src/lib/brandRegistry';
import { normalisePath, staleProviderMarks, vectorDrawable, writeProviderMarks } from '../../scripts/generate-android-provider-marks.mjs';
import { androidStatusTable, statusRows } from '../../scripts/generate-android-status-table.mjs';

const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');

const THEME_KT = 'android/app/src/main/java/dev/buildmesh/remote/Theme.kt';
const GLYPH_KT = 'android/app/src/main/java/dev/buildmesh/remote/WorkStatusGlyph.kt';
const API_KT = 'android/app/src/main/java/dev/buildmesh/remote/BuildmeshApi.kt';
const STATUS_TABLE_KT = 'android/app/src/main/java/dev/buildmesh/remote/MeshStatusTable.kt';
const STATUS_TS = 'src/lib/status.ts';

// ---------- Kotlin source readers ------------------------------------------

/** The body of a Kotlin block that opens with `header`, up to its closing brace. */
function kotlinBlock(source: string, header: string): string {
  const start = source.indexOf(header);
  if (start === -1) throw new Error(`Not found in the Kotlin source: ${header}`);
  const open = source.indexOf('{', start);
  if (open === -1) throw new Error(`No block after: ${header}`);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  throw new Error(`Unbalanced block after: ${header}`);
}

/**
 * The body of a Kotlin function: the braced block, or the expression of an
 * expression-bodied `fun` (which has no braces to match).
 */
function kotlinBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start === -1) throw new Error(`Not found in the Kotlin source: ${signature}`);
  const open = source.indexOf('{', start);
  const lineEnd = source.indexOf('\n', start);
  if (open === -1 || (lineEnd !== -1 && open > lineEnd)) {
    // An expression body: it runs to the end of the line.
    return source.slice(start, lineEnd === -1 ? source.length : lineEnd);
  }
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  throw new Error(`Unbalanced body after: ${signature}`);
}

// ---------- Colour maths ----------------------------------------------------

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** A CSS colour token — `#rrggbb` or `rgba(r, g, b, a)`. */
function cssColour(value: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    return {
      r: parseInt(hex[1].slice(0, 2), 16),
      g: parseInt(hex[1].slice(2, 4), 16),
      b: parseInt(hex[1].slice(4, 6), 16),
      a: 1,
    };
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(value);
  if (rgba) {
    return {
      r: Number(rgba[1]),
      g: Number(rgba[2]),
      b: Number(rgba[3]),
      a: rgba[4] === undefined ? 1 : Number(rgba[4]),
    };
  }
  throw new Error(`Unsupported colour: ${value}`);
}

/** The colour a `MeshColors` entry paints, resolving an alpha copy of another entry. */
function meshColour(source: string, palette: string, name: string): Rgba {
  const block = kotlinBlock(source, `object ${palette} : MeshPalette {`);
  const literal = new RegExp(`^\\s*(?:override\\s+)?val ${name} = Color\\(0x([0-9a-f]{8})\\)$`, 'im').exec(block);
  if (literal) {
    const argb = literal[1];
    return {
      r: parseInt(argb.slice(2, 4), 16),
      g: parseInt(argb.slice(4, 6), 16),
      b: parseInt(argb.slice(6, 8), 16),
      a: parseInt(argb.slice(0, 2), 16) / 255,
    };
  }
  const white = new RegExp(`^\\s*(?:override\\s+)?val ${name} = Color\\.(White|Black)\\.copy\\(alpha = ([\\d.]+)f?\\)$`, 'im').exec(block);
  if (white) {
    const channel = white[1] === 'White' ? 255 : 0;
    return { r: channel, g: channel, b: channel, a: Number(white[2]) };
  }
  const derived = new RegExp(`^\\s*(?:override\\s+)?val ${name} = (\\w+)\\.copy\\(alpha = ([\\d.]+)f?\\)$`, 'im').exec(block);
  if (derived) {
    const base = meshColour(source, palette, derived[1]);
    return { ...base, a: Number(derived[2]) };
  }
  throw new Error(`${palette} has no readable entry named ${name}`);
}

/** Two colours are the same when their channels match to the third decimal. */
function sameColour(left: Rgba, right: Rgba): boolean {
  return (
    left.r === right.r &&
    left.g === right.g &&
    left.b === right.b &&
    Math.abs(left.a - right.a) < 0.001
  );
}

function describeColour(colour: Rgba): string {
  return `rgb(${colour.r}, ${colour.g}, ${colour.b}) @ ${colour.a}`;
}

function linearChannel(channel: number): number {
  const scaled = channel / 255;
  return scaled <= 0.03928 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4);
}

function relativeLuminance(colour: Rgba): number {
  return (
    0.2126 * linearChannel(colour.r) +
    0.7152 * linearChannel(colour.g) +
    0.0722 * linearChannel(colour.b)
  );
}

function composite(foreground: Rgba, surface: Rgba): Rgba {
  const mix = (front: number, back: number) => front * foreground.a + back * (1 - foreground.a);
  return {
    r: mix(foreground.r, surface.r),
    g: mix(foreground.g, surface.g),
    b: mix(foreground.b, surface.b),
    a: 1,
  };
}

function contrastRatio(foreground: Rgba, surface: Rgba): number {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(surface));
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(surface));
  return (lighter + 0.05) / (darker + 0.05);
}

// ---------- CSS source readers ---------------------------------------------

/** A `--color-<name>` token from the dark theme in `src/App.css`. */
function appCssToken(source: string, name: string): string {
  const match = new RegExp(`--color-${name}\\s*:\\s*([^;]+);`).exec(source);
  if (!match) throw new Error(`Token --color-${name} is not declared in src/App.css`);
  return match[1].trim();
}

function appCssLightBlock(source: string): string {
  const start = source.indexOf('[data-theme="light"]');
  if (start < 0) throw new Error('src/App.css has no light theme block');
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(open + 1, index);
  }
  throw new Error('src/App.css light theme block is unbalanced');
}

function appCssLightToken(source: string, name: string): string {
  const block = appCssLightBlock(source);
  const match = new RegExp(`--color-${name}\\s*:\\s*([^;]+);`).exec(block);
  if (!match) throw new Error(`Token --color-${name} is not declared in src/App.css light theme`);
  return match[1].trim();
}

/** A `--<name>` custom property from the mobile stylesheet. */
function mobileToken(source: string, name: string): string {
  const end = source.indexOf('\n}');
  const root = source.slice(0, end);
  const match = new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(root);
  if (!match) throw new Error(`Token --${name} is not declared in src/mobile/styles.css`);
  return match[1].trim();
}

function mobileLightBlock(source: string): string {
  const start = source.indexOf(':root[data-theme="light"]');
  if (start < 0) throw new Error('src/mobile/styles.css has no light theme block');
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(open + 1, index);
  }
  throw new Error('src/mobile/styles.css light theme block is unbalanced');
}

function mobileLightToken(source: string, name: string): string {
  const match = new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(mobileLightBlock(source));
  if (!match) throw new Error(`Light token --${name} is not declared in src/mobile/styles.css`);
  return match[1].trim();
}

/** A colour property inside one CSS rule. */
function mobileRuleColour(source: string, rule: string, property: string): string {
  const block = new RegExp(`${rule.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(source);
  if (!block) throw new Error(`src/mobile/styles.css has no ${rule} rule`);
  const value = new RegExp(`${property}\\s*:\\s*([^;]+);`).exec(block[1]);
  if (!value) throw new Error(`${rule} sets no ${property}`);
  return value[1].trim();
}

// ---------- DESIGN.md's mobile scale ---------------------------------------

interface MobileScale {
  body: number;
  cardTitle: number;
  textField: number;
  metadata: number[];
  microLabel: number;
}

/**
 * The mobile type scale DESIGN.md states.
 *
 * The prose is the contract, so it is read from the prose: a reworded scale
 * fails here until the reader catches up, which is the point — the scale is
 * what the phone mirrors.
 */
function mobileScale(source: string): MobileScale {
  const paragraph = /\*\*Mobile scale\.\*\*\s*([\s\S]*?)\n\s*\n/.exec(source);
  if (!paragraph) throw new Error('DESIGN.md no longer states a mobile type scale');
  const text = paragraph[1].replace(/\s+/g, ' ');
  const step = (pattern: RegExp, what: string): number => {
    const match = pattern.exec(text);
    if (!match) throw new Error(`DESIGN.md's mobile scale no longer states the ${what} step`);
    return Number(match[1]);
  };
  const metadata = /(\d+)[–-](\d+)px metadata/.exec(text);
  if (!metadata) throw new Error("DESIGN.md's mobile scale no longer states the metadata range");
  return {
    body: step(/(\d+)px body/, 'body'),
    cardTitle: step(/(\d+)px card titles/, 'card title'),
    textField: step(/(\d+)px on text fields/, 'text field'),
    metadata: [Number(metadata[1]), Number(metadata[2])],
    microLabel: step(/(\d+)px floor for micro-labels/, 'micro-label floor'),
  };
}

/** The `MeshTypeScale` numbers Theme.kt mirrors the mobile scale into. */
function meshTypeScale(source: string): Map<string, number> {
  const block = kotlinBlock(source, 'object MeshTypeScale {');
  const scale = new Map<string, number>();
  for (const match of block.matchAll(/val\s+(\w+)\s*=\s*(\d+)/g)) scale.set(match[1], Number(match[2]));
  return scale;
}

/** The Material typography roles and the size each one asks for. */
function typographyRoles(source: string): Map<string, string> {
  const block = /private val BuildmeshTypography = Typography\(([\s\S]*?)\n\)/.exec(source);
  if (!block) throw new Error('Theme.kt has no BuildmeshTypography');
  const roles = new Map<string, string>();
  for (const match of block[1].matchAll(/(\w+)\s*=\s*textStyle\(([^,]+),/g)) {
    roles.set(match[1], match[2].trim());
  }
  return roles;
}

// ---------- The mirrors -----------------------------------------------------

/**
 * Which Material role answers for which step of the mobile scale.
 *
 * `bodyLarge` is Material's default text-field text, so it takes the text
 * field step; `titleMedium` and `titleSmall` name cards and card rows;
 * `bodySmall` and `labelMedium` are metadata; `labelSmall` is the micro-label
 * at the floor. The display and headline roles are page chrome above the
 * scale, and the test checks that relation rather than a number.
 */
const SCALE_ROLES: Record<string, string> = {
  titleLarge: 'textField',
  titleMedium: 'cardTitle',
  titleSmall: 'cardTitle',
  bodyLarge: 'textField',
  bodyMedium: 'body',
  bodySmall: 'metadata',
  labelLarge: 'cardTitle',
  labelMedium: 'metadataSmall',
  labelSmall: 'microLabel',
};

/** Which dark CSS token answers for which Material colour role. */
const MESH_COLOR_TOKENS: Record<string, string> = {
  background: 'bg-base',
  surface: 'bg-surface',
  overlay: 'bg-overlay',
  card: 'bg-card',
  cardHover: 'bg-card-hover',
  input: 'bg-input',
  selection: 'bg-selection',
  borderStrong: 'border-strong',
  borderDefault: 'border-default',
  borderSubtle: 'border-subtle',
  text: 'text-primary',
  secondary: 'text-secondary',
  muted: 'text-muted',
  accent: 'accent-cyan',
  violet: 'accent-violet',
  violetStrong: 'accent-violet-strong',
  green: 'accent-green',
  amber: 'accent-amber',
  red: 'accent-red',
  accentStrong: 'accent-cyan-strong',
  greenStrong: 'status-success-strong',
  amberStrong: 'status-warning-strong',
  redStrong: 'status-error-strong',
};

const MESH_STATUS_TEXT = ['accentStrong', 'greenStrong', 'amberStrong', 'redStrong', 'violetStrong', 'secondary', 'muted'];

describe('the Android colour mirror (#2612)', () => {
  const appCss = read('src/App.css');
  const theme = read(THEME_KT);

  it.each(Object.entries(MESH_COLOR_TOKENS))(
    'DarkMeshColors.%s mirrors the dark --color-%s token',
    (name, token) => {
      const expected = cssColour(appCssToken(appCss, token));
      const actual = meshColour(theme, 'DarkMeshColors', name);
      expect(
        sameColour(actual, expected),
        `DarkMeshColors.${name} is ${describeColour(actual)} but --color-${token} is ${describeColour(expected)}`,
      ).toBe(true);
    },
  );

  it.each(Object.entries(MESH_COLOR_TOKENS))(
    'LightMeshColors.%s mirrors the light --color-%s token',
    (name, token) => {
      const expected = cssColour(appCssLightToken(appCss, token));
      const actual = meshColour(theme, 'LightMeshColors', name);
      expect(
        sameColour(actual, expected),
        `LightMeshColors.${name} is ${describeColour(actual)} but --color-${token} is ${describeColour(expected)}`,
      ).toBe(true);
    },
  );

  it.each(['DarkMeshColors', 'LightMeshColors'])('%s status text reads at 4.5:1 on the page and on a card', palette => {
    for (const surface of ['background', 'card']) {
      for (const name of MESH_STATUS_TEXT) {
        const ratio = contrastRatio(meshColour(theme, palette, name), meshColour(theme, palette, surface));
        expect(ratio, `${palette}.${name} on ${surface} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('the resting action fill is the accent at one alpha in both themes and clients', () => {
    const mobile = read('src/mobile/styles.css');
    for (const [palette, token] of [
      ['DarkMeshColors', 'accent-rest'],
      ['LightMeshColors', 'accent-rest'],
    ] as const) {
      const rest = new RegExp(`--accent-rest:\\s*rgba\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*([\\d.]+)\\s*\\)`)
      const value = palette === 'DarkMeshColors'
        ? (rest.exec(mobile.slice(0, mobile.indexOf(':root[data-theme="light"]'))) ?? rest.exec(mobile))
        : rest.exec(mobileLightBlock(mobile));
      expect(value, `${palette} needs a mobile --accent-rest rgba value`).not.toBeNull();
      const accent = meshColour(theme, palette, 'accent');
      const fill = meshColour(theme, palette, 'accentRest');
      expect(fill.r).toBe(accent.r);
      expect(fill.g).toBe(accent.g);
      expect(fill.b).toBe(accent.b);
      expect(fill.a).toBeCloseTo(Number(value![4]), 5);
      expect([Number(value![1]), Number(value![2]), Number(value![3])]).toEqual([accent.r, accent.g, accent.b]);
    }
  });

  it('the filled controls paint the resting fill rather than the hover accent', () => {
    const mobile = read('src/mobile/styles.css');
    for (const rule of ['.btn-primary', '.spawn-split-main', '.mobile-nav-plus']) {
      expect(mobileRuleColour(mobile, rule, 'background'), `${rule} must use the resting fill`).toBe('var(--accent-rest)');
    }
    expect(read('src/mobile/screens/TerminalScreen.tsx')).toContain('background: "var(--accent-rest)"');
    const factory = theme.indexOf('fun buildmeshButtonColors()');
    expect(factory, 'Theme.kt must own the shared filled-button colors').toBeGreaterThanOrEqual(0);
    expect(theme.slice(factory, theme.indexOf('\n\n', factory))).toContain('containerColor = MeshColors.accentRest');
    expect(theme.slice(factory, theme.indexOf('\n\n', factory))).toContain('contentColor = MeshColors.onAccent');
  });

  it.each([
    ['attentionRing', 'attention-ring', false],
    ['attentionRing', 'attention-ring', true],
  ])('MeshColors.%s mirrors the %s mobile token (light=%s)', (name, token, light) => {
    const mobile = read('src/mobile/styles.css');
    const raw = light ? mobileLightToken(mobile, token) : mobileToken(mobile, token);
    const expected = cssColour(raw);
    const actual = meshColour(theme, light ? 'LightMeshColors' : 'DarkMeshColors', name);
    expect(
      sameColour(actual, expected),
      `${light ? 'LightMeshColors' : 'DarkMeshColors'}.${name} is ${describeColour(actual)} but --${token} is ${describeColour(expected)}`,
    ).toBe(true);
  });

  it.each([
    ['DarkMeshColors', false, 'violet-strong-dim', 'violetStrongDim'],
    ['LightMeshColors', true, 'violet-strong-dim', 'violetStrongDim'],
  ])('%s.%s mirrors the mobile stylesheet --%s', (palette, light, token, name) => {
    const mobile = read('src/mobile/styles.css');
    const raw = light ? mobileLightToken(mobile, token) : mobileToken(mobile, token);
    const expected = cssColour(raw);
    const actual = meshColour(theme, palette, name);
    expect(
      sameColour(actual, expected),
      `${palette}.${name} is ${describeColour(actual)} but --${token} is ${describeColour(expected)}`,
    ).toBe(true);
  });

  it.each([
    ['DarkMeshColors', false, 'approveBorder', 'green-border'],
    ['DarkMeshColors', false, 'rejectBorder', 'red-border-strong'],
    ['LightMeshColors', true, 'approveBorder', 'green-border'],
    ['LightMeshColors', true, 'rejectBorder', 'red-border-strong'],
  ])('%s.%s mirrors the mobile stylesheet --%s', (palette, light, name, token) => {
    const mobile = read('src/mobile/styles.css');
    const raw = light ? mobileLightToken(mobile, token) : mobileToken(mobile, token);
    const expected = cssColour(raw);
    const actual = meshColour(theme, palette, name);
    expect(
      sameColour(actual, expected),
      `${palette}.${name} is ${describeColour(actual)} but --${token} is ${describeColour(expected)}`,
    ).toBe(true);
  });

  it.each(['DarkMeshColors', 'LightMeshColors'])(
    '%s text tiers clear WCAG AA on every surface the Android client paints text onto',
    (palette) => {
      const surfaces = ['background', 'surface', 'overlay', 'card', 'cardHover', 'input'] as const;
      for (const tier of ['text', 'secondary', 'muted'] as const) {
        for (const surface of surfaces) {
          const ratio = contrastRatio(
            meshColour(theme, palette, tier),
            meshColour(theme, palette, surface),
          );
          expect(
            ratio,
            `${palette}.${tier} on ${palette}.${surface} is ${ratio.toFixed(2)}:1, below 4.5:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    },
  );

  it.each(['DarkMeshColors', 'LightMeshColors'])(
    '%s primary text clears WCAG AA on the selection surface',
    (palette) => {
      const ratio = contrastRatio(
        meshColour(theme, palette, 'text'),
        meshColour(theme, palette, 'selection'),
      );
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(['DarkMeshColors', 'LightMeshColors'])(
    '%s filled-action label clears WCAG AA on the accent and resting fill over every surface',
    (palette) => {
      const onAccent = meshColour(theme, palette, 'onAccent');
      expect(contrastRatio(onAccent, meshColour(theme, palette, 'accent'))).toBeGreaterThanOrEqual(4.5);
      const resting = meshColour(theme, palette, 'accentRest');
      for (const surface of ['background', 'surface', 'card', 'cardHover', 'selection'] as const) {
        const fill = composite(resting, meshColour(theme, palette, surface));
        const ratio = contrastRatio(onAccent, fill);
        expect(
          ratio,
          `${palette}.onAccent on accentRest over ${surface} is ${ratio.toFixed(2)}:1, below 4.5:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(['DarkMeshColors', 'LightMeshColors'])(
    '%s text hierarchy stays monotonic on the app background',
    (palette) => {
      const background = meshColour(theme, palette, 'background');
      const primary = contrastRatio(meshColour(theme, palette, 'text'), background);
      const secondary = contrastRatio(meshColour(theme, palette, 'secondary'), background);
      const muted = contrastRatio(meshColour(theme, palette, 'muted'), background);
      expect(primary).toBeGreaterThan(secondary);
      expect(secondary).toBeGreaterThan(muted);
      expect(muted).toBeGreaterThan(1);
    },
  );

  it('light mobile surfaces and text tokens mirror the light palette', () => {
    const mobile = read('src/mobile/styles.css');
    const mapping: [string, string][] = [
      ['bg', 'bg-base'],
      ['surface', 'bg-surface'],
      ['surface-2', 'bg-card'],
      ['surface-3', 'bg-card-hover'],
      ['text', 'text-primary'],
      ['text-dim', 'text-secondary'],
      ['text-faint', 'text-muted'],
      ['accent', 'accent-cyan'],
    ];
    for (const [mobileTokenName, appToken] of mapping) {
      const actual = cssColour(mobileLightToken(mobile, mobileTokenName));
      const expected = cssColour(appCssLightToken(appCss, appToken));
      expect(
        sameColour(actual, expected),
        `mobile light --${mobileTokenName} is ${describeColour(actual)} but --color-${appToken} is ${describeColour(expected)}`,
      ).toBe(true);
    }
  });
});

describe('the Android type scale (#2612)', () => {
  const design = read('DESIGN.md');
  const theme = read(THEME_KT);

  it('MeshTypeScale mirrors the mobile scale DESIGN.md states', () => {
    const scale = mobileScale(design);
    const mirrored = meshTypeScale(theme);
    expect(mirrored.get('body')).toBe(scale.body);
    expect(mirrored.get('cardTitle')).toBe(scale.cardTitle);
    expect(mirrored.get('textField')).toBe(scale.textField);
    expect(mirrored.get('microLabel')).toBe(scale.microLabel);
    // The metadata step is a range, so the phone holds both of its ends.
    const bySize = (left: number, right: number) => left - right;
    expect(
      [mirrored.get('metadata'), mirrored.get('metadataSmall')].sort(bySize),
    ).toEqual([...scale.metadata].sort(bySize));
  });

  it.each(Object.entries(SCALE_ROLES))('the %s role reads the %s step', (role, step) => {
    const roles = typographyRoles(theme);
    expect(roles.get(role)).toBe(`MeshTypeScale.${step}`);
  });

  it('no role renders below the micro-label floor', () => {
    const scale = meshTypeScale(theme);
    const floor = scale.get('microLabel') ?? 0;
    for (const [role, size] of typographyRoles(theme)) {
      const resolved = size.startsWith('MeshTypeScale.')
        ? scale.get(size.slice('MeshTypeScale.'.length))
        : Number(size);
      expect(resolved, `${role} is ${size}`).toBeGreaterThanOrEqual(floor);
    }
  });

  it('the display and headline roles stay above the card-title step', () => {
    const scale = meshTypeScale(theme);
    const cardTitle = scale.get('cardTitle') ?? 0;
    for (const [role, size] of typographyRoles(theme)) {
      if (!/^(display|headline)/.test(role)) continue;
      const resolved = size.startsWith('MeshTypeScale.')
        ? scale.get(size.slice('MeshTypeScale.'.length))
        : Number(size);
      expect(resolved, `${role} is ${size}`).toBeGreaterThan(cardTitle);
    }
  });
});

describe('the Android status vocabulary (#2612)', () => {
  const statusSource = read(STATUS_TS);
  const table = read(STATUS_TABLE_KT);

  it('the committed table is what the generator produces from STATUS_CONFIG', () => {
    expect(table).toBe(androidStatusTable(statusSource));
  });

  it('carries the STATUS_CONFIG statuses with their label, colour, glyph and dot', () => {
    const rows = statusRows(statusSource);
    const block = /val entries: List<MeshStatus> = listOf\(([\s\S]*?)\n {4}\)/.exec(table);
    if (!block) throw new Error('The generated table has no entries list');
    const entries = block[1].match(/MeshStatus\([^)]*\)/g) ?? [];
    expect(entries).toHaveLength(rows.length);
    rows.forEach((row, index) => {
      expect(entries[index]).toBe(
        `MeshStatus("${row.status}", "${row.label}", 0xff${row.hex.slice(1).toLowerCase()}L, "${row.glyph}", "${row.dot}", ${row.pulsing})`,
      );
    });
  });

  it('names a status this build does not know an explicit gap', () => {
    expect(table).toContain('val Unknown = MeshStatus("unknown", "Unknown status", 0xffef4444L, "cross", "?", false)');
    expect(table).toContain('fun resolve(status: String): MeshStatus = byStatus[status] ?: Unknown');
  });

  it('escapes a label so Kotlin reads it literally', () => {
    // Kotlin reads a bare `$` as a template start and rejects a raw newline
    // inside a string, so the generator escapes both.
    const grown = statusSource.replace("    label: 'Ready',", "    label: 'Needs \"$5\" input',");
    expect(grown, 'the fixture must actually change a label').not.toBe(statusSource);
    expect(androidStatusTable(grown)).toContain('MeshStatus("ready", "Needs \\"\\$5\\" input", ');
  });

});

describe('the Android provider marks (#3324)', () => {
  it('the committed drawables and table are what the generator produces from brandRegistry', () => {
    expect(staleProviderMarks()).toEqual([]);
  });

  it('covers every id the desktop registry resolves', () => {
    const table = read('android/app/src/main/java/dev/buildmesh/remote/ProviderMarkTable.kt');
    const ids = [...table.matchAll(/listOf\(("[^)]*)\), 0x/g)].flatMap(match => [...match[1].matchAll(/"([^"]+)"/g)].map(id => id[1]));
    expect(ids.sort()).toEqual([...BRAND_REGISTRY.keys()].sort());
  });

  it('regenerating removes a drawable whose brand is gone, and only that', () => {
    const target = mkdtempSync(resolve(tmpdir(), 'provider-marks-'));
    try {
      writeProviderMarks(target);
      const drawables = resolve(target, 'android/app/src/main/res/drawable');
      writeFileSync(resolve(drawables, 'provider_retired.xml'), '<vector />');
      writeFileSync(resolve(drawables, 'ic_launcher.xml'), '<vector />');
      expect(staleProviderMarks(target)).toEqual(['provider_retired.xml']);

      writeProviderMarks(target);

      expect(staleProviderMarks(target)).toEqual([]);
      expect(readFileSync(resolve(drawables, 'ic_launcher.xml'), 'utf8')).toBe('<vector />');
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('refuses a gradient it would draw wrongly, and strokes at the SVG default width', () => {
    const mark = (gradient: string) => `<svg viewBox="0 0 24 24"><linearGradient id="g" ${gradient}><stop offset="0%" stop-color="#111111"></stop>`
      + '<stop offset="100%" stop-color="#222222"></stop></linearGradient><path fill="url(#g)" d="M1 2h3"></path></svg>';
    expect(vectorDrawable(mark('x1="0%" x2="100%" y1="50%" y2="50%"'))).toContain('android:startColor="#111111"');
    expect(() => vectorDrawable(mark('x1="0%" x2="0%" y1="0%" y2="100%"'))).toThrow('unsupported gradient g');
    expect(vectorDrawable('<svg viewBox="0 0 24 24"><path fill="none" stroke="white" d="M1 2h3"></path></svg>')).toContain('android:strokeWidth="1"');
  });

  it('separates packed arc flags and repeated commands the way SVG reads them', () => {
    expect(normalisePath('M1 2a3 3 0 013-3')).toBe(normalisePath('M 1 2 a 3 3 0 0 1 3 -3'));
    expect(normalisePath('M.5.5l1-1')).toBe(normalisePath('M .5 .5 l 1 -1'));
  });
});
