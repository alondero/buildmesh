/** Mobile text contrast across the surfaces used by the SPA. */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import ts from 'typescript';
import { STATUS_CONFIG } from '../../src/lib/status';
import type { AgentNode } from '../../src/mobile/api';
import { NodeRow } from '../../src/mobile/components/nodeList/NodeRow';
import ChangesScreen from '../../src/mobile/screens/ChangesScreen';

// ---------- WCAG contrast helpers -----------------------------------------

function srgbChannelToLinear(c: number): number {
  const cs = c / 255;
  return cs <= 0.03928 ? cs / 12.92 : Math.pow((cs + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`Not a 6-digit hex colour: ${hex}`);
  const r = parseInt(m[1], 16);
  const g = parseInt(m[2], 16);
  const b = parseInt(m[3], 16);
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

function compositeOver(rgba: string, surface: string): string {
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(
    rgba,
  );
  if (!m) throw new Error(`Not an rgb/rgba colour: ${rgba}`);
  const channels = [Number(m[1]), Number(m[2]), Number(m[3])];
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  const under = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(surface);
  if (!under) throw new Error(`Not a 6-digit hex surface: ${surface}`);
  const hex = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  const mix = (fg: number, bg: number) => fg * alpha + bg * (1 - alpha);
  return `#${hex(mix(channels[0], parseInt(under[1], 16)))}${hex(mix(channels[1], parseInt(under[2], 16)))}${hex(mix(channels[2], parseInt(under[3], 16)))}`;
}

function contrastRatio(fg: string, bg: string): number {
  const L1 = relativeLuminance(fg);
  const L2 = relativeLuminance(bg);
  const lighter = Math.max(L1, L2);
  const darker = Math.min(L1, L2);
  return (lighter + 0.05) / (darker + 0.05);
}

// ---------- Token extraction ----------------------------------------------

const MOBILE_CSS = readFileSync(
  resolve(__dirname, '../../src/mobile/styles.css'),
  'utf8',
);

const LIGHT_CSS = /:root\[data-theme="light"\]\s*\{([^}]*)\}/.exec(MOBILE_CSS)![1];

function readMobileVar(name: string, css = MOBILE_CSS): string {
  const re = new RegExp(`--${name}\\s*:\\s*([^;]+);`);
  const m = re.exec(css);
  if (!m) throw new Error(`Missing mobile token --${name}`);
  return m[1].trim();
}

const MOBILE_SURFACES = ['bg', 'surface', 'surface-2', 'surface-3'] as const;
const MOBILE_TEXT_TIERS = ['text', 'text-dim', 'text-faint'] as const;

const LIGHT_WASHES = [...LIGHT_CSS.matchAll(/--[\w-]+-(?:dim|wash|glow)\s*:\s*(rgba\([^)]*\))/g)].map(match => match[1]);

function paintedInLight(colour: string, under: string): string {
  const value = colour.replace(/^var\(--([\w-]+)\)$/, (_, name: string) => readMobileVar(name, LIGHT_CSS));
  return value.startsWith('#') ? value : compositeOver(value, under);
}

function lowestLightRatio(colour: string, backdrops: string[]): number {
  return Math.min(...backdrops.map(backdrop => contrastRatio(paintedInLight(colour, backdrop), backdrop)));
}

const lightSurfaces = (names: readonly string[]) => names.map(name => readMobileVar(name, LIGHT_CSS));
const LIGHT_BACKDROPS = lightSurfaces(MOBILE_SURFACES)
  .flatMap(surface => [surface, ...LIGHT_WASHES.map(wash => compositeOver(wash, surface))]);

interface TextColour {
  where: string;
  colour: string;
}

const NEUTRAL_TEXT = ['inherit', ...[...MOBILE_TEXT_TIERS, 'on-accent'].map(name => `var(--${name})`)];
const MOBILE_DIR = resolve(__dirname, '../../src/mobile');

function stylesheetTextColours(): TextColour[] {
  const rules = MOBILE_CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g);
  return [...rules].flatMap(([, selector, body]) =>
    [...body.matchAll(/(?<![\w-])color\s*:\s*([^;]+)/g)]
      .map(match => ({ where: selector.trim(), colour: match[1].trim() })));
}

function inlineTextColours(path: string): { literal: TextColour[]; computed: string[] } {
  const file = ts.createSourceFile(path, readFileSync(resolve(MOBILE_DIR, path), 'utf8'), ts.ScriptTarget.Latest, true);
  const literal: TextColour[] = [];
  const computed: string[] = [];
  const constants = new Map<string, ts.Expression>();
  const uses: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      constants.set(node.name.text, node.initializer);
    }
    if ((ts.isPropertyAssignment(node) || ts.isJsxAttribute(node)) && node.name.getText() === 'color' && node.initializer) {
      uses.push(node.initializer as ts.Expression);
    }
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'color') uses.push(node.name);
    ts.forEachChild(node, visit);
  };
  const collect = (value: ts.Expression) => {
    const constant = ts.isIdentifier(value) ? constants.get(value.text) : undefined;
    if (ts.isStringLiteralLike(value)) literal.push({ where: path, colour: value.text });
    else if (ts.isConditionalExpression(value)) [value.whenTrue, value.whenFalse].forEach(collect);
    else if (ts.isJsxExpression(value) && value.expression) collect(value.expression);
    else if (constant) collect(constant);
    else computed.push(`${path}: ${value.getText()}`);
  };
  visit(file);
  uses.forEach(collect);
  return { literal, computed };
}

