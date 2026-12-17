import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatePassed } from './harness-test-failures.mjs';

export const DEFAULT_HEAVY_GATE_LIMIT = 2;

// The agent-infrastructure contract suite is machine-heavy as well: its files
// compile Rust, build a Tauri app and run real Vitest fixtures, so a second
// copy running beside it doubles the demand. It gets its own budget instead of
// one of the heavy-gate slots, because the product lanes need both of those to
// overlap (#2126) and a suite that held one for minutes would serialise them.
export const DEFAULT_AGENT_TEST_LIMIT = 1;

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

// Run a verification plan. Gates without a `lane` run first, in order, and the
// first non-PASS stops everything. Each lane then runs its gates in order on its
// own track, and lanes overlap. `after` lists gate ids (in another lane) that
// must have PASSED before the gate may start: a build that rewrites `dist/`
// must not overlap a compile that embeds it. A non-PASS stops every lane from
// starting further gates; gates already running are allowed to finish so their
// logs and receipt rows stay complete. A gate whose dependency did not PASS is
// not run (it stays absent, so it cannot count as green).
//
// `execute(gate, isStopped)` returns the receipt row, or nothing when it chose
// not to run because `isStopped()` became true while it waited. Rows are
// reported through `onResult` as each gate finishes; the caller owns ordering
// in the receipt.
export async function runPlan(gates, { execute, onResult = () => {} }) {
  let stopped = false;
  const settle = row => {
    onResult(row);
    if (!gatePassed(row)) stopped = true;
  };
  for (const gate of gates.filter(item => !item.lane)) {
    if (stopped) break;
    settle(await execute(gate));
  }
  const lanes = new Map();
  for (const gate of gates.filter(item => item.lane)) lanes.set(gate.lane, [...(lanes.get(gate.lane) ?? []), gate]);
  const finished = new Map();
  for (const gate of [...lanes.values()].flat()) {
    let resolve;
    finished.set(gate.id, { promise: new Promise(done => { resolve = done; }), resolve });
  }
  await Promise.all([...lanes.values()].map(async lane => {
    let index = 0;
    try {
      for (; index < lane.length; index += 1) {
        const gate = lane[index];
        let blocked = false;
        for (const id of gate.after ?? []) {
          const dependency = finished.get(id);
          // An unknown id is not in this plan (scope narrowed), so nothing to wait for.
          if (dependency && !gatePassed(await dependency.promise)) blocked = true;
        }
        if (blocked || stopped) return;
        const row = await execute(gate, () => stopped);
        // A gate that waited for a machine-wide slot may find the plan already
        // failed by then and decline to run.
        if (!row) return;
        settle(row);
        finished.get(gate.id).resolve(row);
        if (!gatePassed(row)) return;
      }
    } finally {
      // Release dependants of every gate this lane never completed.
      for (const gate of lane) finished.get(gate.id).resolve(undefined);
    }
  }));
}

// Heavy gates (the full Rust and frontend test suites) are the ones that slow
// each other down when several worktrees verify at once, so a small machine-wide
// semaphore bounds them. Each slot is a file created exclusively; a slot left by
// a dead process is reclaimed, so an interrupted run needs no cleanup.
export function heavyGateLimit(env = process.env) {
  const value = Number(env.BUILDMESH_HEAVY_GATE_LIMIT);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_HEAVY_GATE_LIMIT;
}

// How many copies of the agent-infrastructure suite may run at once, across
// every worktree and every check that starts one.
export function agentTestLimit(env = process.env) {
  const value = Number(env.BUILDMESH_AGENT_TEST_LIMIT);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_AGENT_TEST_LIMIT;
}

export function stateBase(env = process.env) {
  return process.platform === 'win32' ? env.LOCALAPPDATA : (env.XDG_STATE_HOME ?? (homedir() ? join(homedir(), '.local', 'state') : null));
}

// Two heavy suites running at once would each assume the whole machine: vitest
// starts one worker per core and every Rust shard runs one test thread per
// core. Oversubscribed, tests with real-time bounds (process spawns, pipe
// drains) miss them and verify fails on load rather than on a defect. When the
// plan overlaps heavy gates from different lanes, each gets half the cores.
// Computed at run time so the persisted plan stays machine-independent.
export function heavyGateEnv(gate, gates, cores, { others = 0, limit = DEFAULT_HEAVY_GATE_LIMIT } = {}) {
  if (!gate.heavy) return {};
  const lanes = new Set(gates.filter(item => item.heavy).map(item => item.lane)).size;
  const sharers = Math.max(lanes >= 2 ? 2 : 1, Math.min(limit, others + 1));
  if (sharers < 2) return {};
  const share = String(Math.max(2, Math.floor(cores / sharers)));
  if (gate.tests === 'vitest') return { BUILDMESH_FRONTEND_TEST_WORKERS: share };
  if (gate.command?.[0] === 'cargo') return { CARGO_BUILD_JOBS: share, ...(gate.tests === 'rust' ? { RUST_TEST_THREADS: share } : {}) };
  if (gate.tests === 'rust') return { CARGO_BUILD_JOBS: share, BUILDMESH_RUST_TEST_CORES: share, BUILDMESH_RUST_TEST_JOBS: '2' };
  return {};
}

