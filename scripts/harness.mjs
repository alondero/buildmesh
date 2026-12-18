#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runGuarded } from './ci/run-guarded.mjs';
import { availableParallelism, constants as osConstants, setPriority } from 'node:os';
import { createServer } from 'node:net';
import { executedTests, formatDiffPaths, gateReads, planGates } from './harness-plan.mjs';
import { acquireSlot, agentTestLimit, agentTestSlotDirectory, heavyGateEnv, heavyGateLimit, runPlan } from './harness-lanes.mjs';
import { gateCacheDirectory, pruneSharedGates, readSharedGate, restoreSharedArtifacts, writeSharedGate } from './harness-cache.mjs';
import { selfReviewReport } from './self-review.mjs';
import { conptyPrerequisite, failureLines, gatePassed, isolatedCommand, isolateTests, knownFlakes, readTestReport, validateFlakeIssues } from './harness-test-failures.mjs';
import { fastGates, planChecks, rustPathModules } from './harness-check.mjs';
import { recordReview, reviewContext, validateReview, REVIEW_USAGE } from './harness-review.mjs';
import { event, git, readJson, saveJson, statePath, taskAt } from './harness-state.mjs';
import { cargoSeedHint, runWorktreeDeps, WORKTREE_DEPS_USAGE } from './worktree-deps.mjs';
import { artifactOwnerToken, localRustFlags } from './rust-local-rustflags.mjs';

