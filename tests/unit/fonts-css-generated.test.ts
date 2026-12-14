import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('src/fonts.css', () => {
  it('matches what scripts/generate-font-css.mjs produces from the installed font packages', () => {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'generate-font-css.mjs'), '--check'], { encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('uses filesystem-relative font URLs that exist', () => {
    const css = readFileSync(join(process.cwd(), 'src', 'fonts.css'), 'utf8');
    const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((match) => match[1].replace(/^['"]|['"]$/g, ''));
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url).toMatch(/^\.\.\/node_modules\//);
      expect(existsSync(join(process.cwd(), 'src', url))).toBe(true);
    }
  });
});