export function slotDirectory(env = process.env) {
  if (env.BUILDMESH_GATE_SLOTS_DIR) return env.BUILDMESH_GATE_SLOTS_DIR;
  const base = stateBase(env);
  return join(base ?? tmpdir(), 'buildmesh', 'gate-slots');
}

// A separate directory, so the infrastructure suite's budget is counted apart
// from the product gates' heavy slots: the two budgets do not wait on each
// other, so a suite that holds its slot for minutes cannot hold one of theirs.
export function agentTestSlotDirectory(env = process.env) {
  if (env.BUILDMESH_AGENT_TEST_SLOTS_DIR) return env.BUILDMESH_AGENT_TEST_SLOTS_DIR;
  const base = stateBase(env);
  return join(base ?? tmpdir(), 'buildmesh', 'agent-test-slots');
}

function readSlot(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function claim(path, owner) {
  let fd;
  try { fd = openSync(path, 'wx'); } catch { return false; }
  try { writeFileSync(fd, JSON.stringify(owner)); } finally { closeSync(fd); }
  return true;
}

// A stale slot is moved aside before deletion and the move is checked: a second
// process that reclaimed the same slot first may already have replaced it with
// a live owner's file, which must not be deleted.
function reclaimStale(path) {
  const held = readSlot(path);
  if (!held || typeof held.pid !== 'number' || alive(held.pid)) return false;
  const aside = `${path}.${randomUUID()}.stale`;
  try { renameSync(path, aside); } catch { return false; }
  const moved = readSlot(aside);
  try { unlinkSync(aside); } catch { /* best effort */ }
  if (moved?.token !== held.token) {
    // Raced with another reclaimer and moved a live owner's file; put it back.
    if (moved) claim(path, moved);
    return false;
  }
  return true;
}

export function slotHolders(dir, limit) {
  const holders = [];
  for (let index = 0; index < limit; index += 1) {
    const held = readSlot(join(dir, `slot-${index}.json`));
    if (held && typeof held.pid === 'number' && alive(held.pid)) holders.push(held);
  }
  return holders;
}

// Resolves with a `release` function once a slot is held. `onQueued` is called
// when the first attempt finds every slot busy, and again every `reminderMs`.
function liveTickets(queueDir) {
  let names;
  try { names = readdirSync(queueDir).filter(name => name.endsWith('.json')).sort(); } catch { return []; }
  return names.filter(name => {
    const path = join(queueDir, name);
    const ticket = readSlot(path);
    if (ticket ? typeof ticket.pid === 'number' && alive(ticket.pid) : Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 10000) return true;
    rmSync(path, { force: true });
    return false;
  });
}

function takeTicket(queueDir, owner) {
  for (;;) {
    let numbers;
    try { numbers = readdirSync(queueDir).map(name => Number.parseInt(name, 10)).filter(Number.isFinite); } catch { numbers = []; }
    const name = `${String(numbers.length ? Math.max(...numbers) + 1 : 0).padStart(15, '0')}.json`;
    if (claim(join(queueDir, name), owner)) return name;
  }
}

export async function acquireSlot({ dir = slotDirectory(), limit = heavyGateLimit(), gate, root, pollMs = 1000, reminderMs = 60000, onQueued = () => {}, sleep = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  const queueDir = join(dir, 'queue');
  mkdirSync(queueDir, { recursive: true });
  const token = randomUUID();
  const owner = { pid: process.pid, token, gate, root, startedAt: new Date().toISOString() };
  let ticketName = takeTicket(queueDir, owner);
  const leave = () => {
    rmSync(join(queueDir, ticketName), { force: true });
    process.removeListener('exit', leave);
  };
  process.on('exit', leave);
  let queuedAt = null;
  let reminded = 0;
  for (;;) {
    const position = liveTickets(queueDir).indexOf(ticketName);
    if (position < 0) ticketName = takeTicket(queueDir, owner);
    const free = limit - slotHolders(dir, limit).length;
    for (let index = 0; position >= 0 && position < free && index < limit; index += 1) {
      const path = join(dir, `slot-${index}.json`);
      if (claim(path, owner) || (reclaimStale(path) && claim(path, owner))) {
        leave();
        const release = () => {
          // Another process may have reclaimed this slot after a long pause;
          // only delete a file that is still ours.
          if (readSlot(path)?.token === token) { try { unlinkSync(path); } catch { /* already gone */ } }
          process.removeListener('exit', release);
        };
        process.on('exit', release);
        const others = slotHolders(dir, limit).filter(held => held.token !== token).length;
        return { release, queuedMs: queuedAt === null ? 0 : Date.now() - queuedAt, others };
      }
    }
    const now = Date.now();
    if (queuedAt === null || now - reminded >= reminderMs) {
      queuedAt ??= now;
      reminded = now;
      onQueued(slotHolders(dir, limit));
    }
    await sleep(pollMs);
  }
}
