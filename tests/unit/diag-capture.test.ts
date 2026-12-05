/**
 * The diagnostic capture script (issue #2836).
 *
 * The pure parts are tested here: the trace summary (which is the artefact
 * the issue's acceptance names), the option resolution, and the build stamp.
 * The capture itself needs a live window with a DevTools port, which is what
 * `npm run diag:capture` is for.
 */
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bundleName,
  buildStampFromDiagLines,
  captureTrace,
  createTraceArtifactWriter,
  EXPECTED_COMPOSITOR_EVENTS,
  missingCompositorEvents,
  pickPage,
  readDiagLines,
  readTraceArtifact,
  renderBundleMarkdown,
  resolveOptions,
  summariseTraceEvents,
  toCompleteEvents,
} from '../../scripts/diag-capture.mjs';

describe('diag-capture: the trace summary', () => {
  it('reports one row per event name', () => {
    const summary = summariseTraceEvents([
      { name: 'Scheduler::BeginImplFrame', cat: 'cc', ph: 'X', ts: 0, dur: 1000, pid: 1, tid: 2 },
      { name: 'Scheduler::BeginImplFrame', cat: 'cc', ph: 'X', ts: 2000, dur: 500, pid: 1, tid: 2 },
      { name: 'TileManager::PrepareTiles', cat: 'cc', ph: 'X', ts: 100, dur: 400, pid: 1, tid: 2 },
    ]);
    const byName = new Map(summary.map(row => [row.name, row]));
    expect(byName.get('Scheduler::BeginImplFrame')?.count).toBe(2);
    expect(byName.get('Scheduler::BeginImplFrame')?.totalUs).toBe(1500);
    expect(byName.get('TileManager::PrepareTiles')?.count).toBe(1);
  });

  it('measures self time, not the time spent waiting for nested work', () => {
    // A frame that contains a tile-preparation step: the frame's own work is
    // 1000 - 400 = 600, and the tile step's own work is its full 400.
    const summary = summariseTraceEvents([
      { name: 'Scheduler::BeginImplFrame', cat: 'cc', ph: 'X', ts: 0, dur: 1000, pid: 1, tid: 2 },
      { name: 'TileManager::PrepareTiles', cat: 'cc', ph: 'X', ts: 100, dur: 400, pid: 1, tid: 2 },
    ]);
    const byName = new Map(summary.map(row => [row.name, row]));
    expect(byName.get('Scheduler::BeginImplFrame')?.selfUs).toBe(600);
    expect(byName.get('Scheduler::BeginImplFrame')?.totalUs).toBe(1000);
    expect(byName.get('TileManager::PrepareTiles')?.selfUs).toBe(400);
  });

  it('sorts the rows by self time, so the busiest step is first', () => {
    const summary = summariseTraceEvents([
      { name: 'small', cat: 'cc', ph: 'X', ts: 0, dur: 10, pid: 1, tid: 1 },
      { name: 'large', cat: 'cc', ph: 'X', ts: 100, dur: 5000, pid: 1, tid: 1 },
    ]);
    expect(summary[0].name).toBe('large');
  });

  it('does not nest events that belong to different threads', () => {
    // Two threads' events overlap in time but are not nested: each one's
    // self time may not be reduced by the other's duration.
    const summary = summariseTraceEvents([
      { name: 'a', cat: 'cc', ph: 'X', ts: 0, dur: 1000, pid: 1, tid: 1 },
      { name: 'b', cat: 'cc', ph: 'X', ts: 0, dur: 1000, pid: 1, tid: 2 },
    ]);
    const byName = new Map(summary.map(row => [row.name, row]));
    expect(byName.get('a')?.selfUs).toBe(1000);
    expect(byName.get('b')?.selfUs).toBe(1000);
  });

  it('reads a begin/end pair as one event', () => {
    const complete = toCompleteEvents([
      { name: 'Scheduler::BeginImplFrame', cat: 'cc', ph: 'B', ts: 0, pid: 1, tid: 1 },
      { name: 'Scheduler::BeginImplFrame', cat: 'cc', ph: 'E', ts: 750, pid: 1, tid: 1 },
    ]);
    expect(complete).toHaveLength(1);
    expect(complete[0].dur).toBe(750);
  });

  it('names the compositor events the acceptance looks for', () => {
    const summary = summariseTraceEvents([
      { name: 'Scheduler::BeginImplFrame', cat: 'cc', ph: 'X', ts: 0, dur: 10, pid: 1, tid: 1 },
      { name: 'TileManager::PrepareTiles', cat: 'cc', ph: 'X', ts: 0, dur: 10, pid: 1, tid: 1 },
    ]);
    expect(missingCompositorEvents(summary)).toEqual([]);
  });

  it('reports a trace that missed the compositor', () => {
    const summary = summariseTraceEvents([
      { name: 'RunTask', cat: 'toplevel', ph: 'X', ts: 0, dur: 10, pid: 1, tid: 1 },
    ]);
    expect(missingCompositorEvents(summary)).toEqual(EXPECTED_COMPOSITOR_EVENTS);
  });
});

