
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const SRC = resolve(__dirname, '../../src');
const RAW_SIZE = /(?<![\w-])text-(?:xs|sm|2xs)(?![\w-])/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
const APP_CSS = readFileSync(join(SRC, 'App.css'), 'utf8');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === 'mobile' || name === 'generated' ? [] : sources(path);
    }
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('type roles', () => {
  it('no desktop source uses a raw text-xs, text-sm or text-2xs', () => {
    const offenders = sources(SRC).flatMap((path) => {
      const lines = readFileSync(path, 'utf8').split('\n');
      return lines.flatMap((line, index) =>
        !COMMENT_LINE.test(line) && RAW_SIZE.test(line) ? [`${relative(SRC, path)}:${index + 1}`] : [],
      );
    });
    expect(offenders).toEqual([]);
  });

  it('draws every role at a whole pixel in both densities', () => {
    const sizes = [...APP_CSS.matchAll(/--text-(?:label|meta|micro):\s*calc\(([\d.]+)px/g)].map((m) => m[1]);
    expect(sizes).toEqual(['13', '11', '10']);
    const compact = [...APP_CSS.matchAll(/data-type-density='compact'\]\s*\.text-(?:label|meta)\s*{[^}]*font-size:\s*calc\(([\d.]+)px/g)].map((m) => m[1]);
    expect(compact).toEqual(['11', '10']);
  });
});
