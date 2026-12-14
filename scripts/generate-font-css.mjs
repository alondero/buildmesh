#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sources = [
  { pkg: '@fontsource-variable/geist', file: 'wght.css', from: 'Geist Variable', to: 'Geist' },
  { pkg: '@fontsource-variable/jetbrains-mono', file: 'wght.css', from: 'JetBrains Mono Variable', to: 'JetBrains Mono' },
  { pkg: '@fontsource-variable/jetbrains-mono', file: 'wght-italic.css', from: 'JetBrains Mono Variable', to: 'JetBrains Mono' },
];

const body = sources.map(({ pkg, file, from, to }) =>
  readFileSync(join(root, 'node_modules', pkg, file), 'utf8')
    .replaceAll(`'${from}'`, `'${to}'`)
    .replaceAll('url(./files/', `url(../node_modules/${pkg}/files/`)
    .replace(/\/\*[\s\S]*?\*\/\n?/g, '')
    .trim()).join('\n\n');

const target = join(root, 'src', 'fonts.css');
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== `${body}\n`) {
    console.error('src/fonts.css is stale. Run: node scripts/generate-font-css.mjs');
    process.exit(1);
  }
} else {
  writeFileSync(target, `${body}\n`);
}