const USAGE = 'harness start --spec <json> | update --spec <json> | status | metrics | ' + REVIEW_USAGE + ' | pr-preflight <PR number or URL> [--ci-run <id>] | check [--base <commit>] | verify [--base <commit>] [--full] [--repair] | wait [--max-seconds <n>] | finish | evaluate [--case <id>] | checkpoint | record-rollback --ref <commit> | ' + WORKTREE_DEPS_USAGE;
const EXIT = { PASS: 0, FAIL: 1, FLAKY: 1, BLOCKED: 2, TIMEOUT: 124 };
function isZombie(pid) {
  if (process.platform !== 'linux') return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
    return state === 'Z' || state === 'X' || state === 'x';
  } catch {
    return false;
  }
}
function alive(pid) {
  let exists;
  try { process.kill(pid, 0); exists = true; } catch (error) { exists = error.code === 'EPERM'; }
  return exists && !isZombie(pid);
}
function lock(root, name = 'lock', action = null) {
  mkdirSync(statePath(root, ''), { recursive: true });
  const path = statePath(root, name);
  let fd;
  try { fd = openSync(path, 'wx'); } catch {
    // An interrupted process leaves the lock behind. Reclaim it when the recorded
    // PID is gone, but never when the owner is still running, or when the file
    // is unreadable and therefore cannot be attributed to a dead owner.
    let owner = null;
    try { owner = readJson(path); } catch { owner = null; }
    if (!owner || typeof owner.pid !== 'number' || alive(owner.pid)) throw new Error(`BLOCKED: another harness operation owns .harness/${name}. If interrupted, inspect its PID before removing the lock.`);
    unlinkSync(path);
    try { fd = openSync(path, 'wx'); } catch { throw new Error(`BLOCKED: another harness operation owns .harness/${name}.`); }
    event(root, { type: 'lock-reclaimed', lock: name, pid: owner.pid, startedAt: owner.startedAt ?? null });
  }
  writeFileSync(fd, JSON.stringify({ pid: process.pid, action, startedAt: new Date().toISOString() }));
  return () => { closeSync(fd); unlinkSync(path); };
}
function setPhase(task, phase) {
  if (task.phase === phase) return;
  const now = Date.now();
  task.phaseDurationsMs ??= {};
  task.phaseDurationsMs[task.phase] = (task.phaseDurationsMs[task.phase] ?? 0) + Math.max(0, now - Date.parse(task.phaseStartedAt ?? task.startedAt));
  task.phase = phase;
  task.phaseStartedAt = new Date(now).toISOString();
}
export function changedPaths(root, base) {
  const status = git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames')
    .split('\0')
    .filter(Boolean)
    .map(record => record.slice(3));
  return [...new Set([
    ...git(root, 'diff', '--no-renames', '--name-only', '-z', base, '--').split('\0'),
    ...status,
  ].filter(Boolean))].sort();
}
export function scopePaths(root, base, paths) {
  // Adding harness commands does not change product dependencies or build
  // recipes. Narrow only this proven case; arbitrary package edits stay broad.
  return paths.filter(path => {
    if (path === 'package.json') {
      try {
        const before = JSON.parse(git(root, 'show', `${base}:package.json`));
        const after = readJson(join(root, path));
        const allowed = ['harness', 'verify', 'eval:harness', 'eval:behaviour'];
        for (const name of allowed) { delete before.scripts[name]; delete after.scripts[name]; }
        const addedTest = ' tests/agent-infra/harness.test.mjs';
        if (after.scripts['test:agent'] === `${before.scripts['test:agent']}${addedTest}`) after.scripts['test:agent'] = before.scripts['test:agent'];
        return JSON.stringify(before) !== JSON.stringify(after);
      } catch { return true; }
    }
    if (path === 'eslint.config.js') {
      try {
        const before = git(root, 'show', `${base}:${path}`).replaceAll('\r\n', '\n');
        const after = readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n').replace("      '.harness/**',\n", '');
        return before !== after;
      } catch { return true; }
    }
    return true;
  });
}
// What can change a result without touching a file: the base, the toolchain and
// the environment those gates build in. A receipt describes one run, so the
// environment it ran in is hashed with it; the harness contract owns the
// rationale for keeping CARGO_TARGET_DIR in the list.
const RUN_ENVIRONMENT = ['NODE_OPTIONS', 'RUSTFLAGS', 'BUILDMESH_RUST_DEBUG_SYMBOLS', 'CARGO_PROFILE_DEV_DEBUG', 'CARGO_PROFILE_TEST_DEBUG', 'CARGO_TARGET_DIR', 'CC', 'CXX', 'TS_RS_EXPORT_DIR'];

// A probe that did not answer records the absence of information rather than a
// different toolchain. Under load `cargo --version` can miss its deadline, and
// a probe that timed out is not evidence that the environment changed: it is
// the absence of evidence, not evidence of a change (issue #2581).
const UNDETERMINED_TOOLCHAIN = 'undetermined';
const TOOLCHAIN_PROBE_TIMEOUT_MS = 5000;

// The probe's bound. A toolchain too slow to answer is a property of the
// machine, and the harness must not read it as a changed environment.
function toolchainProbeTimeoutMs() {
  const configured = Number(process.env.BUILDMESH_TOOLCHAIN_PROBE_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : TOOLCHAIN_PROBE_TIMEOUT_MS;
}

// The toolchain the run read, or the absence of information when the probe
// could not answer. A tool that is slow is not a tool that is missing.
const toolchainProbes = new Map();
function probeToolchain() {
  const timeout = toolchainProbeTimeoutMs();
  const key = `${timeout}\0${process.env.PATH ?? ''}`;
  if (toolchainProbes.has(key)) return toolchainProbes.get(key);
  const probe = spawnSync('cargo', ['--version'], { encoding: 'utf8', windowsHide: true, timeout });
  const version = probe.status === 0 ? probe.stdout.trim() : UNDETERMINED_TOOLCHAIN;
  toolchainProbes.set(key, version);
  return version;
}

// Whether a tool is installed. A probe that timed out means the tool is slow,
// not absent: a slow toolchain is measured by the gate's own deadline, and a
// preflight that calls it unavailable sends the reader after the wrong fix. A
// tool that ran and failed is installed but unusable, which the preflight
// reports as unavailable.
function toolInstalled(probe) {
  if (probe.error?.code === 'ETIMEDOUT') return true;
  if (probe.error) return false;
  return probe.status === 0;
}

// The tool versions that come from the filesystem. They are the same however
// the machine is loaded, so a fingerprint can hash them.
function diskToolIdentity(root) {
  const versions = {};
  for (const name of ['eslint', 'typescript', 'vite', 'vitest', '@playwright/test']) {
    const path = join(root, 'node_modules', name, 'package.json');
    versions[name] = existsSync(path) ? readJson(path).version : null;
  }
  try { versions.chromiumAvailable = existsSync(chromiumExecutable(root, versions['@playwright/test'])); }
  catch { versions.chromiumAvailable = false; }
  return versions;
}

function chromiumExecutable(root, version) {
  const key = `${version}\0${process.env.PLAYWRIGHT_BROWSERS_PATH ?? ''}`;
  const remembered = statePath(root, 'chromium-path.json');
  try {
    const stored = readJson(remembered);
    if (stored?.key === key && typeof stored.path === 'string') return stored.path;
  } catch {}
  const require = createRequire(join(root, 'package.json'));
  const path = require('@playwright/test').chromium.executablePath();
  try { if (existsSync(statePath(root, ''))) saveJson(remembered, { key, path }); } catch {}
  return path;
}

// The toolchain one run read.
function toolIdentity(root) {
  return { ...diskToolIdentity(root), cargo: probeToolchain() };
}

export function runIdentity(root, base) {
  return JSON.stringify({ base, node: process.version, platform: process.platform, tools: toolIdentity(root), environment: RUN_ENVIRONMENT.map(key => [key, process.env[key] ?? null]) });
}

// The identity a fingerprint may hash. The probed toolchain version is not
// part of it: it is the one identity value that can change without the
// environment changing, and a fingerprint that moves with it can report a
// tree that did not move as stale (issue #2581).
function stableIdentity(root, base) {
  return JSON.stringify({ base, node: process.version, platform: process.platform, tools: diskToolIdentity(root), environment: RUN_ENVIRONMENT.map(key => [key, process.env[key] ?? null]) });
}
const MAX_IDENTITY_DIFFERENCES = 4;
// A receipt can go stale because the code moved or because the run that
// certified it is not this run, and one "stale" message reported both the same
// way. Comparing the recorded identity on its own lets the verdict name the
// part that differs, which is the difference between re-verifying here and
// re-verifying in the environment that verified (issue #2377).
export function identityMismatch(recorded, current) {
  if (typeof recorded !== 'string' || recorded === current) return [];
  let before;
  let after;
  try { before = JSON.parse(recorded); after = JSON.parse(current); } catch { return []; }
  const shown = value => value === null || value === undefined || value === '' ? 'unset' : String(value).replace(/\s+/g, ' ').trim().slice(0, 60);
  const difference = (name, was, is) => `${name}: recorded ${shown(was)}, now ${shown(is)}`;
  const differences = ['base', 'node', 'platform'].filter(key => before[key] !== after[key]).map(key => difference(key, before[key], after[key]));
  const recordedEnvironment = new Map(Array.isArray(before.environment) ? before.environment : []);
  for (const [key, value] of (Array.isArray(after.environment) ? after.environment : [])) {
    if (recordedEnvironment.has(key) && recordedEnvironment.get(key) !== value) differences.push(difference(key, recordedEnvironment.get(key), value));
  }
  const recordedTools = before.tools ?? {};
  const currentTools = after.tools ?? {};
  for (const key of new Set([...Object.keys(recordedTools), ...Object.keys(currentTools)])) {
    // A probe that did not answer is the absence of information, so the
    // comparison does not report it as a difference between two runs
    // (issue #2581).
    if (recordedTools[key] === UNDETERMINED_TOOLCHAIN || currentTools[key] === UNDETERMINED_TOOLCHAIN) continue;
    if (recordedTools[key] !== currentTools[key]) differences.push(difference(`tools.${key}`, recordedTools[key], currentTools[key]));
  }
  // A run that differs in everything (a different machine, a rewritten package
  // set) would otherwise print the whole identity as one unreadable clause.
  const extra = differences.length - MAX_IDENTITY_DIFFERENCES;
  return extra > 0 ? [...differences.slice(0, MAX_IDENTITY_DIFFERENCES), `(+${extra} more)`] : differences;
}
function entryOf(root, path) {
  const full = join(root, path);
  const stat = existsSync(full) ? lstatSync(full) : null;
  const data = !stat ? 'deleted' : stat.isSymbolicLink() ? `link:${readlinkSync(full)}` : stat.isFile() ? readFileSync(full) : 'directory';
  return { mode: stat?.mode ?? 0, data };
}
function readWorkspace(root) {
  const records = git(root, 'ls-files', '--stage', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  const tracked = [];
  const untracked = [];
  for (const record of records) {
    const tab = record.indexOf('\t');
    if (tab !== -1 && /^\d+ [0-9a-f]+ [0-3]$/.test(record.slice(0, tab))) tracked.push(record);
    else untracked.push(record);
  }
  const paths = [...new Set([...tracked.map(record => record.slice(record.indexOf('\t') + 1)), ...untracked])].sort();
  return { tracked, paths };
}
function stageForPrefix(tracked, prefix) {
  if (!prefix) return tracked.length ? `${tracked.join('\0')}\0` : '';
  return tracked
    .filter(record => record.slice(record.indexOf('\t') + 1).startsWith(prefix))
    .map(record => `${record}\0`)
    .join('');
}
function headCommitOutput(root) {
  try {
    const dotGit = join(root, '.git');
    let gitDir = dotGit;
    if (!statSync(dotGit).isDirectory()) gitDir = resolve(root, readFileSync(dotGit, 'utf8').trim().replace(/^gitdir:\s*/, ''));
    const commonFile = join(gitDir, 'commondir');
    const commonDir = existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, 'utf8').trim()) : gitDir;
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40,64}$/i.test(head)) return `${head}\n`;
    if (!head.startsWith('ref: ')) return git(root, 'rev-parse', 'HEAD');
    const refName = head.slice(5).trim();
    const loose = join(commonDir, refName);
    if (existsSync(loose)) {
      const sha = readFileSync(loose, 'utf8').trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return `${sha}\n`;
    }
    const packedFile = join(commonDir, 'packed-refs');
    if (existsSync(packedFile)) {
      const packed = readFileSync(packedFile, 'utf8').split(/\r?\n/).find(line => line.endsWith(` ${refName}`));
      const sha = packed?.split(' ')[0];
      if (sha && /^[0-9a-f]{40,64}$/i.test(sha)) return `${sha}\n`;
    }
  } catch {}
  return git(root, 'rev-parse', 'HEAD');
}
export function fingerprint(root, base, prefix = '') {
  const hash = createHash('sha256');
  hash.update(stableIdentity(root, base));
  const workspace = readWorkspace(root);
  hash.update(headCommitOutput(root));
  hash.update(stageForPrefix(workspace.tracked, prefix));
  for (const path of workspace.paths) {
    if (path.startsWith('.harness/') || !path.startsWith(prefix)) continue;
    const { mode, data } = entryOf(root, path);
    hash.update(`${path.length}:${path}\0${mode}\0${data.length}:`);
    hash.update(data);
  }
  return hash.digest('hex');
}
// The content of a tree, without the environment and without the git state.
//
// The fingerprint answers "which tree, verified by which run": it hashes the
// run identity, HEAD and the index, so it moves when the machine moves and
// when the work is committed. A review answers a different question — "which
// code was read" — and the reviewer and the implementer are separate
// processes that are not required to share an environment. The repo actively
// gives them different ones: `scripts/review-checkout.mjs` sets its own
// CARGO_TARGET_DIR and clears TS_RS_EXPORT_DIR, and a task-local
// CARGO_TARGET_DIR is the documented way to verify concurrent worktrees. An
// approval bound to the environment-bound fingerprint could therefore not
// match a receipt produced elsewhere, which is the one failure this ledger
// exists to remove.
export function contentTree(root, prefix = '') {
  const hash = createHash('sha256');
  for (const path of readWorkspace(root).paths) {
    if (path.startsWith('.harness/') || !path.startsWith(prefix)) continue;
    const { mode, data } = entryOf(root, path);
    hash.update(`${path.length}:${path}\0${mode}\0${data.length}:`);
    hash.update(data);
  }
  return hash.digest('hex');
}
// One content digest per working-tree file, read once so every gate's input hash
// shares a single pass over the tree.
function workingTreeState(root, identity, bindingsPrefix) {
  const headOutput = headCommitOutput(root);
  const workspace = readWorkspace(root);
  const fingerprintHash = createHash('sha256');
  fingerprintHash.update(identity);
  fingerprintHash.update(headOutput);
  fingerprintHash.update(stageForPrefix(workspace.tracked, ''));
  const bindingsHash = createHash('sha256');
  bindingsHash.update(identity);
  bindingsHash.update(headOutput);
  bindingsHash.update(stageForPrefix(workspace.tracked, bindingsPrefix));
  const contentHash = createHash('sha256');
  const entries = [];
  for (const path of workspace.paths) {
    if (path.startsWith('.harness/')) continue;
    const { mode, data } = entryOf(root, path);
    const header = `${path.length}:${path}\0${mode}\0${data.length}:`;
    fingerprintHash.update(header);
    fingerprintHash.update(data);
    if (path.startsWith(bindingsPrefix)) {
      bindingsHash.update(header);
      bindingsHash.update(data);
    }
    contentHash.update(header);
    contentHash.update(data);
    entries.push({ path, line: `${path.length}:${path}\0${mode}\0${createHash('sha256').update(data).digest('hex')}\n` });
  }
  return {
    fingerprint: fingerprintHash.digest('hex'),
    bindingsFingerprint: bindingsHash.digest('hex'),
    contentTree: contentHash.digest('hex'),
    head: headOutput.trim(),
    snapshot: entries,
  };
}
// Hash of everything a gate reads. A gate without declared `ignores` reads the
// whole tree, so it keys on the whole-tree fingerprint exactly as before; a
// gate with them keys on the toolchain identity and only the files it reads
// (index state and HEAD do not matter to it). The gate definition is part of
// the key, so a changed command, deadline or input list never reuses a PASS.
function gateInputs(gate, snapshot, identity, tree) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify(gate));
  if (!gate.ignores) hash.update(`\0tree:${tree}`);
  else {
    hash.update(`\0${identity}\0`);
    for (const entry of snapshot) if (gateReads(gate, entry.path)) hash.update(entry.line);
  }
  return hash.digest('hex');
}
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
}
function bindingExport(root, gates, snapshot, identity, tree) {
  const rustTests = gates.find(gate => gate.tests === 'rust');
  if (!rustTests) return null;
  const parent = statePath(root, 'bindings');
  const dir = join(parent, gateInputs(rustTests, snapshot, identity, tree).slice(0, 16));
  return {
    gate: rustTests,
    env: { BUILDMESH_BINDINGS_EXPORT_DIR: dir },
    rustEnv: { TS_RS_EXPORT_DIR: dir },
    exported: () => filesUnder(dir).length > 0,
    dir,
    reset: () => {
      rmSync(parent, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    },
  };
}
function compareBindingExport(root, exportDir) {
  const files = filesUnder(exportDir);
  if (!files.length) throw new Error(`The Rust tests exported no bindings into ${exportDir}; rerun npm run verify so rust-tests runs again.`);
  const generated = join(root, 'src/types/generated');
  const drifted = files.filter(file => {
    const current = join(generated, file);
    return !existsSync(current) || !readFileSync(current).equals(readFileSync(join(exportDir, file)));
  });
  if (!drifted.length) return;
  for (const file of drifted) {
    mkdirSync(dirname(join(generated, file)), { recursive: true });
    copyFileSync(join(exportDir, file), join(generated, file));
  }
  throw new Error(`Generated bindings are out of date: ${drifted.map(file => `src/types/generated/${file}`).join(', ')}. The Rust tests' export was written into the tree; inspect the diff and commit it.`);
}
function stringList(value, name) {
  if (!Array.isArray(value) || !value.length || value.some(item => typeof item !== 'string' || !item.trim())) throw new Error(`${name} must be a nonempty array of strings.`);
  return value;
}
function resolveBase(root, ref) {
  return git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
}
function repositoryRoot(startDir) {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(git(startDir, 'rev-parse', '--show-toplevel').trim());
}
function start(root, spec) {
  const previous = taskAt(root);
  if (previous && previous.phase !== 'complete') throw new Error('BLOCKED: an unfinished task exists. Resume it with status/update instead of replacing it.');
  if (typeof spec.goal !== 'string' || !spec.goal.trim()) throw new Error('Task goal is required.');
  const task = {
    id: randomUUID(), root, base: resolveBase(root, spec.base ?? 'HEAD'), goal: spec.goal,
    criteria: stringList(spec.criteria, 'criteria'), plannedEdits: stringList(spec.plannedEdits, 'plannedEdits'),
    phase: 'understand', nextAction: spec.nextAction ?? 'Read the relevant engineering contract and production module.',
    decisions: [], blockers: [], evidence: [], review: null, checkpoints: [],
    agent: spec.agent ?? null, model: spec.model ?? null, startedAt: new Date().toISOString(), verificationAttempts: 0,
    phaseStartedAt: new Date().toISOString(), phaseDurationsMs: {},
  };
  saveJson(statePath(root, 'active-task.json'), task);
  event(root, { type: 'task-start', taskId: task.id, agent: task.agent, model: task.model });
  return task;
}
function update(root, spec) {
  const task = taskAt(root);
  if (!task || task.phase === 'complete') throw new Error('An active unfinished task is required.');
  const allowed = ['phase', 'nextAction', 'decisions', 'blockers', 'evidence', 'review'];
  if (Object.keys(spec).some(key => !allowed.includes(key))) throw new Error(`Only progress fields can be updated: ${allowed.join(', ')}.`);
  if (spec.phase && !['understand', 'plan', 'implement', 'verify', 'review', 'blocked'].includes(spec.phase)) throw new Error('Invalid task phase. Use finish for completion.');
  for (const key of ['decisions', 'blockers', 'evidence']) {
    if (spec[key] !== undefined && (!Array.isArray(spec[key]) || spec[key].some(item => typeof item !== 'string'))) throw new Error(`${key} must be an array of strings.`);
  }
  if (spec.nextAction !== undefined && (typeof spec.nextAction !== 'string' || !spec.nextAction.trim())) throw new Error('nextAction must be a nonempty string.');
  const { review, ...progress } = spec;
  // The whole spec is checked before anything is written. A payload the
  // ledger would refuse — an APPROVE that carries findings, a verdict the
  // ledger does not know, a payload that is null — must not advance the task
  // first and fail afterwards: `update` applies the spec or leaves the task
  // untouched, so the task state and the event log agree about what happened
  // (the test "an update with an invalid review leaves the task and the events
  // untouched" covers it). The payload goes to the rule whole: the rule owns
  // its shape, so a caller does not read fields off a payload that may be
  // null.
  const recorded = review === undefined ? null : validateReview(review, { prefix: 'review.', currentContentTree: contentTree(root) });
  if (spec.phase) setPhase(task, spec.phase);
  Object.assign(task, progress);
  if (spec.evidence) task.evidenceTree = fingerprint(root, task.base);
  saveJson(statePath(root, 'active-task.json'), task);
  // The ledger is the only writer of a verdict. A verdict recorded here is
  // recorded through the same path the `review` command uses, so a round is
  // appended and a recorded verdict has its round behind it (issue
  // #2630; the test "a verdict recorded through update --spec appends a round
  // to the ledger" covers it): a follow-up reviewer that reads the ledger then
  // sees the verdict instead of an empty history.
  if (recorded) recordReview(root, { verdict: recorded.verdict, reviewer: recorded.reviewer, summary: recorded.summary, finding: recorded.findings, reviewedTree: recorded.reviewedTree }, { fingerprint, changedPaths, contentTree, runIdentity, identityMismatch });
  event(root, { type: 'progress', taskId: task.id, phase: task.phase, nextAction: task.nextAction });
  return taskAt(root) ?? task;
}
function npmCommand(root, args) {
  // npm supplies the real JS entrypoint; direct Node invocation avoids Windows
  // .cmd shell quoting, and cannot interpret an argument as shell source.
  const cli = process.env.npm_execpath;
  if (cli && existsSync(cli)) return [process.execPath, cli, ...args];
  const candidates = [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), join(root, 'node_modules/npm/bin/npm-cli.js')];
  const found = candidates.find(existsSync);
  if (!found) throw new Error('BLOCKED: npm CLI is unavailable. Invoke through npm run verify.');
  return [process.execPath, found, ...args];
}
function commandFor(root, gate, base) {
  const args = gate.command.slice(1).map(value => value === '$BASE' ? base : value);
  if (gate.command[0] === 'npm') return npmCommand(root, args);
  return [gate.command[0] === 'node' ? process.execPath : gate.command[0], ...args];
}
async function preflight(root, gate, extraEnv) {
  if (gate.tests === 'vitest' || gate.tests === 'rust') {
    const probe = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000, env: { ...process.env, ...extraEnv } });
    if (!toolInstalled(probe)) return 'Git is unavailable on PATH; these tests spawn Git.';
  }
  if ((gate.command[0] === 'npm' || gate.browser || gate.command.some(arg => arg.startsWith('node_modules/'))) && !existsSync(join(root, 'node_modules/eslint/package.json'))) return 'node_modules is missing; run `npm run harness -- link-deps` in a secondary worktree, or npm ci.';
  if (gate.command[0] === 'bun' || gate.id === 'frontend-build' || gate.id === 'wire-fixtures' || gate.id === 'check-wire-fixtures') {
    const bun = spawnSync('bun', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (!toolInstalled(bun)) return 'Bun is unavailable on PATH; install Bun before running the typecheck or frontend build.';
  }
  if (gate.rust) {
    const cargo = spawnSync('cargo', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: toolchainProbeTimeoutMs() });
    if (!toolInstalled(cargo)) return 'Rust/Cargo is unavailable; install the Tauri platform prerequisites.';
    const compiler = spawnSync('rustc', ['-vV'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (!toolInstalled(compiler)) return 'Rust compiler is unavailable.';
    if (gate.id === 'rust-format' || gate.id === 'rust-clippy') {
      const component = spawnSync('cargo', [gate.id === 'rust-format' ? 'fmt' : 'clippy', '--version'], { encoding: 'utf8', windowsHide: true, timeout: toolchainProbeTimeoutMs() });
      if (!toolInstalled(component)) return `${gate.id === 'rust-format' ? 'rustfmt' : 'Clippy'} is unavailable; install the Rust toolchain component.`;
    }
    if (gate.id !== 'rust-format') {
      if (process.platform === 'linux') {
        const libraries = spawnSync('pkg-config', ['--exists', 'gtk+-3.0', 'webkit2gtk-4.1'], { windowsHide: true, timeout: 5000 });
        if (libraries.error || libraries.status !== 0) return 'Tauri GTK/WebKit development libraries or pkg-config are unavailable; install the platform prerequisites.';
      } else if (process.platform === 'darwin') {
        const tools = spawnSync('xcrun', ['--find', 'clang'], { encoding: 'utf8', timeout: 5000 });
        if (tools.error || tools.status !== 0) return 'Xcode command-line tools are unavailable; install the Tauri platform prerequisites.';
      } else if (process.platform === 'win32') {
        const unavailable = await conptyPrerequisite(root);
        if (unavailable) return unavailable;
        if (compiler.stdout.includes('windows-msvc')) {
          const linker = spawnSync('where.exe', ['link.exe'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
          const installer = join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft Visual Studio/Installer/vswhere.exe');
          const installed = existsSync(installer) ? spawnSync(installer, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-find', 'VC/Tools/MSVC/**/bin/**/link.exe'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }) : null;
          const nativeLinker = linker.status === 0 && linker.stdout.split(/\r?\n/).filter(Boolean).some(path => {
            const help = spawnSync(path, ['/?'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
            return /Microsoft.*(?:Incremental Linker|Linker Version)/i.test(`${help.stdout ?? ''}${help.stderr ?? ''}`);
          });
          if (!nativeLinker && !installed?.stdout?.trim()) return 'MSVC linker/build tools are unavailable; install the Tauri Windows prerequisites.';
        }
      }
    }
  }
  if (gate.browser) {
    try {
      const require = createRequire(join(root, 'package.json'));
      const { chromium } = require('@playwright/test');
      if (!existsSync(chromium.executablePath())) return 'Playwright Chromium is missing; run npx playwright install chromium.';
    } catch { return 'Playwright is unavailable; run npm ci and npx playwright install chromium.'; }
  }
  return null;
}
export const HOST_ENV_VARS = [
  'BUILDMESH_PORT',
  'BUILDMESH_SESSION_ID',
  'FORCE_COLOR',
  'BUILDMESH_PREFILL',
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
];

export function clearHostEnvironment(env = process.env) {
  for (const key of HOST_ENV_VARS) delete env[key];
  return env;
}

function rustEnv(root, gate, env) {
  return {
    ...(gate.rust ? localRustFlags(env) : {}),
    ...(gate.rust || gate.tests === 'rust' ? { BUILDMESH_TEST_ARTIFACT_OWNER: artifactOwnerToken(join(root, 'src-tauri')) } : {}),
  };
}

async function browserGateEnv() {
  if (process.env.BUILDMESH_E2E_PORT) return {};
  const port = await new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => done(free)); });
  }).catch(() => null);
  return port ? { BUILDMESH_E2E_PORT: String(port) } : {};
}

export function sharedKeyFor(gate, inputs, toolchain) {
  if (!gate.rust && gate.tests !== 'rust') return inputs;
  const version = toolchain();
  if (!version || version === UNDETERMINED_TOOLCHAIN) return null;
  return createHash('sha256').update(inputs).update('\0').update(version).digest('hex');
}

export function lowerPriority(env = process.env) {
  if (['normal', '0', 'off', 'false'].includes(String(env.BUILDMESH_HARNESS_PRIORITY ?? '').toLowerCase())) return false;
  try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); return true; } catch { return false; }
}