describe('diag-capture: the options', () => {
  it('uses the dev profile port for --dev', () => {
    expect(resolveOptions(['--dev'], {}).port).toBe(9223);
  });

  it('uses the default port for the stable hub', () => {
    expect(resolveOptions([], {}).port).toBe(9222);
  });

  it('follows the port the profile preference asks for', () => {
    expect(resolveOptions([], { preferencePort: 9333 }).port).toBe(9333);
  });

  it('lets an explicit --port win over the preference', () => {
    expect(resolveOptions(['--port', '9444'], { preferencePort: 9333 }).port).toBe(9444);
  });

  it('rejects a port that is not a number', () => {
    expect(() => resolveOptions(['--port', 'abc'], {})).toThrow(/whole number/);
  });

  it('reads the trace window and the output folder', () => {
    const options = resolveOptions(['--seconds', '10', '--out', '.tmp/x'], {});
    expect(options.seconds).toBe(10);
    expect(options.outDir).toBe('.tmp/x');
  });
});

describe('diag-capture: the bundle', () => {
  it('names the folder after the moment of the capture', () => {
    expect(bundleName(new Date(2026, 10, 20, 9, 5, 3))).toBe('diag-capture-20261120-090503');
  });

  it('reads the build stamp from the session marker', () => {
    const stamp = buildStampFromDiagLines([
      'DIAG session_start git_sha=abc1234-dirty interval_ms=5000',
      'DIAG uptime_s=5 rss_mb=100',
    ]);
    expect(stamp.gitSha).toBe('abc1234-dirty');
  });

  it('reports an unknown build stamp when the log has no session marker', () => {
    expect(buildStampFromDiagLines(['DIAG uptime_s=5 rss_mb=100']).gitSha).toBeNull();
  });

  it('keeps a timestamped rotation stamp when recent samples fill the tail', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'buildmesh-diag-capture-'));
    try {
      const logs = join(profile, 'logs');
      await mkdir(logs);
      const timestamp = '2026-11-29T10:59:48.300+00:00';
      const stamp = `${timestamp} DIAG build_stamp git_sha=0123456789012345678901234567890123456789`;
      const samples = [5, 10, 15].map(uptime => `${timestamp} DIAG uptime_s=${uptime}`);
      await writeFile(join(logs, 'diagnostics.log'), [stamp, ...samples, 'noise'].join('\n'));

      const tail = await readDiagLines(profile, 2);
      expect(tail).toEqual([stamp, ...samples.slice(-2)]);
      expect(buildStampFromDiagLines(tail).gitSha).toBe('0123456789012345678901234567890123456789');
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  it('documents chunking and partial data in the readable report', () => {
    const markdown = renderBundleMarkdown({
      summary: [],
      probe: null,
      stamp: { gitSha: 'abc1234' },
      options: { port: 9222, profileDir: 'profile', seconds: 5 },
      missing: [],
      artifact: {
        format: 'buildmesh-diag-trace',
        formatVersion: 2,
        partial: true,
        partialReason: 'capture: target closed',
        storage: {
          chunks: [{ file: 'trace-events-000001.json', events: 1 }],
          totals: { eventsWritten: 1, eventsTruncated: 0, eventsDropped: 0 },
        },
      },
    });

    expect(markdown).toContain('buildmesh-diag-trace v2');
    expect(markdown).toContain('yes — capture: target closed');
    expect(markdown).toContain('`trace-events-*.json` files');
    expect(markdown).toContain('There is no legacy single-file `trace.json` array');
  });
});

