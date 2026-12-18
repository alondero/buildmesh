import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMPOSITOR_RECOVERY_SAMPLES, RendererRecoveryController } from '../../src/lib/diagnostics/rendererRecovery';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const end = '2026-11-19T09:16:00.000Z';
const stamp = (clock: string) => `2026-11-19T${clock}.000Z`;
const traced = (time: string, target: string, message: string) => `${time}  INFO ${target}: ${message}\n`;
const diag = (time: string, uptime: number, checkouts: number, timeouts = 0) =>
  `${time} DIAG uptime_s=${uptime} child_procs=7 pty=1 git_timeouts=${timeouts} db_pool=use:1/avail:5/checkouts:${checkouts}/timeouts:0/wait_ms:75/lease_ms:310\n`;
const nativeDiag = (time: string, options: {
  uptime: number;
  leaseP99?: number;
  pty?: number;
  childKinds?: string;
  threads?: string;
  webview?: string;
}) => `${time} DIAG uptime_s=${options.uptime} rss_mb=100 priv_mb=50 handles=100 threads=20 child_procs=10 watchers=0 pty=${options.pty ?? 2} pty_qmsg=0 pty_qbytes=0 git_changed=0(+0/0.0ps) bg_sync=att:0/adv:0/fail_perm:0/fail_trans:0/fail_timeout:0/fail_net:0/last_ms:0 git_timeouts=0 db_pool=use:0/avail:8/checkouts:10/timeouts:0/wait_ms:0/lease_ms:10/lease_p99_ms:${options.leaseP99 ?? 5} webview2_failures=0 log_bytes_per_min=0 child_kinds=${options.childKinds ?? 'git:0/pty:4/shell:1/agent:2/webview:2/other:20'} thread_cpu=${options.threads ?? 'circuit-worker@42:pct:1.0/cpu_s:10.0,unnamed:pct:99.0/cpu_s:1.0'} webview_cpu=${options.webview ?? 'browser@10:pct:2.0/rss_mb:10,renderer@11:pct:20.0/rss_mb:20/Compositor:2.0/CrRendererMain:5.0'}\n`;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'buildmesh-diag-report-'));
  mkdirSync(join(directory, 'logs'));
  for (const name of ['buildmesh.log', 'diagnostics.log', 'renderer-diagnostics.log']) log(name, '');
  const db = new DatabaseSync(join(directory, 'buildmesh.db'));
  try {
    db.exec(`
      CREATE TABLE autopilot_circuit_runs (
        id INTEGER PRIMARY KEY, circuit_id INTEGER NOT NULL, mesh_id INTEGER NOT NULL,
        trigger_identity TEXT NOT NULL DEFAULT '', state TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE (circuit_id, trigger_identity)
      );
      CREATE TABLE autopilot_circuit_run_steps (
        id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES autopilot_circuit_runs(id),
        node_id TEXT NOT NULL, started_at TEXT, completed_at TEXT, UNIQUE (run_id, node_id)
      );
      CREATE TABLE circuit_run_history (
        id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES autopilot_circuit_runs(id),
        node_id TEXT, kind TEXT NOT NULL, detail TEXT NOT NULL, observed_at TEXT NOT NULL
      );
    `);
  } finally {
    db.close();
  }
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

function log(name: string, contents: string) {
  writeFileSync(join(directory, 'logs', name), contents);
}

