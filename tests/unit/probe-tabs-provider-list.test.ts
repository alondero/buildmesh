import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '..', '..');
const PROBE_DIR = join(REPO_ROOT, 'src', 'components', 'Probe');

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkTsFiles(full, out);
    else if (/\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

function codeOf(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

describe('Probe tabs read the provider list from the shared hook (#2241)', () => {
  it('no file under src/components/Probe calls listProviders()', () => {
    const offenders = walkTsFiles(PROBE_DIR)
      .filter((file) => /\blistProviders\s*\(/.test(codeOf(file)))
      .map((file) => relative(REPO_ROOT, file).replace(/\\/g, '/'));
    expect(offenders).toEqual([]);
  });
});
