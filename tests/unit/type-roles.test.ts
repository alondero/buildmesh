/**
 * Type roles — components size text with the three role classes.
 *
 * `text-label` (13px), `text-meta` (11px) and `text-micro` (10px) are the
 * only sizes below `text-base` a desktop component may use (DESIGN.md
 * §Typography). Tailwind's own `text-sm` / `text-xs` are rem steps that land
 * on fractional pixels at the 13px root, and `text-2xs` predates the roles;
 * a call site that picks one of them is choosing a size instead of saying
 * what the text is, and falls outside the Compact ladder.
 *
 * The mobile SPA (`src/mobile/`) runs no Tailwind and is out of scope.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const SRC = resolve(__dirname, '../../src');
const RAW_SIZE = /(?<![\w-])text-(?:xs|sm|2xs)(?![\w-])/g;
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
        RAW_SIZE.test(line) ? [`${relative(SRC, path)}:${index + 1}`] : [],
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