function run(...options: string[]) {
  return execFileSync(process.execPath, ['scripts/diag-report.mjs', '--profile-dir', directory, '--at', end, ...options], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function report(...options: string[]) {
  return JSON.parse(run('--json', '-', ...options));
}

describe('diag:report CLI', () => {
  it('ranks the hub drains and shows their times, measurements and evidence', () => {
    const db = new DatabaseSync(join(directory, 'buildmesh.db'));
    try {
      db.exec(`PRAGMA journal_mode=WAL;
        INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, trigger_identity, state, created_at, updated_at) VALUES
          (818, 38, 92, 'a', 'running', '2026-11-05 09:16:00', '2026-11-06 09:16:00'),
          (935, 38, 92, 'b', 'running', '2026-11-15 09:16:00', '2026-11-15 09:16:00'),
          (984, 38, 92, 'c', 'pending', '2026-11-19 08:14:00', '2026-11-19 08:14:00');
      `);
      const floodStart = Date.parse(stamp('08:14:00'));
      const floodLines = Array.from({ length: 403_775 }, (_, index) => traced(
        new Date(floodStart + Math.floor(index * 37 * 60_000 / 403_775)).toISOString(),
        'app::services::circuit_worker::admission',
        'circuits: mesh 92 held - 2 active run(s) >= 2 capacity, run 984 stays pending',
      ));
      const failed = 'pool_worker: background sync for mesh 78 failed (retry in 180s): FetchFailed("fatal: couldn\'t find remote ref refs/heads/main")';
      log('buildmesh.log.2', traced(stamp('08:10:00'), 'app::services::pool_worker', failed).repeat(12));
      log('buildmesh.log.1', floodLines.slice(0, 300_000).join(''));
      log('buildmesh.log', floodLines.slice(300_000).join('') + traced(stamp('09:15:00'), 'app::services::pool_worker', failed));
      const start = Date.parse(stamp('08:14:00'));
      const native = Array.from({ length: 741 }, (_, index) => diag(new Date(start + index * 5000).toISOString(), index * 5, index * 15_000));
      native.push(diag(stamp('09:15:45'), 3705, 741 * 15_000 - 14_950));
      log('diagnostics.log.1', native.slice(0, 435).join(''));
      log('diagnostics.log', native.slice(435).join(''));

      const destination = join(directory, 'report.json');
      const text = run('--json', destination);
      const { anomalies, warnings } = JSON.parse(readFileSync(destination, 'utf8'));
      expect(warnings).toEqual([]);
      expect(text).toContain('1. Mesh 92 stalled Circuit runs (2)');
      expect(anomalies.slice(0, 3)).toMatchObject([
        { rank: 1, id: 'circuit-stalled', firstSeen: '2026-11-06T09:16:00.000Z', lastSeen: end, measured: 312, threshold: 24 },
        { rank: 2, id: 'bg-sync-failures', firstSeen: stamp('08:10:00'), lastSeen: stamp('09:15:00'), measured: 13, threshold: 10 },
        { rank: 3, id: 'log-repeats', firstSeen: stamp('08:14:00'), lastSeen: '2026-11-19T08:50:59.994Z', measured: 403_775, threshold: 1000 },
      ]);
      expect(anomalies[0].evidence).toEqual([expect.stringContaining('run 818'), expect.stringContaining('run 935')]);
      expect(anomalies[1].evidence).toEqual([expect.stringContaining('buildmesh.log.2'), expect.stringContaining('refs/heads/main')]);
      expect(anomalies[2].evidence).toEqual([expect.stringContaining('buildmesh.log.1'), expect.stringContaining('run 984 stays pending')]);
      expect(anomalies).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'pool-checkouts', measured: 3000, threshold: 200, durationSeconds: 3700,
          firstSeen: stamp('08:14:00'), lastSeen: stamp('09:15:40') }),
        expect.objectContaining({ id: 'circuit-pending-capacity', firstSeen: stamp('08:14:00'), lastSeen: end }),
        expect.objectContaining({ id: 'log-growth', threshold: 1_000_000 }),
      ]));
      expect(db.prepare('SELECT state FROM autopilot_circuit_runs WHERE id = 984').get()).toEqual({ state: 'pending' });
    } finally {
      db.close();
    }
  });

  it('reports a quiet profile without treating a longest lease as a percentile', () => {
    log('diagnostics.log', `${stamp('09:15:45')} DIAG session_start git_sha=123 interval_ms=5000\n`
      + diag(stamp('09:15:50'), 5, 10) + diag(stamp('09:15:55'), 10, 20));
    log('renderer-diagnostics.log', `${stamp('09:15:55')} RENDER_DIAG time_origin=123 ev_kb=n:1/p90:14\n`);
    log('buildmesh.log', traced(stamp('09:15:58'), 'app', 'finished ordinary work'));
    expect(report()).toMatchObject({ warnings: [], anomalies: [] });
    expect(run()).toContain('No anomalies found');
  });

  it('carries renderer samples across log sinks and splits native counter intervals at gaps and restarts', () => {
    writeFileSync(join(directory, 'thresholds.json'), JSON.stringify({ poolSustainedSeconds: 10, rendererSustainedSeconds: 15 }));
    const health = 'RENDER_DIAG time_origin=123 ev_kb=n:1/p90:70/proc_p90:1';
    log('renderer-diagnostics.log.1', `${stamp('09:15:10')} ${health}\n${stamp('09:15:20')} ${health}\n`);
    log('buildmesh.log', traced(stamp('09:15:30'), 'frontend', health)
      + traced(stamp('09:15:43'), 'app', 'WebView2 ProcessFailed: RendererExited')
      + traced(stamp('09:15:45'), 'app', 'UI hang observed'));
    log('diagnostics.log', [
      `${stamp('09:13:57')} DIAG session_start git_sha=123 interval_ms=5000\n`,
      diag(stamp('09:14:00'), 5, 0), diag(stamp('09:14:05'), 10, 10_000, 3),
      diag(stamp('09:14:10'), 15, 20_000, 6), diag(stamp('09:15:00'), 65, 120_000, 6),
      `${stamp('09:15:20')} DIAG session_start git_sha=123 interval_ms=5000\n`,
      diag(stamp('09:15:25'), 5, 600), diag(stamp('09:15:30'), 10, 800),
    ].join(''));

    const { anomalies } = report('--thresholds', join(directory, 'thresholds.json'));
    expect(anomalies.map((item: { id: string }) => item.id).sort()).toEqual([
      'diag-gap', 'diag-restart', 'git-timeouts', 'renderer-keyboard-delay', 'ui-hang', 'webview-process-failed',
    ]);
    expect(anomalies).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'diag-gap', measured: 50, firstSeen: stamp('09:14:10'), lastSeen: stamp('09:15:00') }),
      expect.objectContaining({ id: 'diag-restart', measured: 1, firstSeen: stamp('09:15:20') }),
      expect.objectContaining({ id: 'git-timeouts', measured: 6, firstSeen: stamp('09:14:05'), lastSeen: stamp('09:14:10') }),
      expect.objectContaining({ id: 'renderer-keyboard-delay', measured: 70, durationSeconds: 20,
        firstSeen: stamp('09:15:10'), lastSeen: stamp('09:15:30') }),
    ]));
  });

  it('uses current capacity waits and includes ongoing database findings outside the log lookback', () => {
    const db = new DatabaseSync(join(directory, 'buildmesh.db'));
    try {
      db.exec(`
        INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, trigger_identity, state, created_at, updated_at) VALUES
          (1, 38, 92, 'a', 'pending', '2026-11-18 09:16:00', '2026-11-18 09:16:00'),
          (2, 38, 92, 'b', 'pending', '2026-11-18 09:16:00', '2026-11-18 09:16:00'),
          (3, 38, 92, 'c', 'running', '2026-11-16 09:16:00', '2026-11-16 09:16:00'),
          (4, 38, 92, 'd', 'paused', '2026-11-16 09:16:00', '2026-11-16 09:16:00');
        INSERT INTO autopilot_circuit_run_steps (run_id, node_id, completed_at) VALUES (3, 'node', '2026-11-19 09:00:00');
        INSERT INTO circuit_run_history (run_id, kind, detail, observed_at) VALUES
          (1, 'queue_wait', '{"reason":"mesh_capacity"}', '2026-11-19T07:00:00Z'),
          (2, 'queue_wait', '{"reason":"mesh_capacity"}', '2026-11-19T07:00:00Z'),
          (2, 'queue_wait', '{"reason":"circuit_disabled"}', '2026-11-19T07:15:00Z'),
          (1, 'queue_wait', '{"reason":"agent_capacity"}', '2026-11-19T09:00:00Z');
      `);
    } finally {
      db.close();
    }
    const { anomalies } = report('--since', '10m');
    expect(anomalies).toMatchObject([
      { id: 'circuit-pending-capacity', title: expect.stringContaining('run 1 '),
        firstSeen: stamp('07:00:00'), lastSeen: end, measured: 136 / 60, threshold: 1 },
    ]);
  });

  it('expires repeated lines across hourly windows and counts continuation bytes', () => {
    writeFileSync(join(directory, 'thresholds.json'), JSON.stringify({ logRepeatsPerHour: 2, logBytesPerMinute: 80 }));
    const early = traced(stamp('07:04:00'), 'app', 'repeat');
    log('buildmesh.log.1', early);
    const late = traced(stamp('08:04:00'), 'app', 'repeat') + 'trace payload\r\n' + traced(stamp('08:04:05'), 'app', 'repeat');
    log('buildmesh.log', late);
    expect(report('--thresholds', join(directory, 'thresholds.json')).anomalies).toMatchObject([
      { id: 'log-growth', firstSeen: stamp('08:04:00'), lastSeen: stamp('08:04:05'), measured: Buffer.byteLength(late) },
    ]);
  });

  it('keeps late records from inflating an expired minute and orders repeat evidence by time', () => {
    const thresholds = join(directory, 'thresholds.json');
    writeFileSync(thresholds, JSON.stringify({ logRepeatsPerHour: 1, logBytesPerMinute: 100 }));
    const early = '2026-11-19T08:00:01.000Z';
    const late = '2026-11-19T08:00:01.001Z';
    const newest = '2026-11-19T08:01:01.002Z';
    log('buildmesh.log', traced(early, 'app', 'some other activity')
      + traced(newest, 'app', 'same repeat message') + traced(late, 'app', 'same repeat message'));
    const { anomalies } = report('--thresholds', thresholds);
    expect(anomalies.map((item: { id: string }) => item.id)).toEqual(['log-repeats']);
    expect(anomalies[0]).toMatchObject({ firstSeen: late, lastSeen: newest, measured: 2 });
  });

  it('keeps chronological endpoints and evidence for incidents written out of order', () => {
    const first = '2026-11-19T08:00:00.001Z';
    const last = '2026-11-19T08:00:00.003Z';
    log('buildmesh.log', traced(last, 'app', 'WebView2 ProcessFailed: GPU')
      + traced(first, 'app', 'WebView2 ProcessFailed: renderer')
      + traced('2026-11-19T08:00:00.002Z', 'app', 'WebView2 ProcessFailed: browser'));
    expect(report().anomalies).toMatchObject([{
      id: 'webview-process-failed', measured: 3, firstSeen: first, lastSeen: last,
      evidence: [expect.stringContaining('ProcessFailed: renderer'), expect.stringContaining('ProcessFailed: GPU')],
    }]);
  });

  it('counts a renderer recovery once from the lines the recovery controller writes', async () => {
    const messages: string[] = [];
    const lag = {
      count: 4, p50: 35, p90: 60, max: 90, processingP50: 0.5, processingP90: 2, processingMax: 3,
      presentationP50: 40, presentationP90: 70, presentationMax: 95,
    };
    const healthy = { ...lag, p50: 1, p90: 2, max: 3, presentationP50: 8, presentationP90: 12, presentationMax: 14 };
    const quiet = { ...lag, count: 0 };
    const controller = new RendererRecoveryController({
      recover: () => Promise.resolve(), now: () => 1_000, log: message => messages.push(message),
    });
    controller.observeInteractionStats(lag, quiet);
    controller.observeInteractionStats(lag, quiet);
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.observeInteractionStats(lag, quiet);
    controller.observeInteractionStats(healthy, quiet);
    expect(messages).toHaveLength(3);

    log('buildmesh.log', messages.map((message, index) => traced(stamp(`09:15:1${index}`), 'frontend', message)).join(''));

    expect(report().anomalies).toMatchObject([{
      id: 'renderer-recovery', measured: 1, firstSeen: stamp('09:15:10'), lastSeen: stamp('09:15:10'),
      evidence: [expect.stringContaining('w2_kb=n:4/p50:35')],
    }]);
  });

  it('counts a compositor-triggered renderer recovery once from the controller lines', async () => {
    const messages: string[] = [];
    let now = 100_000;
    const controller = new RendererRecoveryController({
      recover: () => Promise.resolve(), now: () => now, log: message => messages.push(message),
    });
    const sample = (percent: number) => {
      controller.observeCompositorLoad({ percent, ageMs: 0, windowMs: 5_000 }, 'unfocused');
      now += 5_000;
    };
    for (let index = 0; index < COMPOSITOR_RECOVERY_SAMPLES; index += 1) sample(48);
    await new Promise(resolve => setTimeout(resolve, 0));
    sample(48);
    sample(4);
    expect(messages).toHaveLength(3);

    log('buildmesh.log', messages.map((message, index) => traced(stamp(`09:15:1${index}`), 'frontend', message)).join(''));

    expect(report().anomalies).toMatchObject([{
      id: 'renderer-recovery', measured: 1, firstSeen: stamp('09:15:10'), lastSeen: stamp('09:15:10'),
      evidence: [expect.stringContaining('trigger=compositor')],
    }]);
  });

  it('counts recorded sync failures by reason when permanent retries change reason', () => {
    const thresholds = join(directory, 'thresholds.json');
    writeFileSync(thresholds, JSON.stringify({ syncFailures: 2 }));
    log('buildmesh.log', ['A', 'B', 'B', 'A', 'A'].map((reason, index) => traced(stamp(`08:0${index}:00`),
      'app::services::pool_worker', `pool_worker: background sync for mesh 78 still failing (attempt ${index + 1}): ${reason}; retrying in 3600s`)).join(''));
    const { anomalies } = report('--thresholds', thresholds);
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]).toMatchObject({ id: 'bg-sync-failures', measured: 3, firstSeen: stamp('08:00:00'), lastSeen: stamp('08:04:00') });
  });

  it('uses the first retained capacity hold since a run was requeued', () => {
    const db = new DatabaseSync(join(directory, 'buildmesh.db'));
    try {
      db.exec(`INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, state, created_at, updated_at)
        VALUES (3, 38, 92, 'pending', '2026-11-18 10:00:00', '2026-11-19 06:00:00');`);
    } finally {
      db.close();
    }
    const hold = 'circuits: mesh 92 held — 2 active run(s) >= 2 capacity, run 3 stays pending';
    log('buildmesh.log.1', traced(stamp('05:00:00'), 'app::services::circuit_worker::admission', hold));
    log('buildmesh.log', traced(stamp('06:15:00'), 'app::services::circuit_worker::admission', hold)
      + traced(stamp('09:00:00'), 'app::services::circuit_worker::admission', hold));
    expect(report().anomalies).toMatchObject([{ id: 'circuit-pending-capacity', firstSeen: stamp('06:15:00'), lastSeen: end }]);
  });

  it('uses durable step transitions as progress when the run and step timestamps stay old', () => {
    const db = new DatabaseSync(join(directory, 'buildmesh.db'));
    try {
      db.exec(`INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, state, created_at, updated_at)
        VALUES (3, 38, 92, 'running', '2026-11-17 06:00:00', '2026-11-17 06:00:00');
        INSERT INTO autopilot_circuit_run_steps (run_id, node_id, started_at) VALUES (3, 'node', '2026-11-17 06:00:00');
        INSERT INTO circuit_run_history (run_id, node_id, kind, detail, observed_at) VALUES
          (3, 'node', 'step_transition', '{}', '2026-11-19T07:00:00Z');`);
    } finally {
      db.close();
    }
    expect(report().anomalies).toEqual([]);
  });

  it('reports sustained compositor CPU, named native thread CPU, lease p99 and child-kind growth', () => {
    const thresholds = join(directory, 'thresholds.json');
    writeFileSync(thresholds, JSON.stringify({
      compositorSustainedSeconds: 20,
      nativeThreadSustainedSeconds: 15,
      childKindGrowthHours: 0.01,
    }));
    const start = Date.parse(stamp('08:00:00'));
    const lines = [`${stamp('08:00:00')} DIAG session_start git_sha=123 interval_ms=5000\n`];
    for (let index = 1; index <= 22; index += 1) {
      const hot = index >= 4;
      lines.push(nativeDiag(new Date(start + index * 10_000).toISOString(), {
        uptime: index * 10,
        leaseP99: hot ? 120 : 5,
        childKinds: `git:0/pty:4/shell:1/agent:2/webview:2/other:${hot ? 35 : 20}`,
        threads: `circuit-worker@42:pct:${hot ? 70 : 1.0}/cpu_s:10.0,unnamed:pct:99.0/cpu_s:1.0`,
        webview: `browser@10:pct:2.0/rss_mb:10,renderer@11:pct:20.0/rss_mb:20/Compositor:${hot ? 60 : 2.0}/CrRendererMain:5.0`,
      }));
    }
    log('diagnostics.log', lines.join(''));
    const { anomalies } = report('--thresholds', thresholds);
    expect(anomalies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'compositor-cpu', title: 'Renderer Compositor CPU', measured: 60, threshold: 50,
        firstSeen: stamp('08:00:40'), lastSeen: stamp('08:03:40'),
        evidence: [expect.stringContaining('Compositor:60'), expect.stringContaining('Compositor:60')],
      }),
      expect.objectContaining({
        id: 'native-thread-cpu', title: 'Native thread circuit-worker CPU', measured: 70, threshold: 50,
        firstSeen: stamp('08:00:40'), lastSeen: stamp('08:03:40'),
        evidence: [expect.stringContaining('thread_cpu=circuit-worker@42:pct:70'), expect.stringContaining('pct:70')],
      }),
      expect.objectContaining({
        id: 'db-lease-p99', title: 'Database reader lease p99', measured: 120, threshold: 100,
        firstSeen: stamp('08:00:40'), lastSeen: stamp('08:03:40'),
        evidence: [expect.stringContaining('lease_p99_ms:120'), expect.stringContaining('lease_p99_ms:120')],
      }),
      expect.objectContaining({
        id: 'child-kind-growth', title: 'Child processes of kind other growing', measured: 15, threshold: 10,
        firstSeen: stamp('08:00:40'), lastSeen: stamp('08:03:40'), durationSeconds: 180, durationThresholdSeconds: 36,
        evidence: [
          expect.stringContaining('pty=2 child_kinds=git:0/pty:4/shell:1/agent:2/webview:2/other:35'),
          expect.stringContaining('pty=2 child_kinds=git:0/pty:4/shell:1/agent:2/webview:2/other:35'),
        ],
      }),
    ]));
    expect(anomalies).toHaveLength(4);
  });

  it('observes the first native sample and samples on gap and restart boundaries', () => {
    log('diagnostics.log', [
      `${stamp('08:00:00')} DIAG session_start git_sha=123 interval_ms=5000\n`,
      nativeDiag(stamp('08:00:05'), { uptime: 5, leaseP99: 140 }),
      nativeDiag(stamp('08:00:10'), { uptime: 10, leaseP99: 5 }),
      nativeDiag(stamp('08:01:10'), { uptime: 70, leaseP99: 160 }),
      nativeDiag(stamp('08:01:15'), { uptime: 75, leaseP99: 5 }),
    ].join(''));
    const { anomalies } = report();
    expect(anomalies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'db-lease-p99', measured: 160, firstSeen: stamp('08:01:10'), lastSeen: stamp('08:01:10'),
      }),
    ]));

    log('diagnostics.log', [
      `${stamp('08:10:00')} DIAG session_start git_sha=123 interval_ms=5000\n`,
      nativeDiag(stamp('08:10:05'), { uptime: 5, leaseP99: 140 }),
      nativeDiag(stamp('08:10:10'), { uptime: 10, leaseP99: 5 }),
    ].join(''));
    expect(report().anomalies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'db-lease-p99', measured: 140, firstSeen: stamp('08:10:05'), lastSeen: stamp('08:10:05'),
      }),
    ]));

    log('diagnostics.log', [
      `${stamp('08:20:00')} DIAG session_start git_sha=123 interval_ms=5000\n`,
      nativeDiag(stamp('08:20:05'), { uptime: 100, leaseP99: 5 }),
      nativeDiag(stamp('08:20:10'), { uptime: 105, leaseP99: 5 }),
      nativeDiag(stamp('08:20:15'), { uptime: 5, leaseP99: 180 }),
      nativeDiag(stamp('08:20:20'), { uptime: 10, leaseP99: 5 }),
    ].join(''));
    expect(report().anomalies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'db-lease-p99', measured: 180, firstSeen: stamp('08:20:15'), lastSeen: stamp('08:20:15'),
      }),
    ]));
  });

  it('ignores native samples before the log lookback', () => {
    log('diagnostics.log', [
      `${stamp('09:05:40')} DIAG session_start git_sha=123 interval_ms=5000\n`,
      nativeDiag(stamp('09:05:45'), { uptime: 5, leaseP99: 5 }),
      nativeDiag(stamp('09:05:50'), { uptime: 10, leaseP99: 150 }),
      nativeDiag(stamp('09:06:05'), { uptime: 15, leaseP99: 5 }),
      nativeDiag(stamp('09:06:10'), { uptime: 20, leaseP99: 5 }),
    ].join(''));
    expect(report('--since', '10m').anomalies).toEqual([]);
  });

  it('ignores brief native resource spikes and resets child growth when a PTY session opens', () => {
    const thresholds = join(directory, 'thresholds.json');
    writeFileSync(thresholds, JSON.stringify({
      compositorSustainedSeconds: 20,
      nativeThreadSustainedSeconds: 15,
      childKindGrowthHours: 0.01,
    }));
    const start = Date.parse(stamp('08:00:00'));
    const lines = [`${stamp('08:00:00')} DIAG session_start git_sha=123 interval_ms=5000\n`];
    for (let index = 1; index <= 9; index += 1) {
      const spike = index === 3 || index === 4;
      const newPty = index >= 5;
      lines.push(nativeDiag(new Date(start + index * 10_000).toISOString(), {
        uptime: index * 10,
        pty: newPty ? 3 : 2,
        leaseP99: 5,
        childKinds: `git:0/pty:4/shell:1/agent:2/webview:2/other:${spike || newPty ? 35 : 20}`,
        threads: `circuit-worker@42:pct:${spike ? 80 : 1.0}/cpu_s:10.0`,
        webview: `renderer@11:pct:20.0/rss_mb:20/Compositor:${spike ? 60 : 2.0}/CrRendererMain:5.0`,
      }));
    }
    log('diagnostics.log', lines.join(''));
    expect(report('--thresholds', thresholds).anomalies).toEqual([]);
  });
});