export async function runGate(root, gate, base, paths = [], extraEnv = {}, { deferIsolation = false, isolationBudget = {} } = {}) {
  mkdirSync(statePath(root, 'logs'), { recursive: true });
  const log = statePath(root, `logs/${Date.now()}-${gate.id}.log`);
  const started = Date.now();
  let result;
  const unavailable = await preflight(root, gate, extraEnv);
  if (unavailable) result = { outcome: 'BLOCKED', reason: unavailable };
  else {
    const command = commandFor(root, gate, base);
    const reportPath = `${log}.json`;
    if (gate.tests === 'vitest') command.push(...(gate.command[0] === 'npm' ? ['--'] : []), '--reporter=default', '--reporter=json', `--outputFile.json=${reportPath}`);
    // The gate owns its environment (issue #2013): a build gate declares
    // `nodeEnv: 'production'` in the plan so Vite builds the artifact the bundle
    // budget is written against, and a gate without it keeps the harness-wide
    // test environment that React's `act` and the render suites require.
    const nodeEnv = gate.nodeEnv ?? 'test';
    const effectiveEnv = { ...process.env, ...extraEnv };
    const env = { ...process.env, NODE_ENV: nodeEnv, NO_COLOR: '1', ...extraEnv, ...rustEnv(root, gate, effectiveEnv), ...(gate.browser ? await browserGateEnv() : {}) };
    delete env.FORCE_COLOR;
    delete env.BUILDMESH_PREFILL;
    delete env.NODE_TEST_CONTEXT;
    if (gate.tests === 'rust') env.BUILDMESH_TEST_REPORT = reportPath;
    const commandStarted = Date.now();
    const code = await runGuarded({ minutes: gate.minutes, killGraceSeconds: 2, log, label: gate.id, command, cwd: gate.cwd ? join(root, gate.cwd) : root, env, output: () => {} });
    result = { ...classify(gate, code, readFileSync(log, 'utf8')), exitCode: code };
    if (result.outcome === 'TIMEOUT') {
      // Queueing and prerequisite probes precede the command's deadline.
      // Keep its elapsed time separate from the whole gate's duration.
      const elapsedMs = Date.now() - commandStarted;
      const deadlineMs = gate.minutes * 60000;
      Object.assign(result, { elapsedMs, deadlineMs, reason: `Deadline exceeded: elapsed ${elapsedMs}ms, deadline ${deadlineMs}ms (${gate.minutes} minutes). Investigate a hang or resource contention before retrying.` });
    }
    if (result.outcome === 'FAIL' && ['vitest', 'rust'].includes(gate.tests)) {
      const report = readTestReport(root, gate.tests, reportPath, readFileSync(log, 'utf8'));
      result = { ...result, failures: report.failures, count: report.count, unattributed: report.unattributed };
    }
  }
  const row = { id: gate.id, command: gate.command, durationMs: Date.now() - started, log: existsSync(log) ? log : null, ...result };
  if (!deferIsolation && row.failures?.length) await diagnoseGate(root, gate, row, base, extraEnv, isolationBudget);
  return row;
}
async function diagnoseGate(root, gate, row, base, extraEnv = {}, isolationBudget = {}) {
  const started = Date.now();
  const result = await isolateTests(root, row, async (test, remainingMs) => {
    const log = `${row.log}.rerun-${row.failures.indexOf(test) + 1}.log`;
    const reportPath = `${log}.json`;
    const command = commandFor(root, { command: isolatedCommand(test, gate.tests, reportPath) }, base);
    const effectiveEnv = { ...process.env, ...extraEnv, RUST_TEST_THREADS: '1', VITEST_MAX_WORKERS: '1' };
    const env = { ...process.env, NODE_ENV: 'test', NO_COLOR: '1', ...extraEnv, RUST_TEST_THREADS: '1', VITEST_MAX_WORKERS: '1', ...rustEnv(root, gate, effectiveEnv) };
    for (const key of ['FORCE_COLOR', 'BUILDMESH_PREFILL', 'NODE_TEST_CONTEXT', 'BUILDMESH_TEST_REPORT']) delete env[key];
    const began = Date.now();
    const exitCode = await runGuarded({ minutes: Math.min(gate.minutes, 5, remainingMs / 60000), killGraceSeconds: 2, log, label: `${gate.id}: ${test.id}`, command, cwd: gate.tests === 'rust' ? join(root, 'src-tauri') : root, env, output: () => {} });
    const output = readFileSync(log, 'utf8');
    if (gate.tests === 'vitest') {
      const report = readTestReport(root, 'vitest', reportPath, output);
      const matches = report.report?.testResults?.filter(suite => resolve(root, suite.name) === resolve(root, test.file)).flatMap(suite => suite.assertionResults ?? []).filter(item => item.fullName === test.name) ?? [];
      const reason = matches.length > 1 ? `Ambiguous test name: ${matches.length} matches in the original file; cannot isolate one test.` : null;
      return { command, log, exitCode, durationMs: Date.now() - began, count: report.count, matched: matches.length === 1 && matches[0].status === 'passed' && report.count === 1 && !report.unattributed, ...(reason ? { reason } : {}) };
    }
    return { command, log, exitCode, durationMs: Date.now() - began, count: executedTests('rust', output) };
  }, knownFlakes(root), isolationBudget);
  Object.assign(row, result);
  row.diagnosed = true;
  row.durationMs += Date.now() - started;
}
function classify(gate, code, output) {
  if (code === 124) return { outcome: 'TIMEOUT', reason: 'Deadline exceeded; investigate a hang or resource contention before retrying.' };
  if (code === 127) return { outcome: 'BLOCKED', reason: 'The command could not be started.' };
  if (code === 2 && (gate.id === 'known-flakes' || gate.tests === 'rust')) {
    const blocked = output.match(/^BLOCKED: (.+)$/m);
    if (blocked) return { outcome: 'BLOCKED', reason: blocked[1] };
    const invalidFlake = gate.id === 'known-flakes' && output.match(/^Known-flake issue #\d+ must be an open issue\.\r?$/m);
    if (invalidFlake) return { outcome: 'FAIL', reason: invalidFlake[0].trim() };
  }
  if (gate.id === 'rust-format' && code !== 0) {
    const files = formatDiffPaths(output);
    return { outcome: 'FAIL', reason: files.length
      ? `rustfmt would rewrite: ${files.join(', ')}. Run \`node scripts/rustfmt-touched.mjs ${files.map(file => `'${file.replaceAll("'", "'\\''")}'`).join(' ')}\` from the repository root, then commit the result alone as \`style(rust): format <files>\`; reformatting inside the behaviour commit buries the change reviewers must read.`
      : 'rustfmt failed without reporting a formatting diff. See the gate log.' };
  }
  if (code !== 0) return { outcome: 'FAIL', reason: 'Command failed. See the gate log; failure attribution is unverified.' };
  const count = gate.tests ? executedTests(gate.tests, output) : null;
  // A required gate that executed nothing is a failure, because the suite that
  // had to run did not. `vitest --changed` is different: it selects tests by
  // what the diff touches, so "nothing related" is a normal answer rather than a
  // missing run, and a scoped check says so instead of crying wolf (issue #2221).
  // Only the advisory scoped check sets `emptyOk`; npm run verify never does.
  if (gate.tests && !count) return gate.emptyOk
    ? { outcome: 'PASS', count: 0, reason: 'No test is related to this diff; npm run verify still runs the full suite.' }
    : { outcome: 'FAIL', count: 0, reason: 'No passing tests were executed (or the reporter format is unrecognised).' };
  return { outcome: 'PASS', count };
}
function gitOptional(root, args, timeout = 5000) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function remoteDivergence(root) {
  const branch = gitOptional(root, ['branch', '--show-current']);
  const checkedAt = new Date().toISOString();
  if (!branch) return { status: 'detached', branch: null, remote: null, remoteBranch: null, ahead: null, behind: null, remoteSha: null, checkedAt };
  const upstream = gitOptional(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  let remote = null;
  let remoteBranch = null;
  if (upstream) {
    const configuredRemote = gitOptional(root, ['config', '--get', `branch.${branch}.remote`]);
    const configuredMerge = gitOptional(root, ['config', '--get', `branch.${branch}.merge`]);
    const separator = upstream.indexOf('/');
    remote = configuredRemote || (separator > 0 ? upstream.slice(0, separator) : null);
    remoteBranch = configuredMerge?.startsWith('refs/heads/')
      ? configuredMerge.slice('refs/heads/'.length)
      : separator > 0 ? upstream.slice(separator + 1) : null;
  } else {
    const remotes = gitOptional(root, ['remote'])?.split('\n').filter(Boolean) ?? [];
    remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
    remoteBranch = branch;
  }
  if (!remote || !remoteBranch) return { status: 'no-upstream', branch, remote: null, remoteBranch: null, ahead: null, behind: null, remoteSha: null, checkedAt };
  const fetched = spawnSync('git', ['fetch', '--quiet', remote, remoteBranch], { cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (fetched.status !== 0) return { status: 'unavailable', branch, remote, remoteBranch, ahead: null, behind: null, remoteSha: null, error: fetched.error?.code === 'ETIMEDOUT' ? 'fetch timed out' : 'fetch failed', checkedAt };
  const remoteSha = gitOptional(root, ['rev-parse', 'FETCH_HEAD']);
  const counts = gitOptional(root, ['rev-list', '--left-right', '--count', 'HEAD...FETCH_HEAD']);
  const [ahead, behind] = counts?.split(/\s+/).map(Number) ?? [];
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return { status: 'unavailable', branch, remote, remoteBranch, ahead: null, behind: null, remoteSha, error: 'divergence count failed', checkedAt };
  const status = ahead && behind ? 'diverged' : ahead ? 'ahead' : behind ? 'behind' : 'in-sync';
  return { status, branch, remote, remoteBranch, ahead, behind, remoteSha, checkedAt };
}

// `plan` lets tests substitute fake gates for the real npm/cargo plan; a substituted plan also skips
// the self-review prompts unless `selfReview` asks for them (true, or a function standing in for them).
export async function verify(root, { base: requestedBase, full = false, repair = false, plan = planGates, selfReview = plan === planGates, gateCache = plan === planGates ? gateCacheDirectory() : null } = {}) {
  const task = taskAt(root);
  if (!task && !requestedBase) throw new Error('BLOCKED: start a task or provide --base <commit>; HEAD alone can miss committed work.');
  const base = resolveBase(root, requestedBase ?? task.base);
  if (task && base !== task.base) throw new Error('BLOCKED: verification base must match the active task.');
  const repairLoop = task?.phase === 'implement' || task?.review?.verdict === 'REQUEST_CHANGES';
  const repairContext = { optedIn: repair, phase: task?.phase ?? null, verdict: task?.review?.verdict ?? null };
  if (repairLoop) {
    const advice = `Repair-loop run (phase ${task.phase}, last review ${task.review?.verdict ?? 'none'}): use npm run harness -- check --base ${base} for fast checks. Scope-complete verification requires --repair: npm run verify -- --repair.`;
    if (!repair) throw new Error(`BLOCKED: ${advice}`);
    console.log(`${advice} Deliberate scope-complete run accepted (--repair).`);
  }
  // The run publishes the identity its own gates read. `runIdentity` hashes the
  // base string, so `c5f0dd42` and its full hash are two identities for one
  // commit: the ref is resolved once here, and the `binding-drift` gate
  // recomputes from the same spelling (issue #2350).
  const paths = changedPaths(root, base);
  const gates = plan(scopePaths(root, base, paths), { full });
  if (plan === planGates && gates.some(gate => gate.rust)) { const hint = cargoSeedHint(root); if (hint) console.log(hint); }
  // The gate cache is keyed on the stable identity: a probe that missed its
  // deadline must not invalidate a PASS that still applies (issue #2581).
  const identity = stableIdentity(root, base);
  const treeState = workingTreeState(root, identity, 'src/types/generated/');
  const tree = treeState.fingerprint;
  const snapshot = treeState.snapshot;
  process.env.BUILDMESH_VERIFY_BASE = base;
  process.env.BUILDMESH_BINDINGS_FINGERPRINT = treeState.bindingsFingerprint;
  const bindings = bindingExport(root, gates, snapshot, identity, tree);
  const bindingEnv = bindings?.env ?? { BUILDMESH_BINDINGS_EXPORT_DIR: '' };
  // The receipt carries both trees: `tree` names the run that certified it,
  // `contentTree` names the code it certified. An approval is bound to the
  // second one, because a reviewer and the implementer do not share a
  // machine.
  const receipt = { taskId: task?.id ?? null, root, base, head: treeState.head, tree, contentTree: treeState.contentTree, full, paths, gatePlan: gates, gates: [], outcome: 'BLOCKED', startedAt: new Date().toISOString(), runIdentity: runIdentity(root, base), remoteDivergence: remoteDivergence(root) };
  if (repair) receipt.repair = repairContext;
  // Advisory only, and printed first: a repair is cheapest before the slow gates have run against it.
  let selfReviewFlags = 0;
  if (selfReview) {
    try {
      const report = (typeof selfReview === 'function' ? selfReview : selfReviewReport)(root, base);
      console.log(report.text);
      selfReviewFlags = report.flagged;
      receipt.selfReviewFlags = report.flagged;
    } catch (error) { console.log(`Self-review prompts unavailable: ${error.message.split('\n')[0]}`); }
  }
  const cachePath = statePath(root, 'gate-cache.json');
  let stored = null;
  try { stored = readJson(cachePath); } catch { stored = null; }
  const reusable = stored?.gates && typeof stored.gates === 'object' && !Array.isArray(stored.gates) ? stored.gates : {};
  const cache = { gates: { ...reusable } };
  const earned = [];
  let toolchain;
  const sharedGateKey = (gate, inputs) => gateCache ? sharedKeyFor(gate, inputs, () => toolchain ??= probeToolchain()) : null;
  if (task) {
    setPhase(task, 'verify');
    task.verificationAttempts += 1;
    saveJson(statePath(root, 'active-task.json'), task);
  }
  const started = Date.now();
  mkdirSync(statePath(root, 'logs'), { recursive: true });
  // Persist a nonpassing receipt first so an interrupted attempt cannot leave
  // yesterday's green receipt authorizing completion.
  saveJson(statePath(root, 'receipt.json'), receipt);
  let exportReused = false;
  const execute = async (gate, isStopped) => {
    const inputs = gateInputs(gate, snapshot, identity, tree);
    const exportCompared = gate.id !== 'binding-drift' || !bindings || exportReused;
    if (gate.id !== 'known-flakes' && exportCompared) {
      const local = cache.gates[gate.id];
      let cached = local?.outcome === 'PASS' && local.inputs === inputs ? local : null;
      const sharedKey = sharedGateKey(gate, inputs);
      const shared = !cached && !gate.writes && sharedKey ? readSharedGate(gateCache, gate.id, inputs, sharedKey) : null;
      cached ??= shared;
      const exportKept = gate !== bindings?.gate || (shared ? restoreSharedArtifacts(gateCache, shared, bindings.dir, sharedKey) : bindings.exported());
      if (cached && exportKept) {
        if (gate === bindings?.gate) exportReused = true;
        const log = cached.log && existsSync(cached.log) ? cached.log : null;
        const origin = shared && shared.sharedFrom && shared.sharedFrom !== root ? `, verified in ${shared.sharedFrom}` : '';
        console.log(`PASS ${gate.id} (cached, inputs ${inputs.slice(0, 12)}${origin})`);
        if (shared) { cache.gates[gate.id] = { ...shared, log }; saveJson(cachePath, cache); }
        return { ...cached, cached: true, log };
      }
    }
    let slot = null;
    let slotEnv = {};
    if (gate.heavy) {
      slot = await acquireSlot({ gate: gate.id, root, onQueued: holders => console.log(`QUEUED ${gate.id}: waiting for a heavy-gate slot (limit ${heavyGateLimit()}; held by ${holders.map(held => `${held.gate} in ${held.root}`).join(', ') || 'a process that just exited'})`) });
    } else if (gate.agentTest && process.env.BUILDMESH_AGENT_TEST_SLOT !== 'held' && existsSync(join(root, 'scripts/agent-tests.mjs'))) {
      // The infrastructure suite's own budget (issue #2254). The slot is taken
      // here so this gate's deadline starts once it holds it, and the suite is
      // told the slot is already held so it does not wait for itself. A
      // repository that cannot run the suite - a fixture that verifies a plan -
      // takes no slot: it would hold a machine-wide budget for a simulation.
      const limit = agentTestLimit();
      slot = await acquireSlot({ dir: agentTestSlotDirectory(), limit, gate: gate.id, root, onQueued: holders => console.log(`QUEUED ${gate.id}: waiting for an infrastructure-suite slot (limit ${limit}; held by ${holders.map(held => `${held.gate} in ${held.root}`).join(', ') || 'a process that just exited'})`) });
      slotEnv = { BUILDMESH_AGENT_TEST_SLOT: 'held' };
    }
    try {
      if (slot && isStopped?.()) return null;
      if (gate === bindings?.gate) bindings.reset();
      const exportEnv = gate === bindings?.gate ? bindings.rustEnv : gate.id === 'binding-drift' ? bindingEnv : { BUILDMESH_BINDINGS_EXPORT_DIR: '' };
      const row = { ...await runGate(root, gate, base, paths, { ...heavyGateEnv(gate, gates, availableParallelism(), { others: slot?.others ?? 0, limit: heavyGateLimit() }), ...slotEnv, ...exportEnv }, { deferIsolation: true }), inputs };
      if (slot?.queuedMs) row.queuedMs = slot.queuedMs;
      event(root, { type: 'gate', taskId: receipt.taskId, attempt: task?.verificationAttempts ?? null, ...row });
      return row;
    } finally { slot?.release(); }
  };
  const reportRow = row => {
    if (!receipt.gates.includes(row)) receipt.gates.push(row);
    saveJson(statePath(root, 'receipt.json'), receipt);
    console.log(`${row.outcome} ${row.id}${row.count != null ? ` (${row.count} ${row.outcome === 'PASS' ? 'tests' : 'passed'})` : ''}${row.reason ? `: ${row.reason}` : ''}${row.outcome !== 'PASS' && row.log ? `\n  ${row.log}` : ''}`);
    for (const line of failureLines(row)) console.log(line);
  };
  const isolationBudget = {};
  for (;;) {
    await runPlan(gates, {
      execute: (gate, stopped) => receipt.gates.find(row => row.id === gate.id) ?? execute(gate, stopped),
      onResult: row => {
        if (receipt.gates.includes(row)) return;
        if (row.cached) { receipt.gates.push(row); saveJson(statePath(root, 'receipt.json'), receipt); return; }
        if (row.outcome === 'PASS') {
          cache.gates[row.id] = row;
          saveJson(cachePath, cache);
          earned.push(row);
        }
        reportRow(row);
      },
    });
    // runPlan has drained both lanes. Isolated reruns cannot compete with a
    // still-running suite, and the suite itself is never repeated here.
    for (const row of receipt.gates.filter(item => item.outcome === 'FAIL' && item.failures?.length && !item.diagnosed)) {
      const failed = gates.find(gate => gate.id === row.id);
      await diagnoseGate(root, failed, row, base, failed === bindings?.gate ? bindings.rustEnv : {}, isolationBudget);
      event(root, { type: 'gate-diagnosis', taskId: receipt.taskId, ...row });
      reportRow(row);
    }
    if (receipt.gates.some(row => !gatePassed(row)) || receipt.gates.length === gates.length) break;
  }
  // Lanes finish in completion order; the receipt reads in plan order.
  receipt.gates.sort((a, b) => gates.findIndex(gate => gate.id === a.id) - gates.findIndex(gate => gate.id === b.id));
  receipt.durationMs = Date.now() - started;
  receipt.finishedAt = new Date().toISOString();
  receipt.outcome = receipt.gates.find(row => !gatePassed(row))?.outcome ?? (receipt.gates.length === gates.length ? 'PASS' : 'BLOCKED');
  if (fingerprint(root, base) !== tree) {
    receipt.outcome = 'FAIL';
    receipt.reason = 'Source changed during verification, including possible generated binding drift. Inspect the diff and rerun.';
    // A gate may have run against the changed source while its key was taken
    // before the change, so nothing this attempt passed may be reused.
    saveJson(cachePath, { gates: reusable });
  } else if (gateCache) {
    for (const row of earned) {
      const gate = gates.find(item => item.id === row.id);
      const key = gate && !gate.writes && gate.id !== 'known-flakes' ? sharedGateKey(gate, row.inputs) : null;
      if (!key) continue;
      if (gate === bindings?.gate && !bindings.exported()) continue;
      writeSharedGate(gateCache, row, { root, key, artifacts: gate === bindings?.gate ? bindings.dir : null });
    }
    pruneSharedGates(gateCache);
  }
  saveJson(statePath(root, 'receipt.json'), receipt);
  event(root, { type: 'verification', taskId: receipt.taskId, outcome: receipt.outcome, durationMs: receipt.durationMs, attempt: task?.verificationAttempts ?? null, ...(receipt.repair ? { repair: receipt.repair } : {}) });
  console.log(`${receipt.outcome}: ${receipt.gates.length}/${gates.length} gates${receipt.reason ? `; ${receipt.reason}` : ''}. Receipt: .harness/receipt.json`);
  if (selfReviewFlags) console.log(`Self-review prompts above flagged ${selfReviewFlags} item${selfReviewFlags === 1 ? '' : 's'}; apply docs/agents/self-review.md before committing.`);
  return receipt;
}
async function evaluate(root, selected) {
  const corpus = readJson(join(root, 'scripts/harness-corpus.json'));
  const cases = selected ? corpus.filter(row => row.id === selected) : corpus;
  if (!cases.length) throw new Error('Unknown evaluation case.');
  const base = git(root, 'rev-parse', 'HEAD').trim();
  const before = fingerprint(root, base);
  const results = [];
  const isolationBudget = {};
  for (const row of cases) {
    const result = row.gate ? await runGate(root, { minutes: 10, ...row.gate, id: row.id }, base, [], {}, { isolationBudget })
      : { id: row.id, outcome: 'BLOCKED', reason: row.gap };
    results.push({ ...result, boundary: row.boundary, remaining: row.remaining });
    event(root, { type: 'evaluation', ...results.at(-1) });
    console.log(`${result.outcome} ${row.id}: ${row.boundary}${result.reason ? `; ${result.reason}` : ''}`);
  }
  const receipt = { results, tree: before, outcome: results.some(row => row.outcome === 'FAIL') ? 'FAIL' : results.find(row => !gatePassed(row))?.outcome ?? 'PASS' };
  if (fingerprint(root, base) !== before) { receipt.outcome = 'FAIL'; receipt.reason = 'Source changed during evaluation.'; }
  saveJson(statePath(root, 'evaluation.json'), receipt);
  return receipt;
}
function checkpoint(root, rollbackRef) {
  const task = taskAt(root);
  if (!task || task.phase === 'complete') throw new Error('An unfinished task is required.');
  const head = resolveBase(root, 'HEAD');
  if (git(root, 'status', '--porcelain').trim()) throw new Error('BLOCKED: checkpoint/rollback recording requires a clean worktree; commit intended changes first.');
  if (rollbackRef) {
    const commit = resolveBase(root, rollbackRef);
    if (!task.checkpoints.some(row => row.commit === commit) || head !== commit) throw new Error('BLOCKED: first restore a recorded checkpoint and confirm HEAD matches it; this command records recovery only.');
    event(root, { type: 'rollback', taskId: task.id, commit });
    return { commit, outcome: 'PASS', reason: 'Rollback use recorded; no Git operation was performed.' };
  }
  const ref = `refs/buildmesh/tasks/${task.id}/${Date.now()}`;
  git(root, 'update-ref', ref, head);
  task.checkpoints.push({ ref, commit: head, at: new Date().toISOString() });
  saveJson(statePath(root, 'active-task.json'), task);
  event(root, { type: 'checkpoint', taskId: task.id, ref, commit: head });
  return { ref, commit: head, reason: 'Committed code checkpoint recorded; task state stays in .harness/.' };
}
// One stale verdict with two causes: the tree moved, or the run that certified it
// is not this run. When the recorded run identity explains the difference, say
// so, because the repair differs — re-verify here, or finish under the
// environment that verified. A source change keeps the original advice.
function notThisRun(differences) {
  return `Verification is missing or stale: this is not the run that verified (${differences.join('; ')}). Re-run npm run verify in this environment, or run the harness in the one that verified.`;
}
function staleReason(differences) {
  return differences.length
    ? notThisRun(differences)
    : 'Verification is missing or stale. Run npm run verify.';
}
function validateReceipt(root, task, receipt) {
  if (!receipt || receipt.taskId !== task.id || receipt.root !== root || receipt.base !== task.base) return { outcome: 'BLOCKED', reason: 'Verification is missing or stale. Run npm run verify.' };
  // The fingerprint identifies the tree and the environment; the identity also
  // carries the toolchain the run read. They are compared separately, because a
  // fingerprint that carried the probed toolchain version could report a tree
  // that did not move as stale whenever the probe missed its deadline
  // (issue #2581).
  const differences = identityMismatch(receipt.runIdentity, runIdentity(root, task.base));
  if (receipt.tree !== fingerprint(root, task.base)) return { outcome: 'BLOCKED', reason: staleReason(differences) };
  if (differences.length) return { outcome: 'BLOCKED', reason: notThisRun(differences) };
  const expected = planGates(scopePaths(root, task.base, changedPaths(root, task.base)), { full: receipt.full });
  if (JSON.stringify(expected) !== JSON.stringify(receipt.gatePlan)) return { outcome: 'BLOCKED', reason: 'Required gate plan changed. Run npm run verify.' };
  if (receipt.outcome !== 'PASS') return { outcome: receipt.outcome, reason: receipt.reason ?? receipt.gates.find(row => row.outcome !== 'PASS')?.reason ?? 'Incomplete verification.' };
  if (receipt.gates.length !== expected.length || expected.some(gate => !receipt.gates.some(row => row.id === gate.id && gatePassed(row)))) return { outcome: 'BLOCKED', reason: 'Receipt does not include every required gate.' };
  return { outcome: 'PASS' };
}

export function prPreflight(root, selector, ciRun, { exec = execFileSync } = {}) {
  const match = /^(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/)?([1-9]\d*)$/.exec(selector ?? '');
  if (!match || (ciRun !== undefined && !/^[1-9]\d*$/.test(ciRun))) throw new Error(USAGE);
  const [, owner = '{owner}', repo = '{repo}', number] = match;
  const repository = `repos/${owner}/${repo}`;
  const read = endpoint => JSON.parse(exec('gh', ['api', '--hostname', 'github.com', endpoint], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const pr = read(`${repository}/pulls/${number}`);
  if (String(pr.number) !== number || pr.state !== 'open' || !/^[a-f0-9]{40}$/i.test(pr.head?.sha ?? '')
    || !/^[a-f0-9]{40}$/i.test(pr.base?.sha ?? '') || !pr.base.ref) {
    throw new Error(`GitHub did not return an open PR #${number} with a complete head and base.`);
  }
  const result = {
    pr: pr.html_url,
    head: pr.head.sha,
    targetBase: { ref: pr.base.ref, sha: pr.base.sha },
    mergeability: pr.mergeable === true ? 'mergeable' : pr.mergeable === false ? 'conflicting' : 'unknown',
    remoteDivergence: remoteDivergence(root),
    problems: [],
  };
  if (pr.mergeable === false) result.problems.push('Resolve the confirmed merge conflicts.');
  const task = taskAt(root);
  if (task) {
    const receipt = readJson(statePath(root, 'receipt.json'));
    const validation = validateReceipt(root, task, receipt);
    result.localVerification = { head: receipt?.head ?? null, base: receipt?.base ?? null, ...validation, ...(receipt?.remoteDivergence ? { remoteDivergence: receipt.remoteDivergence } : {}) };
    if (validation.outcome !== 'PASS') result.problems.push(validation.reason);
    if (receipt?.head && receipt.head !== result.head) result.problems.push('The local receipt covers a different PR head.');
    if (git(root, 'status', '--porcelain', '--untracked-files=normal').trim()) result.problems.push('Verify the committed PR head from a clean checkout.');
  }
  if (ciRun !== undefined) {
    const run = read(`${repository}/actions/runs/${ciRun}`);
    result.ciVerification = { id: ciRun, head: run.head_sha ?? null, status: run.status, conclusion: run.conclusion };
    if (String(run.id) !== ciRun || run.head_sha !== result.head || run.status !== 'completed' || run.conclusion !== 'success') {
      result.problems.push('The cited GitHub Actions run must have passed for the exact PR head.');
    }
  }
  return result;
}

export function completion(root) {
  const task = taskAt(root);
  const receipt = readJson(statePath(root, 'receipt.json'));
  if (!task) return { outcome: 'BLOCKED', reason: 'Start a task with npm run harness -- start --spec <json>.' };
  const verification = validateReceipt(root, task, receipt);
  if (verification.outcome !== 'PASS') return verification;
  if (task.evidence.length !== task.criteria.length || task.evidence.some(value => !value.trim()) || task.review?.verdict !== 'APPROVE' || task.review.findings.length || task.evidenceTree !== receipt.tree || task.blockers.length) return { outcome: 'BLOCKED', reason: 'Record one evidence entry per acceptance criterion, independent APPROVE review with no unresolved findings for this tree, and resolve blockers with harness update.' };
  if (!reviewCovers(task, receipt)) return { outcome: 'BLOCKED', reason: reviewReason(root, task, receipt) };
  return { outcome: 'PASS', reason: 'Required gates are current; acceptance and review evidence are recorded.' };
}
// The approval must cover the code the receipt verified. The receipt's tree
// hash also names the run that certified it, so an approval recorded by a
// reviewer working in another environment would not match it; the content tree
// is the question both sides can answer. Older unstated approvals need review.
function reviewCovers(task, receipt) {
  return !!receipt.contentTree && task.review?.reviewedTree === receipt.contentTree;
}
// The review side of the same diagnosis staleReason gives the receipt side:
// name what differs instead of reporting that an approval is missing.
function reviewReason(root, task, receipt) {
  if (!task.review?.reviewedTree) return 'The independent APPROVE has no explicit reviewed-tree hash. Ask the reviewer to inspect the current change and supply --reviewed-tree from review --show.';
  if (receipt.contentTree && task.review.reviewedTree !== receipt.contentTree) {
    return 'The independent APPROVE does not cover the verified code: the tree changed after review. Ask the reviewer to inspect the current change and supply its --reviewed-tree hash.';
  }
  return 'Verification has no content-tree hash. Run npm run verify before recording current acceptance and review evidence.';
}
const MAX_SUMMARY_GATES = 8;
const oneLine = (text, limit = 300) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
// At most 2 lines per failing gate plus a header, whatever the plan size, so a
// waiting agent reads a bounded result instead of the whole receipt.
function receiptSummary(root, held) {
  const receipt = readJson(statePath(root, 'receipt.json'));
  if (!receipt) return { outcome: 'BLOCKED', lines: ['BLOCKED: no receipt exists. Run npm run verify.'] };
  const progress = receipt.gates.map(row => `${row.id}:${row.outcome}`).join(' ');
  // A verify that died before writing its first receipt leaves yesterday's file.
  if (held && Date.parse(receipt.startedAt) < Date.parse(held.startedAt)) return { outcome: 'BLOCKED', lines: ['BLOCKED: the verify run ended without writing a receipt; read its own output for the reason.'] };
  if (!receipt.finishedAt) return { outcome: 'BLOCKED', lines: [`BLOCKED: no verify is running and the last one never finished (interrupted?). Gates recorded: ${progress || 'none'}. Rerun npm run verify.`] };
  const failed = receipt.gates.filter(row => row.outcome !== 'PASS');
  const lines = [`${receipt.outcome}: ${receipt.gates.length}/${receipt.gatePlan.length} gates in ${Math.round(receipt.durationMs / 1000)}s${receipt.reason ? `; ${oneLine(receipt.reason)}` : ''}. Receipt: .harness/receipt.json`];
  for (const row of failed.slice(0, MAX_SUMMARY_GATES)) {
    lines.push(`${row.outcome} ${row.id}: ${oneLine(row.reason)}`);
    if (row.log) lines.push(`  ${row.log}`);
  }
  let named = 0;
  for (const row of failed) {
    if (named === 10) break;
    lines.push(...failureLines(row, 10 - named));
    named += Math.min(row.failures?.length ?? 0, 10 - named);
  }
  if (failed.length > MAX_SUMMARY_GATES) lines.push(`(+${failed.length - MAX_SUMMARY_GATES} more nonpassing gates in the receipt)`);
  if (receipt.selfReviewFlags) lines.push(`Self-review prompts flagged ${receipt.selfReviewFlags} item${receipt.selfReviewFlags === 1 ? '' : 's'}: npm run self-review -- --base ${String(receipt.base).slice(0, 8)}`);
  return { outcome: receipt.outcome, lines };
}
// Block until no harness operation holds .harness/lock (a verify holds it for
// its whole run), then summarise the receipt. Read-only, so it never competes
// for the lock. `graceMs` covers a verify launched in the background a moment
// before this call, which has not taken the lock yet.
export async function waitForVerify(root, { maxMs = 540000, graceMs = 2000, pollMs = 1000, sleep = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  const readLock = () => {
    const path = statePath(root, 'lock');
    if (!existsSync(path)) return null;
    // A lock being written is momentarily empty; treat it as held.
    try { return readJson(path) ?? { pid: null }; } catch { return { pid: null }; }
  };
  const started = Date.now();
  let held = readLock();
  for (let until = started + graceMs; !held && Date.now() < until; held = readLock()) await sleep(Math.min(200, graceMs));
  let seen = held && typeof held.startedAt === 'string' ? held : null;
  while (held) {
    if (typeof held.pid === 'number' && !alive(held.pid)) break;
    if (Date.now() - started >= maxMs) {
      const receipt = readJson(statePath(root, 'receipt.json'));
      const progress = receipt?.gates.map(row => `${row.id}:${row.outcome}`).join(' ');
      return { outcome: 'TIMEOUT', lines: [`TIMEOUT: still running after ${Math.round((Date.now() - started) / 1000)}s (${held.action ?? 'harness operation'}, pid ${held.pid ?? 'unknown'}). Gates so far: ${progress || 'none'}. Run npm run harness -- wait again.`] };
    }
    await sleep(Math.min(pollMs, Math.max(1, maxMs - (Date.now() - started))));
    held = readLock();
    if (held && typeof held.startedAt === 'string') seen = held;
  }
  return receiptSummary(root, seen);
}
function runningVerify(root) {
  let held;
  try { held = readJson(statePath(root, 'lock')); } catch { return null; }
  return held?.action === 'verify' && typeof held.pid === 'number' && alive(held.pid) ? held : null;
}
function status(root) {
  const task = taskAt(root);
  const receipt = readJson(statePath(root, 'receipt.json'));
  // `current: false` reports that the receipt stopped matching, without saying
  // whether the code moved or the run changed, which is the question an
  // operator asks of it. The identity is compared as well, because the
  // fingerprint does not carry the probed toolchain version (issue #2581): a
  // receipt from another run reads as not current even when the tree did not
  // move.
  const receiptIdentity = receipt ? runIdentity(root, receipt.base) : null;
  const differs = receipt ? identityMismatch(receipt.runIdentity, receiptIdentity) : [];
  const current = receipt ? receipt.tree === fingerprint(root, receipt.base) && differs.length === 0 : null;
  // The approval's binding, named. An approval recorded in another environment
  // still covers the code, so the difference is reported rather than hidden:
  // "the approval is missing" and "the approval was recorded elsewhere" are
  // different problems with different repairs.
  const reviewIdentity = task?.reviewIdentity && task.base !== receipt?.base ? runIdentity(root, task.base) : receiptIdentity;
  const review = task?.review ? {
    verdict: task.review.verdict,
    coversReceipt: receipt ? reviewCovers(task, receipt) : null,
    environment: task.reviewIdentity && reviewIdentity ? identityMismatch(task.reviewIdentity, reviewIdentity) : [],
  } : null;
  return { branch: git(root, 'branch', '--show-current').trim(), root, gitStatus: git(root, 'status', '--short').trim(), task, review, verification: receipt ? { outcome: receipt.outcome, current, differs, gates: receipt.gates.map(row => `${row.id}:${row.outcome}`) } : null };
}
function metrics(root) {
  const path = statePath(root, 'events.jsonl');
  const events = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  const outcomes = { PASS: 0, FAIL: 0, FLAKY: 0, BLOCKED: 0, TIMEOUT: 0 };
  for (const row of events.filter(row => row.type === 'verification')) outcomes[row.outcome] += 1;
  return {
    verificationOutcomes: outcomes,
    verificationMs: events.filter(row => row.type === 'verification').reduce((sum, row) => sum + row.durationMs, 0),
    failedGates: events.filter(row => row.type === 'gate' && row.outcome !== 'PASS').map(({ id, outcome, attempt }) => ({ id, outcome, attempt })),
    checkpoints: events.filter(row => row.type === 'checkpoint').length,
    rollbacks: events.filter(row => row.type === 'rollback').length,
    tasks: events.filter(row => row.type === 'task-start').map(({ taskId, agent, model }) => ({ taskId, agent, model })),
    completedPhaseDurationsMs: events.filter(row => row.type === 'task-finish').map(({ taskId, phaseDurationsMs }) => ({ taskId, phaseDurationsMs })),
  };
}
function finish(root) {
  const result = completion(root);
  if (result.outcome === 'PASS') {
    const task = taskAt(root);
    setPhase(task, 'complete');
    task.finishedAt = new Date().toISOString();
    saveJson(statePath(root, 'active-task.json'), task);
    event(root, { type: 'task-finish', taskId: task.id, elapsedMs: Date.now() - Date.parse(task.startedAt), verificationAttempts: task.verificationAttempts, phaseDurationsMs: task.phaseDurationsMs });
  }
  return result;
}
async function hook(root, payload) {
  if (payload.hook_event_name === 'SessionStart') {
    const current = status(root);
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `Buildmesh task context: ${JSON.stringify(current).slice(0, 5000)}\nRecent commits:\n${git(root, 'log', '-3', '--oneline')}\nUse npm run harness -- status to resume; npm run verify before finish. Read only the relevant architecture sections.` } }));
  } else if (payload.hook_event_name === 'PostToolUse' && taskAt(root)?.phase !== 'complete' && taskAt(root)) {
    let release;
    try { release = lock(root, 'fast-lock'); } catch { return; }
    lowerPriority();
    try {
      const task = taskAt(root);
      const tree = fingerprint(root, task.base);
      if (readJson(statePath(root, 'fast.json'))?.tree === tree) return;
      const paths = changedPaths(root, task.base);
      const gates = fastGates(paths, { exists: path => existsSync(join(root, path)) });
      const results = [];
      for (const gate of gates) {
        const result = await runGate(root, gate, task.base, paths);
        results.push(result);
        if (result.outcome !== 'PASS') break;
      }
      if (fingerprint(root, task.base) !== tree) return;
      saveJson(statePath(root, 'fast.json'), { tree, results });
      const failed = results.find(row => row.outcome !== 'PASS');
      if (failed) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `Fast check ${failed.outcome}: ${failed.id}; ${failed.reason}; log ${failed.log}. Full verification is still required.` } }));
    } finally { release(); }
  } else if (payload.hook_event_name === 'PreToolUse') {
    const path = payload.tool_input?.file_path;
    const full = path ? resolve(root, path).replaceAll('\\', '/').toLowerCase() : '';
    const protectedRoot = `${statePath(root, '').replaceAll('\\', '/').toLowerCase()}/`;
    if (full.startsWith(protectedRoot)) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Update task state through npm run harness -- update; verification receipts are written by npm run verify.' } }));
    }
  } else if (payload.hook_event_name === 'Stop' && taskAt(root)?.phase !== 'complete' && taskAt(root)) {
    // A complete task is finished, not pending, so the guard skips it exactly as
    // PostToolUse does (#2407): evidence a later run invalidated -- a different
    // CARGO_TARGET_DIR changes the run fingerprint -- must not re-block it.
    const running = runningVerify(root);
    const result = running
      ? { outcome: 'BLOCKED', reason: `A verify is still running (pid ${running.pid}); the receipt on disk is from an earlier run. Block on it with npm run harness -- wait --max-seconds 540, then act on that result.` }
      : completion(root);
    if (result.outcome !== 'PASS') {
      const task = taskAt(root);
      // A recorded blocked handoff is released on the very first stop, so the
      // agent is not re-blocked once per later turn. It never updates
      // phase=complete, and finish still returns nonzero.
      if (task.phase === 'blocked' && task.blockers.length) return;
      if (payload.stop_hook_active && ['BLOCKED', 'TIMEOUT'].includes(result.outcome)) return;
      // FAIL is never released by a written report: only recorded blockers permit a handoff, so say how to record them.
      const escape = result.outcome === 'FAIL' ? ' If the failure cannot be repaired here, write {"phase": "blocked", "blockers": ["<why>"]} to a JSON file and run npm run harness -- update --spec <file>; that permits an incomplete handoff.' : '';
      console.log(JSON.stringify({ decision: 'block', reason: `${result.outcome}: ${result.reason} Complete verification and evidence, or report an incomplete handoff with this diagnostic.${escape} Do not claim success.` }));
    }
  }
}
async function check(root, requestedBase) {
  // The scoped check is advisory: it writes no receipt and takes no `lock`, so
  // it can run beside a verify. Completion evidence is still `npm run verify`.
  const ref = requestedBase ?? taskAt(root)?.base;
  if (!ref) throw new Error('BLOCKED: start a task or provide --base <commit>.');
  const base = resolveBase(root, ref);
  const paths = changedPaths(root, base);
  const pathModules = paths.some(path => path.startsWith('src-tauri/src/') && path.endsWith('.rs')) ? rustPathModules(root) : undefined;
  const { checks, rust } = planChecks(paths, { exists: path => existsSync(join(root, path)), pathModules });
  console.log(`Scoped check against ${base.slice(0, 12)}: ${paths.length} changed path(s), ${checks.length} check(s).`);
  if (rust.unscoped.length) console.log(`No module filter covers ${rust.unscoped.join(', ')}; running the whole lib suite.`);
  if (rust.modules.length) console.log(`Rust modules: ${rust.modules.join(', ')}`);
  if (checks.some(gate => gate.rust)) { const hint = cargoSeedHint(root); if (hint) console.log(hint); }
  const rows = [];
  for (const gate of checks) {
    const slot = gate.heavy ? await acquireSlot({ gate: gate.id, root, onQueued: holders => console.log(`QUEUED ${gate.id}: waiting for a heavy-gate slot (limit ${heavyGateLimit()}; held by ${holders.map(held => `${held.gate} in ${held.root}`).join(', ') || 'a process that just exited'})`) }) : null;
    let row;
    try { row = await runGate(root, gate, base, paths, heavyGateEnv(gate, checks, availableParallelism(), { others: slot?.others ?? 0, limit: heavyGateLimit() })); }
    finally { slot?.release(); }
    if (slot?.queuedMs) row.queuedMs = slot.queuedMs;
    rows.push({ ...row, module: gate.module });
    console.log(`${row.outcome} ${row.id}${row.module ? ` [${row.module}]` : ''}${row.count != null ? ` (${row.count} tests)` : ''}${row.reason ? `: ${row.reason}` : ''}${row.outcome !== 'PASS' && row.log ? `\n  ${row.log}` : ''}`);
    // Name the failing tests, as verify's reportRow does; a bare log path sends
    // the reader to a raw file to find out what broke.
    for (const line of failureLines(row)) console.log(line);
  }
  const outcome = rows.find(row => !gatePassed(row))?.outcome ?? 'PASS';
  const executed = rows.reduce((sum, row) => sum + (row.count ?? 0), 0);
  console.log(`${outcome}: ${rows.filter(row => row.outcome === 'PASS').length}/${rows.length} scoped checks passed, ${executed} test(s) executed. A scoped check is not completion evidence; run npm run verify before finishing.`);
  return { outcome, rows };
}
async function internalGate(root, name) {
  if (name === 'flakes') {
    const entries = knownFlakes(root);
    try { await validateFlakeIssues(entries); }
    catch (error) {
      if (!error.message.includes('must be an open issue')) throw new Error(`BLOCKED: Cannot verify known-flake issues: ${error.message}`, { cause: error });
      throw error;
    }
    return;
  }
  if (name === 'whitespace') git(root, 'diff', '--check', taskAt(root)?.base ?? process.env.BUILDMESH_VERIFY_BASE, '--');
  else if (name === 'staging') {
    const staged = new Set(git(root, 'diff', '--cached', '--no-renames', '--name-only', '-z', '--').split('\0').filter(Boolean));
    const working = [...git(root, 'diff', '--no-renames', '--name-only', '-z', '--').split('\0'), ...git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0')];
    const mismatches = working.filter(path => staged.has(path));
    if (mismatches.length) throw new Error(`Staged content differs from the tested working tree: ${mismatches.join(', ')}. Stage the intended final content before verification.`);
  }
  else if (name === 'rust-paths') rustPathModules(root);
  else if (name === 'bindings') {
    // Both values come from the run that spawned this gate, with the base
    // already resolved to a full commit (issue #2350).
    const expected = process.env.BUILDMESH_BINDINGS_FINGERPRINT;
    if (!expected || fingerprint(root, process.env.BUILDMESH_VERIFY_BASE, 'src/types/generated/') !== expected) throw new Error('Generated bindings changed during verification; inspect the diff and rerun.');
    if (process.env.BUILDMESH_BINDINGS_EXPORT_DIR) compareBindingExport(root, process.env.BUILDMESH_BINDINGS_EXPORT_DIR);
  } else throw new Error('Unknown internal gate.');
}
function parse(argv) {
  const options = { action: argv[0], finding: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--full') options.full = true;
    else if (flag === '--repair') options.repair = true;
    else if (flag === '--show') options.show = true;
    else if (flag === '--max-seconds' && Number(argv[i + 1]) > 0) options.maxSeconds = Number(argv[++i]);
    else if (flag === '--finding' && argv[i + 1]) options.finding.push(argv[++i]);
    else if (flag === '--findings-file' && argv[i + 1]) options.findingsFile = argv[++i];
    else if (flag === '--reviewed-tree' && argv[i + 1]) options.reviewedTree = argv[++i];
    else if (['--spec', '--base', '--case', '--ref', '--verdict', '--reviewer', '--summary'].includes(flag) && argv[i + 1]) options[flag.slice(2)] = argv[++i];
    else throw new Error(USAGE);
  }
  return options;
}
async function main() {
  let release;
  const env = { ...process.env };
  try {
    const root = repositoryRoot(process.cwd());
    process.chdir(root);
    const args = process.argv.slice(2);
    if (args[0] === 'hook') {
      let payload;
      try { payload = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
      if (payload && typeof payload === 'object') await hook(root, payload);
      return;
    }
    if (args[0] === 'gate') { await internalGate(root, args[1]); return; }
    if (args[0] === 'pr-preflight') {
      if (args.length !== 2 && !(args.length === 4 && args[2] === '--ci-run')) throw new Error(USAGE);
      const report = prPreflight(root, args[1], args[3]);
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.problems.length ? EXIT.FAIL : EXIT.PASS;
      return;
    }
    if (args[0] === 'link-deps' || args[0] === 'unlink-deps') { console.log(runWorktreeDeps(root, args)); return; }
    const options = parse(args);
    if (options.repair && options.action !== 'verify') throw new Error('BLOCKED: --repair applies only to npm run verify.');
    if (options.action === 'status') { console.log(JSON.stringify(status(root), null, 2)); return; }
    if (options.action === 'metrics') { console.log(JSON.stringify(metrics(root), null, 2)); return; }
    // Reading the review ledger is advisory: a follow-up reviewer loads the last
    // round without taking the lock, so it can run while a verify holds it.
    // It reads the ledger and records no round, so it refuses the write flags
    // rather than taking the read path and reporting success for a round it
    // did not write.
    if (options.action === 'review' && options.show) {
      const writes = ['verdict', 'reviewer', 'summary', 'findingsFile', 'reviewedTree'].filter(key => options[key] !== undefined);
      if (writes.length || options.finding.length) throw new Error('review --show only reads the ledger; it cannot be combined with --verdict, --reviewer, --summary, --finding or --findings-file. Record the round with npm run harness -- review --verdict <verdict> --reviewer <name> --summary <text>.');
      console.log(JSON.stringify(reviewContext(root, { fingerprint, changedPaths, contentTree, runIdentity, identityMismatch }), null, 2));
      return;
    }
    if (options.action === 'wait') {
      const result = await waitForVerify(root, { maxMs: (options.maxSeconds ?? 540) * 1000 });
      console.log(result.lines.join('\n'));
      process.exitCode = EXIT[result.outcome];
      return;
    }
    process.env.NODE_ENV = 'test';
    process.env.NO_COLOR = '1';
    clearHostEnvironment();
    // Match the existing Windows wrapper's native tool selection.
    if (process.platform === 'win32' && existsSync('C:/Program Files/Git/cmd/git.exe')) process.env.PATH = `C:/Program Files/Git/cmd;C:/Program Files/Git/usr/bin;${process.env.PATH}`;
    let result;
    // The scoped check is advisory, so it deliberately runs without the task
    // lock and writes no receipt: a developer can invoke it while a verify of
    // the same worktree holds `.harness/lock`.
    if (['check', 'verify', 'evaluate'].includes(options.action)) lowerPriority();
    if (options.action === 'check') {
      // Expanding scope is `verify --full`; silently ignoring the flag here would
      // report a narrow run as if it were the whole plan.
      if (options.full) throw new Error('BLOCKED: --full expands npm run verify, not the scoped check. Run npm run verify -- --full.');
      result = await check(root, options.base);
      process.exitCode = EXIT[result.outcome];
      return;
    }
    release = lock(root, 'lock', options.action);
    if (options.action === 'start' || options.action === 'update') {
      if (!options.spec) throw new Error(USAGE);
      result = (options.action === 'start' ? start : update)(root, readJson(resolve(options.spec)));
    } else if (options.action === 'review') {
      result = recordReview(root, options, { fingerprint, changedPaths, contentTree, runIdentity, identityMismatch });
    } else if (options.action === 'verify') {
      if (!options.base && !taskAt(root)) throw new Error('BLOCKED: start a task or provide --base <commit>.');
      result = await verify(root, options);
      process.exitCode = EXIT[result.outcome];
    } else if (options.action === 'finish') {
      result = finish(root);
      process.exitCode = EXIT[result.outcome];
    } else if (options.action === 'evaluate') {
      result = await evaluate(root, options.case);
      process.exitCode = EXIT[result.outcome];
    } else if (options.action === 'checkpoint' || options.action === 'record-rollback') {
      if (options.action === 'record-rollback' && !options.ref) throw new Error(USAGE);
      result = checkpoint(root, options.ref);
    } else throw new Error(USAGE);
    if (options.action !== 'verify') console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  } finally {
    if (release) release();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
