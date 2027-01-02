#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_PATH = path.join(repoRoot, '.github', 'harness-cli-baseline.json');
const INSTALL_MS = 240_000;
const COMMAND_MS = 30_000;
const AT_ONCE = 3;

const KEPT_ENV = ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'LANG'];
const INSTALL_ENV = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];

function cleanEnv(home, extra = []) {
  const env = { HOME: home, USERPROFILE: home, CI: '1', NO_COLOR: '1', TERM: 'dumb', COLUMNS: '400' };
  for (const name of [...KEPT_ENV, ...extra]) if (process.env[name]) env[name] = process.env[name];
  return env;
}

function run(command, args, { cwd, env, timeoutMs }) {
  return new Promise(resolve => {
    const windows = process.platform === 'win32';
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: windows, detached: !windows });
    let output = '';
    const keep = chunk => { if (output.length < 2_000_000) output += chunk; };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const stop = () => { try { if (windows) child.kill(); else process.kill(-child.pid, 'SIGKILL'); } catch {  } };
    const timer = setTimeout(() => { stop(); resolve({ code: null, output: `${output}\nno answer in ${timeoutMs / 1000}s` }); }, timeoutMs);
    child.on('error', error => { clearTimeout(timer); resolve({ code: null, output: String(error.message) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}

export function parseVersion(text) {
  return /(?<![\d.])(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?/.exec(text)?.[0] ?? null;
}

export function major(version) {
  return Number(version.split('.')[0]);
}

export function helpNames(help, flag) {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w-])${escaped}(?![\\w-])`, 'm').test(help);
}

export function compare(row, seen) {
  if (seen.error) return [`could not be checked: ${seen.error}`];
  const changes = [];
  if (major(seen.version) !== major(row.version)) changes.push(`major version ${row.version} → ${seen.version}`);
  const dropped = row.flags.filter(flag => !seen.flags.includes(flag));
  if (dropped.length) changes.push(`help no longer names ${dropped.join(', ')}`);
  return changes;
}

export function summaryTable(results, unchecked) {
  const cell = text => String(text).replaceAll('|', '\\|').replace(/\s+/g, ' ').slice(0, 300);
  return [
    '| Harness | Baseline | Published | Result |', '|---|---|---|---|',
    ...results.map(({ id, row, seen, changes }) =>
      `| ${id} | ${row.version} | ${seen.version ?? '—'} | ${cell(changes.length ? changes.join('; ') : 'no drift')} |`),
    ...Object.entries(unchecked).map(([id, why]) => `| ${id} | — | — | not checked: ${cell(why)} |`),
  ].join('\n');
}

function commandIn(prefix, row) {
  const linked = path.join(prefix, 'node_modules', '.bin', row.command);
  if (fs.existsSync(linked)) return [linked];
  const home = path.join(prefix, 'node_modules', row.package);
  const { bin } = JSON.parse(fs.readFileSync(path.join(home, 'package.json'), 'utf8'));
  return [process.execPath, path.join(home, typeof bin === 'string' ? bin : bin?.[row.command] ?? path.join('bin', row.command))];
}

async function inspect(row) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildmesh-cli-drift-'));
  const home = path.join(root, 'home');
  const prefix = path.join(root, 'install');
  fs.mkdirSync(home);
  fs.mkdirSync(prefix);
  try {
    const installed = await run('npm', ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--loglevel=error', `${row.package}@latest`],
      { cwd: prefix, env: cleanEnv(home, INSTALL_ENV), timeoutMs: INSTALL_MS });
    if (installed.code !== 0) return { error: `npm install failed: ${installed.output.trim().split('\n').pop()}` };
    const [binary, ...first] = commandIn(prefix, row);
    const options = { cwd: home, env: cleanEnv(home), timeoutMs: COMMAND_MS };
    const reported = await run(binary, [...first, '--version'], options);
    const version = parseVersion(reported.output);
    if (reported.code !== 0 || !version) return { error: `--version answered: ${reported.output.trim().slice(0, 200)}` };
    const pages = await Promise.all(row.help.map(args => run(binary, [...first, ...args], options)));
    const silent = pages.findIndex(page => page.code !== 0 || !page.output.trim());
    if (silent >= 0) return { version, error: `${row.help[silent].join(' ')} answered: ${pages[silent].output.trim().slice(0, 200)}` };
    const help = pages.map(page => page.output).join('\n');
    return { version, flags: [...row.flags, ...(row.unlisted ?? [])].filter(flag => helpNames(help, flag)) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function checkAll(baseline, ids, look = inspect) {
  const waiting = [...ids];
  const results = [];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let id = waiting.shift(); id; id = waiting.shift()) {
      const row = baseline.checked[id];
      const seen = await look(row).catch(error => ({ error: String(error?.message ?? error) }));
      results.push({ id, row, seen, changes: compare(row, seen) });
    }
  }));
  return ids.map(id => results.find(result => result.id === id));
}

async function main(argv) {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1]?.split(',') : undefined;
  const unknown = (only ?? []).filter(id => !baseline.checked[id]);
  if (unknown.length) throw new Error(`Not in the baseline: ${unknown.join(', ')}`);
  const results = await checkAll(baseline, only ?? Object.keys(baseline.checked));
  const table = summaryTable(results, only ? {} : baseline.unchecked);
  console.log(table);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Harness CLI drift\n\n${table}\n`);
  if (argv.includes('--update')) {
    for (const { id, row, seen } of results) {
      if (seen.error) continue;
      const known = [...row.flags, ...(row.unlisted ?? [])];
      const unlisted = known.filter(flag => !seen.flags.includes(flag));
      baseline.checked[id] = { package: row.package, command: row.command, version: seen.version, help: row.help, flags: seen.flags, ...(unlisted.length ? { unlisted } : {}) };
    }
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
    return;
  }
  const drifted = results.filter(result => result.changes.length);
  if (drifted.length) {
    console.error(`\n${drifted.length} harness CLI(s) changed. Check each adapter against the new CLI, then run this with --update.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