describe('diag-capture: the streaming trace artifact', () => {
  it('writes many small events as bounded, valid JSON chunks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    try {
      const writer = await createTraceArtifactWriter({
        directory,
        metadata: {
          capture: {
            startedAt: '2026-12-05T00:00:00.000Z',
            secondsRequested: 5,
            traceCategories: ['cc'],
          },
          processes: {
            captureTool: { runtime: 'node', version: 'test' },
          },
        },
        limits: { maxChunkBytes: 512 },
      });
      const events = Array.from({ length: 30 }, (_, index) => ({
        name: `event-${index % 3}`,
        cat: 'cc',
        ph: 'X',
        ts: index * 100,
        dur: 25,
        pid: 1,
        tid: 2,
      }));

      await writer.appendEvents(events);
      const manifest = await writer.finalize({
        endedAt: '2026-12-05T00:00:05.000Z',
      });

      expect(manifest.storage.totals.eventsReceived).toBe(30);
      expect(manifest.storage.totals.eventsWritten).toBe(30);
      expect(manifest.storage.totals.eventsDropped).toBe(0);
      expect(manifest.storage.chunks.length).toBeGreaterThan(1);
      expect(manifest.partial).toBe(false);

      const files = await readdir(directory);
      expect(files.filter(file => /^trace-events-\d+\.json$/.test(file))).toHaveLength(
        manifest.storage.chunks.length,
      );

      const artifact = await readTraceArtifact(directory);
      expect(artifact.events).toHaveLength(30);
      expect(artifact.events[0]).toMatchObject({ name: 'event-0', ts: 0 });
      expect(artifact.events[29]).toMatchObject({ name: 'event-2', ts: 2900 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('bounds oversized events without dropping them or corrupting the chunk', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    try {
      const writer = await createTraceArtifactWriter({
        directory,
        metadata: { capture: { startedAt: '2026-12-05T00:00:00.000Z' } },
        limits: { maxStringChars: 32, maxEventJsonBytes: 512 },
      });
      const wideEvent = {
        name: 'wide',
        cat: 'cc',
        ph: 'X',
        ts: 0,
        dur: 1,
        pid: 1,
        tid: 1,
        args: Object.fromEntries(
          Array.from({ length: 30 }, (_, index) => [`field${index}`, `value-${index}`]),
        ),
      };

      await writer.appendEvents([
        {
          name: 'oversized-string',
          cat: 'cc',
          ph: 'X',
          ts: 0,
          dur: 1,
          pid: 1,
          tid: 1,
          args: { payload: 'x'.repeat(200) },
        },
        wideEvent,
      ]);
      const manifest = await writer.finalize({ endedAt: '2026-12-05T00:00:05.000Z' });
      const artifact = await readTraceArtifact(directory);

      expect(artifact.events).toHaveLength(2);
      expect(artifact.events[0].args.payload).toBe(`${'x'.repeat(32)}…[truncated 168 chars]`);
      expect(artifact.events[1].args.buildmeshDiagCapture).toMatchObject({
        truncated: true,
        reason: 'event-json-limit',
      });
      expect(artifact.events[1].name).toBe('wide');
      expect(manifest.storage.totals.eventsWritten).toBe(2);
      expect(manifest.storage.totals.eventsTruncated).toBe(2);
      expect(manifest.storage.totals.eventsDropped).toBe(0);
      expect(manifest.storage.totals.stringsTruncated).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps primitive fields in an oversized-event placeholder inside the event bound', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    try {
      const writer = await createTraceArtifactWriter({
        directory,
        metadata: { capture: { startedAt: '2026-12-05T00:00:00.000Z' } },
        limits: { maxStringChars: 64, maxEventJsonBytes: 512 },
      });

      await writer.appendEvents([
        {
          name: 'n'.repeat(200),
          cat: 'cc',
          ph: 'X',
          ts: 0,
          dur: 1,
          pid: 1,
          tid: 1,
          args: Object.fromEntries(
            Array.from({ length: 30 }, (_, index) => [`field${index}`, `value-${index}`]),
          ),
        },
      ]);
      const manifest = await writer.finalize({ endedAt: '2026-12-05T00:00:05.000Z' });
      const artifact = await readTraceArtifact(directory);

      expect(artifact.events).toHaveLength(1);
      expect(Buffer.byteLength(JSON.stringify(artifact.events[0]), 'utf8')).toBeLessThanOrEqual(512);
      expect(artifact.events[0].name).toBe(`${'n'.repeat(32)}…[truncated 168 chars]`);
      expect(artifact.events[0].args.buildmeshDiagCapture).toMatchObject({
        truncated: true,
        reason: 'event-json-limit',
      });
      expect(manifest.storage.totals.eventsWritten).toBe(1);
      expect(manifest.storage.totals.eventsDropped).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('accounts for inputs outside the trace-event shape', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    try {
      const writer = await createTraceArtifactWriter({
        directory,
        metadata: { capture: { startedAt: '2026-12-05T00:00:00.000Z' } },
      });

      await writer.appendEvents([
        null,
        42,
        { name: 'valid', cat: 'cc', ph: 'X', ts: 0, dur: 1, pid: 1, tid: 1 },
      ]);
      const manifest = await writer.finalize({ endedAt: '2026-12-05T00:00:05.000Z' });
      const artifact = await readTraceArtifact(directory);

      expect(artifact.events).toHaveLength(1);
      expect(artifact.events[0].name).toBe('valid');
      expect(manifest.storage.totals.eventsReceived).toBe(3);
      expect(manifest.storage.totals.eventsWritten).toBe(1);
      expect(manifest.storage.totals.eventsDropped).toBe(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rolls back a partially written event before publishing the completed events', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    try {
      const writer = await createTraceArtifactWriter({
        directory,
        metadata: { capture: { startedAt: '2026-12-05T00:00:00.000Z' } },
      });
      await writer.appendEvents([
        { name: 'complete', cat: 'cc', ph: 'X', ts: 0, dur: 1, pid: 1, tid: 1 },
      ]);
      const handle = (writer as unknown as { chunkHandle: {
        write: (...args: unknown[]) => Promise<unknown>;
      } }).chunkHandle;
      const originalWrite = handle.write.bind(handle) as (...args: unknown[]) => Promise<unknown>;
      let faultArmed = true;
      handle.write = async (...args: unknown[]) => {
        if (faultArmed) {
          faultArmed = false;
          const [buffer, offset, , position] = args as [Buffer, number, number, number];
          await originalWrite(buffer, offset, 5, position);
          throw new Error('No space left on device');
        }
        return originalWrite(...args);
      };

      await expect(writer.appendEvents([
        { name: 'partial', cat: 'cc', ph: 'X', ts: 1, dur: 1, pid: 1, tid: 1 },
      ])).rejects.toThrow('No space left on device');
      handle.write = originalWrite;
      const manifest = await writer.finalize({ endedAt: '2026-12-05T00:00:05.000Z' });
      const artifact = await readTraceArtifact(directory);

      expect(artifact.events.map(event => event.name)).toEqual(['complete']);
      expect(manifest.partial).toBe(true);
      expect(manifest.errors).toEqual([
        expect.objectContaining({ stage: 'artifact-write', message: 'No space left on device' }),
      ]);
      expect(manifest.storage.totals.eventsWritten).toBe(1);
      expect(manifest.storage.totals.eventsDropped).toBe(1);
      expect(manifest.storage.chunks).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('omits an unpublished chunk and reconciles accounting when the final rename fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    try {
      const writer = await createTraceArtifactWriter({
        directory,
        metadata: { capture: { startedAt: '2026-12-05T00:00:00.000Z' } },
      });
      await writer.appendEvents([
        { name: 'unpublished', cat: 'cc', ph: 'X', ts: 0, dur: 1, pid: 1, tid: 1 },
      ]);
      await mkdir(join(directory, 'trace-events-000001.json'));

      const manifest = await writer.finalize({ endedAt: '2026-12-05T00:00:05.000Z' });
      const artifact = await readTraceArtifact(directory);

      expect(artifact.events).toEqual([]);
      expect(manifest.partial).toBe(true);
      expect(manifest.errors).toEqual([
        expect.objectContaining({ stage: 'artifact-close' }),
      ]);
      expect(manifest.storage.chunks).toEqual([]);
      expect(manifest.storage.totals.eventsReceived).toBe(1);
      expect(manifest.storage.totals.eventsWritten).toBe(0);
      expect(manifest.storage.totals.eventsDropped).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('discards a chunk whose opening prefix write fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    const probe = await open(join(directory, 'probe'), 'w');
    const prototype = Object.getPrototypeOf(probe) as {
      write: (...args: unknown[]) => Promise<unknown>;
    };
    const originalWrite = prototype.write;
    await probe.close();
    try {
      const writer = await createTraceArtifactWriter({
        directory,
        metadata: { capture: { startedAt: '2026-12-05T00:00:00.000Z' } },
      });
      let failNextWrite = true;
      prototype.write = async function write(...args: unknown[]) {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error('No space left on device');
        }
        return Reflect.apply(originalWrite, this, args);
      };

      await expect(writer.appendEvents([
        { name: 'unopened-chunk-event', cat: 'cc', ph: 'X', ts: 0, dur: 1, pid: 1, tid: 1 },
      ])).rejects.toThrow('No space left on device');
      prototype.write = originalWrite;
      const manifest = await writer.finalize({ endedAt: '2026-12-05T00:00:05.000Z' });
      const artifact = await readTraceArtifact(directory);

      expect(artifact.events).toEqual([]);
      expect(manifest.partial).toBe(true);
      expect(manifest.errors).toEqual([
        expect.objectContaining({ stage: 'artifact-write', message: 'No space left on device' }),
      ]);
      expect(manifest.storage.chunks).toEqual([]);
      expect(manifest.storage.totals.eventsReceived).toBe(1);
      expect(manifest.storage.totals.eventsWritten).toBe(0);
      expect(manifest.storage.totals.eventsDropped).toBe(1);
    } finally {
      prototype.write = originalWrite;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('marks an interrupted capture partial while preserving the events already written', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    try {
      const writer = await createTraceArtifactWriter({
        directory,
        metadata: {
          capture: {
            startedAt: '2026-12-05T00:00:00.000Z',
            secondsRequested: 10,
            traceCategories: ['cc', 'viz'],
          },
          processes: {
            captureTool: { runtime: 'node', version: 'v22.test' },
          },
        },
      });
      await writer.appendEvents([
        { name: 'before-interruption', cat: 'cc', ph: 'X', ts: 0, dur: 10, pid: 1, tid: 1 },
      ]);

      const inProgress = JSON.parse(await readFile(join(directory, 'trace-manifest.json'), 'utf8'));
      expect(inProgress.partial).toBe(true);
      expect(inProgress.partialReason).toBe('capture in progress');

      const manifest = await writer.finalize({
        endedAt: '2026-12-05T00:00:03.000Z',
        partial: true,
        partialReason: 'Tracing session ended before completion',
        errors: [{ stage: 'capture', message: 'Tracing session ended before completion' }],
        processes: {
          captureTool: { runtime: 'node', version: 'v22.test' },
          browser: { version: '142.0.0.0', userAgent: 'test-agent' },
          buildmesh: { gitSha: 'abc1234' },
        },
      });
      const artifact = await readTraceArtifact(directory);

      expect(manifest.format).toBe('buildmesh-diag-trace');
      expect(manifest.formatVersion).toBe(2);
      expect(manifest.capture).toMatchObject({
        startedAt: '2026-12-05T00:00:00.000Z',
        endedAt: '2026-12-05T00:00:03.000Z',
        secondsRequested: 10,
        traceCategories: ['cc', 'viz'],
      });
      expect(manifest.processes).toMatchObject({
        captureTool: { runtime: 'node', version: 'v22.test' },
        browser: { version: '142.0.0.0', userAgent: 'test-agent' },
        buildmesh: { gitSha: 'abc1234' },
      });
      expect(manifest.partial).toBe(true);
      expect(manifest.partialReason).toBe('Tracing session ended before completion');
      expect(manifest.errors).toEqual([
        { stage: 'capture', message: 'Tracing session ended before completion' },
      ]);
      expect(artifact.events).toHaveLength(1);
      expect(artifact.events[0].name).toBe('before-interruption');
      expect(artifact.manifest.storage.chunks).toEqual([
        expect.objectContaining({ events: 1, firstSequence: 0, lastSequence: 0 }),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses an unsupported artifact version with a clear error', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buildmesh-diag-artifact-'));
    try {
      await writeFile(
        join(directory, 'trace-manifest.json'),
        JSON.stringify({ format: 'buildmesh-diag-trace', formatVersion: 1 }),
        'utf8',
      );

      await expect(readTraceArtifact(directory)).rejects.toThrow(
        /Unsupported diagnostic trace artifact version buildmesh-diag-trace\/1/,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('diag-capture: streaming capture', () => {
  type FakeCdpClient = EventEmitter & {
    send: (method: string, params?: unknown) => Promise<void>;
    detach: () => Promise<void>;
  };

  function fakeCdpClient({ batches = [], endError = null }: {
    batches?: Array<Array<Record<string, unknown>>>;
    endError?: Error | null;
  } = {}) {
    const client = new EventEmitter() as FakeCdpClient;
    client.send = async (method: string) => {
      if (method === 'Tracing.end') {
        for (const batch of batches) client.emit('Tracing.dataCollected', { value: batch });
        if (endError) throw endError;
        client.emit('Tracing.tracingComplete');
      }
    };
    client.detach = async () => {};
    return client;
  }

  function fakePage(client: FakeCdpClient) {
    return {
      context: () => ({
        newCDPSession: async () => client,
      }),
    };
  }

  it('streams each CDP batch to the artifact writer and keeps a compact summary event', async () => {
    const client = fakeCdpClient({
      batches: [
        [{ name: 'frame', cat: 'cc', ph: 'B', ts: 0, pid: 1, tid: 1 }],
        [{ name: 'frame', cat: 'cc', ph: 'E', ts: 700, pid: 1, tid: 1 }],
      ],
    });
    const written: unknown[][] = [];

    const result = await captureTrace(fakePage(client), 0, {
      writeEvents: async (batch: unknown[]) => {
        written.push(batch);
      },
    });

    expect(result.failure).toBeNull();
    expect(written).toHaveLength(2);
    expect(result.events).toEqual([
      { name: 'frame', cat: 'cc', ts: 0, dur: 700, pid: 1, tid: 1 },
    ]);
  });

  it('keeps presenting trace batches after a write failure and reports the failure', async () => {
    const client = fakeCdpClient({
      batches: [
        [{ name: 'first', cat: 'cc', ph: 'X', ts: 0, dur: 10, pid: 1, tid: 1 }],
        [{ name: 'second', cat: 'cc', ph: 'X', ts: 10, dur: 10, pid: 1, tid: 1 }],
      ],
    });
    const written: unknown[][] = [];
    let writes = 0;

    const result = await captureTrace(fakePage(client), 0, {
      writeEvents: async (batch: unknown[]) => {
        writes += 1;
        written.push(batch);
        if (writes === 1) throw new Error('disk full');
      },
    });

    expect(result.failure?.message).toBe('disk full');
    expect(written).toHaveLength(2);
    expect(result.events).toHaveLength(2);
  });

  it('returns a partial event set when the tracing session is interrupted', async () => {
    const client = fakeCdpClient({
      batches: [
        [{ name: 'before interruption', cat: 'cc', ph: 'X', ts: 0, dur: 10, pid: 1, tid: 1 }],
      ],
      endError: new Error('target closed'),
    });
    const written: unknown[][] = [];

    const result = await captureTrace(fakePage(client), 0, {
      writeEvents: async (batch: unknown[]) => {
        written.push(batch);
      },
    });

    expect(result.failure?.message).toBe('target closed');
    expect(written).toHaveLength(1);
    expect(result.events).toEqual([
      { name: 'before interruption', cat: 'cc', ts: 0, dur: 10, pid: 1, tid: 1 },
    ]);
  });
});

describe('diag-capture: picking the page', () => {
  const page = (url: string) => ({ url: () => url });

  it('prefers the hub window over any other page', () => {
    const pages = [page('http://localhost:3999/devtools'), page('http://tauri.localhost')];
    expect(pickPage(pages)?.url()).toBe('http://tauri.localhost');
  });

  it('recognises the dev profile page', () => {
    const pages = [page('http://localhost:3999/'), page('http://localhost:1420')];
    expect(pickPage(pages)?.url()).toBe('http://localhost:1420');
  });

  it('falls back to the only page there is', () => {
    const pages = [page('http://localhost:3999/')];
    expect(pickPage(pages)?.url()).toBe('http://localhost:3999/');
  });

  it('reports no page when the browser has none', () => {
    expect(pickPage([])).toBeNull();
  });
});
