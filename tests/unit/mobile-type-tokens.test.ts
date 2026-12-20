import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { textSize } from '../../src/mobile/textSize';

const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');

const design = read('DESIGN.md');
const styles = read('src/mobile/styles.css');
const theme = read('android/app/src/main/java/dev/buildmesh/remote/Theme.kt');

const STEPS: Record<string, string> = {
  body: '--mobile-type-body',
  cardTitle: '--mobile-type-card-title',
  textField: '--mobile-type-text-field',
  metadata: '--mobile-type-metadata',
  metadataSmall: '--mobile-type-metadata-small',
  microLabel: '--mobile-type-micro-label',
};

function rootBlock(source: string): string {
  const start = source.indexOf(':root {');
  if (start < 0) throw new Error('src/mobile/styles.css has no :root block');
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(open + 1, index);
  }
  throw new Error('src/mobile/styles.css :root block is unbalanced');
}

function designScale(): { body: number; cardTitle: number; textField: number; metadata: number[]; microLabel: number } {
  const paragraph = /\*\*Mobile scale\.\*\*\s*([\s\S]*?)\n\s*\n/.exec(design);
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

function androidScale(): Map<string, number> {
  const start = theme.indexOf('object MeshTypeScale {');
  if (start < 0) throw new Error('Theme.kt has no MeshTypeScale');
  const open = theme.indexOf('{', start);
  const close = theme.indexOf('}', open);
  const block = theme.slice(open + 1, close);
  const scale = new Map<string, number>();
  for (const match of block.matchAll(/val\s+(\w+)\s*=\s*(\d+)/g)) scale.set(match[1], Number(match[2]));
  return scale;
}

describe('mobile type tokens', () => {
  it('declares the scale in the first :root block aligned with DESIGN.md and MeshTypeScale', () => {
    const root = rootBlock(styles);
    const scale = designScale();
    const android = androidScale();
    const declared: Record<string, number> = {};
    for (const [name, token] of Object.entries(STEPS)) {
      const match = new RegExp(`${token}\\s*:\\s*(\\d+)px;`).exec(root);
      expect(match, `${token} must be declared in the first :root block`).not.toBeNull();
      declared[name] = Number(match![1]);
    }
    expect(declared.body).toBe(scale.body);
    expect(declared.cardTitle).toBe(scale.cardTitle);
    expect(declared.textField).toBe(scale.textField);
    expect(declared.microLabel).toBe(scale.microLabel);
    expect([declared.metadata, declared.metadataSmall].sort((a, b) => a - b)).toEqual(
      [...scale.metadata].sort((a, b) => a - b),
    );
    for (const [name] of Object.entries(STEPS)) {
      expect(declared[name], `MeshTypeScale.${name}`).toBe(android.get(name));
    }
  });

  it('consumes each token with the text scale and leaves no raw scale literal in the stylesheet', () => {
    for (const token of Object.values(STEPS)) {
      expect(styles, `${token} must be consumed`).toContain(`calc(var(${token}) * var(--mobile-text-scale, 1))`);
    }
    expect(styles).not.toMatch(/calc\((?:10|11|12|13|15|16)px \* var\(--mobile-text-scale/);
  });

  it('maps textSize steps onto the tokens and keeps off-scale literals', () => {
    expect(textSize(10)).toBe('calc(var(--mobile-type-micro-label) * var(--mobile-text-scale, 1))');
    expect(textSize(11)).toBe('calc(var(--mobile-type-metadata-small) * var(--mobile-text-scale, 1))');
    expect(textSize(12)).toBe('calc(var(--mobile-type-metadata) * var(--mobile-text-scale, 1))');
    expect(textSize(13)).toBe('calc(var(--mobile-type-body) * var(--mobile-text-scale, 1))');
    expect(textSize(15)).toBe('calc(var(--mobile-type-card-title) * var(--mobile-text-scale, 1))');
    expect(textSize(16)).toBe('calc(var(--mobile-type-text-field) * var(--mobile-text-scale, 1))');
    expect(textSize(14)).toBe('calc(14px * var(--mobile-text-scale, 1))');
  });
});