const SELF_CONTAINED_DARK_CARD = 'ErrorBoundary.tsx';
const INLINE_TEXT = readdirSync(MOBILE_DIR, { recursive: true, encoding: 'utf8' })
  .map(path => path.replaceAll('\\', '/'))
  .filter(path => path.endsWith('.tsx') && path !== SELF_CONTAINED_DARK_CARD)
  .sort()
  .map(inlineTextColours);
const HUED_TEXT = [...stylesheetTextColours(), ...INLINE_TEXT.flatMap(({ literal }) => literal)]
  .filter(({ colour }) => !NEUTRAL_TEXT.includes(colour));

const NODE: AgentNode = {
  id: 1,
  mesh_id: 1,
  name: 'node',
  path: '/repo',
  branch: null,
  provider: 'anthropic',
  status: 'idle',
  cli_session_id: null,
  created_at: '2026-06-11T00:00:00Z',
};

// ---------- Tests ----------------------------------------------------------

describe('mobile text contrast (WCAG AA)', () => {
  for (const tier of MOBILE_TEXT_TIERS) {
    for (const surface of MOBILE_SURFACES) {
      it(`--${tier} clears 4.5:1 on --${surface}`, () => {
        const ratio = contrastRatio(
          readMobileVar(tier),
          readMobileVar(surface),
        );
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  it('--on-accent clears 4.5:1 on --accent and --accent-dim', () => {
    const onAccent = readMobileVar('on-accent');
    expect(contrastRatio(onAccent, readMobileVar('accent'))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(onAccent, readMobileVar('accent-dim'))).toBeGreaterThanOrEqual(4.5);
  });

  it('--on-accent clears 4.5:1 on the resting action fill over the surfaces it rests on', () => {
    const onAccent = readMobileVar('on-accent');
    for (const surface of MOBILE_SURFACES) {
      const fill = compositeOver(readMobileVar('accent-rest'), readMobileVar(surface));
      expect(contrastRatio(onAccent, fill)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(['dark', 'light'])('peak chip and card text clear 4.5:1 on the amber wash in the %s theme', theme => {
    const css = theme === 'dark' ? MOBILE_CSS : MOBILE_CSS.slice(MOBILE_CSS.indexOf(':root[data-theme="light"]'));
    const token = (name: string) => new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(css)![1].trim();
    const card = compositeOver(token('amber-wash'), token('surface'));
    const chip = compositeOver(token('amber-wash'), card);
    expect(contrastRatio(token('amber-strong'), chip)).toBeGreaterThanOrEqual(4.5);
    for (const tier of MOBILE_TEXT_TIERS) {
      expect(contrastRatio(token(tier), card)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('the text hierarchy stays monotonic on --bg', () => {
    const bg = readMobileVar('bg');
    const primary = contrastRatio(readMobileVar('text'), bg);
    const secondary = contrastRatio(readMobileVar('text-dim'), bg);
    const muted = contrastRatio(readMobileVar('text-faint'), bg);
    expect(primary).toBeGreaterThan(secondary);
    expect(secondary).toBeGreaterThan(muted);
  });
});

describe('hued mobile text and status marks in the light theme', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(Object.keys(STATUS_CONFIG) as AgentNode['status'][])('%s: the word clears 4.5:1 and the glyph 3:1', status => {
    render(createElement(NodeRow, { node: { ...NODE, status }, onClick: () => {} }));
    const word = screen.getByTestId('node-status-1').style.color;
    const glyph = screen.getByTestId('status-glyph').style.color;
    expect(lowestLightRatio(word, lightSurfaces(MOBILE_SURFACES)), `the word in ${word}`).toBeGreaterThanOrEqual(4.5);
    expect(lowestLightRatio(glyph, lightSurfaces(['bg', 'surface'])), `the glyph in ${glyph}`).toBeGreaterThanOrEqual(3);
  });

  it.each(HUED_TEXT)('$where: $colour clears 4.5:1 on every surface and wash', ({ colour }) => {
    expect(lowestLightRatio(colour, LIGHT_BACKDROPS)).toBeGreaterThanOrEqual(4.5);
  });

  it('every other inline colour reads a theme-aware table or a prop whose callers are scanned', () => {
    expect(INLINE_TEXT.flatMap(({ computed }) => computed)).toEqual([
      'components/StatusGlyph.tsx: color',
      'components/nodeList/NodeRow.tsx: statusColor(node.status).graphic',
      'components/nodeList/NodeRow.tsx: statusColor(node.status).text',
      'components/nodeList/SectionHeading.tsx: color',
      'screens/ChangesScreen.tsx: badge.text',
      'screens/NodeOverview.tsx: statusColor(node.status).text',
      'screens/NodeOverview.tsx: statusColor(node.status).graphic',
      'screens/UplinkScreen.tsx: statusColor(node.status).text',
      'screens/UplinkScreen.tsx: statusColor(node.status).graphic',
    ]);
  });

  it.each(['added', 'modified', 'deleted', 'renamed', 'untracked'])('the %s file badge clears 4.5:1 over its wash', async status => {
    vi.stubGlobal('fetch', async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.includes('/git/status') ? [{ path: 'file.ts', status, additions: 1, deletions: 1 }] : {}),
    }));
    render(createElement(ChangesScreen, { node: NODE, onBack: () => {}, onOpenDiff: () => {}, onOpenPr: () => {} }));
    const badge = (await screen.findByTestId('changes-file-file.ts')).querySelector('span')!;
    const chips = lightSurfaces(['surface', 'surface-2']).map(card => paintedInLight(badge.style.background, card));
    expect(lowestLightRatio(badge.style.color, chips), `${badge.style.color} on ${badge.style.background}`).toBeGreaterThanOrEqual(4.5);
  });
});
