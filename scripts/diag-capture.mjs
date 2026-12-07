#!/usr/bin/env node

import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The trace categories the issue asks for.
 *
 * `cc` and `viz` carry the compositor's own steps (`Scheduler::BeginImplFrame`,
 * `TileManager::PrepareTiles`), `toplevel` and `blink` the page's work,
 * `animation` the animation state, `gpu` the GPU thread, and the
 * `disabled-by-default-*` families the DevTools Performance panel records —
 * the same set the Performance panel shows, which is why the DevTools panel
 * named only `RunTask` where this trace names the compositor steps it
 * records.
 */
export const TRACE_CATEGORIES = [
  'cc',
  'viz',
  'benchmark',
  'toplevel',
  'blink',
  'animation',
  'gpu',
  'disabled-by-default-cc.debug',
  'disabled-by-default-cc.debug.scheduler',
  'disabled-by-default-cc.debug.scheduler.frames',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
];

/** The port the dev profile's window is started with (`scripts/run-dev.ps1 -CdpPort`). */
export const DEV_PORT = 9223;

/** The port the stable hub opens when the preference asks for 9222. */
export const DEFAULT_PORT = 9222;

/** The stable bundle identifier. */
export const STABLE_BUNDLE_ID = 'com.alond.buildmesh';

/** The dev profile's bundle identifier. */
export const DEV_BUNDLE_ID = 'com.alond.buildmesh.dev';

/** How many log lines the bundle carries per log. */
const LOG_TAIL_LINES = 80;

// Argument parsing

function argValue(argv, name) {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`--${name} needs a value.`);
  }
  return value;
}

function hasFlag(argv, name) {
  return argv.includes(`--${name}`);
}

/**
 * The options this run uses.
 *
 * The port is resolved in this order: an explicit `--port`, then the port the
 * profile's own preference asks for (so the script follows the setting the
 * user actually made), then the profile's default.
 */
export function resolveOptions(argv, { profileDir, preferencePort } = {}) {
  const dev = hasFlag(argv, 'dev');
  const explicitPort = argValue(argv, 'port');
  const port = explicitPort
    ? Number(explicitPort)
    : preferencePort ?? (dev ? DEV_PORT : DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`--port must be a whole number between 1 and 65535 (got ${explicitPort}).`);
  }
  return {
    dev,
    port,
    seconds: Number(argValue(argv, 'seconds') ?? 5),
    outDir: argValue(argv, 'out') ?? join('.tmp', 'diag-capture'),
    profileDir: argValue(argv, 'profile') ?? profileDir,
  };
}

// The profile (where the logs live)

/**
 * The app-data profile directory for a bundle identifier.
 *
 * Mirrors what Tauri resolves: the roaming app-data folder on Windows, the
 * Application Support folder on macOS, the XDG data folder on Linux. The
 * dev profile has its own identifier, so the two do not share a log.
 */
export function profileDirFor(bundleId, env = process.env) {
  if (process.platform === 'win32') {
    const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, bundleId);
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', bundleId);
  }
  const xdg = env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdg, bundleId);
}

/**
 * The DevTools port the profile's own preference asks for, if any.
 *
 * A read of one field out of `preferences.json`; a missing or unreadable
 * file simply means "no preference", which is the default anyway.
 */
export async function readPreferencePort(profileDir) {
  if (!profileDir) return null;
  try {
    const raw = await readFile(join(profileDir, 'preferences.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const port = parsed?.diag_cdp_port;
    return typeof port === 'number' && Number.isInteger(port) ? port : null;
  } catch {
    return null;
  }
}

// The trace summary

/**
 * Turn raw trace events into complete (`X`) events with a duration.
 *
 * Chromium emits most events as complete events, but the begin/end pair is
 * still in the format, and a summary that silently dropped those would
 * under-report the very events it is looking for. Each begin/end pair on a
 * thread becomes one synthetic complete event.
 */
export function createCompleteEventCollector() {
  const complete = [];
  const open = new Map();
  return {
    push(event) {
      if (!event || typeof event.name !== 'string') return;
      if (event.ph === 'X' && typeof event.dur === 'number') {
        complete.push({
          name: event.name,
          cat: event.cat ?? '',
          ts: event.ts ?? 0,
          dur: event.dur,
          pid: event.pid ?? 0,
          tid: event.tid ?? 0,
        });
      } else if (event.ph === 'B' || event.ph === 'b') {
        const key = `${event.pid ?? 0}:${event.tid ?? 0}:${event.name}`;
        const stack = open.get(key) ?? [];
        stack.push(event.ts ?? 0);
        open.set(key, stack);
      } else if (event.ph === 'E' || event.ph === 'e') {
        const key = `${event.pid ?? 0}:${event.tid ?? 0}:${event.name}`;
        const stack = open.get(key);
        const start = stack?.pop();
        if (start !== undefined) {
          complete.push({
            name: event.name,
            cat: event.cat ?? '',
            ts: start,
            dur: Math.max(0, (event.ts ?? start) - start),
            pid: event.pid ?? 0,
            tid: event.tid ?? 0,
          });
        }
      }
    },
    finish() {
      return complete;
    },
  };
}

export function toCompleteEvents(events) {
  const collector = createCompleteEventCollector();
  for (const event of events ?? []) collector.push(event);
  return collector.finish();
}

/**
 * The self time of each event: its own duration minus the durations of the
 * events nested inside it.
 *
 * "Self time" is the compositor's own work rather than the work it waited
 * for. A summary of total durations would rank `Scheduler::BeginImplFrame`
 * above everything simply because it contains the frame's other steps — the
 * self-time summary is what names the step that actually burned the time.
 */
export function computeSelfTimes(completeEvents) {
  const byThread = new Map();
  for (const event of completeEvents) {
    const key = `${event.pid}:${event.tid}`;
    const list = byThread.get(key) ?? [];
    list.push(event);
    byThread.set(key, list);
  }

  const selfTimes = [];
  for (const list of byThread.values()) {
    const sorted = [...list].sort((a, b) => (a.ts - b.ts) || (b.dur - a.dur));
    const stack = [];
    for (const event of sorted) {
      while (
        stack.length > 0 &&
        event.ts >= stack[stack.length - 1].ts + stack[stack.length - 1].dur
      ) {
        stack.pop();
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        parent.childDur = (parent.childDur ?? 0) + event.dur;
      }
      stack.push(event);
    }
    for (const event of list) {
      selfTimes.push({
        ...event,
        selfDur: Math.max(0, event.dur - (event.childDur ?? 0)),
      });
    }
  }
  return selfTimes;
}

/**
 * The compositor self-time summary: one row per event name.
 *
 * Rows are sorted by self time, so the step that burned the most time is
 * first. `totalUs` is the inclusive duration and `selfUs` the exclusive
 * one; both are microseconds, the unit the trace itself uses.
 */
export function summariseCompleteEvents(completeEvents) {
  const rows = new Map();
  for (const event of computeSelfTimes(completeEvents)) {
    const row = rows.get(event.name) ?? {
      name: event.name,
      count: 0,
      totalUs: 0,
      selfUs: 0,
      categories: new Set(),
    };
    row.count += 1;
    row.totalUs += event.dur;
    row.selfUs += event.selfDur;
    for (const category of String(event.cat).split(',')) {
      const trimmed = category.trim();
      if (trimmed) row.categories.add(trimmed);
    }
    rows.set(event.name, row);
  }
  return [...rows.values()]
    .map(row => ({
      name: row.name,
      count: row.count,
      totalUs: row.totalUs,
      selfUs: row.selfUs,
      categories: [...row.categories].sort(),
    }))
    .sort((a, b) => b.selfUs - a.selfUs || b.totalUs - a.totalUs || a.name.localeCompare(b.name));
}

export function summariseTraceEvents(events) {
  return summariseCompleteEvents(toCompleteEvents(events));
}

/**
 * The names the issue's acceptance looks for, and whether the trace has them.
 *
 * The two compositor steps the acceptance names are the ones the DevTools
 * Performance panel hides behind a single `RunTask`; a capture that does not
 * contain them is a capture that missed the compositor.
 */
export const EXPECTED_COMPOSITOR_EVENTS = [
  'Scheduler::BeginImplFrame',
  'TileManager::PrepareTiles',
];

/**
 * The compositor events a summary is missing, if any.
 */
export function missingCompositorEvents(summary) {
  const names = new Set(summary.map(row => row.name));
  return EXPECTED_COMPOSITOR_EVENTS.filter(name => !names.has(name));
}

// The page probe

/**
 * Read what the page itself says about its own health.
 *
 * Run after the trace, so the measurement does not add a `requestAnimationFrame`
 * loop to the window the trace is recording. The frame gaps are measured
 * over a short window: a gap is the time between two animation frames, and a
 * long one is the visible symptom of a busy main thread.
 */
export async function readPageProbe(page, { frameWindowMs = 1000 } = {}) {
  return page.evaluate(async (windowMs) => {
    const root = document.documentElement;

    // --- frames -------------------------------------------------------
    const frameTimestamps = [];
    await new Promise((resolve) => {
      const started = performance.now();
      const tick = (now) => {
        frameTimestamps.push(now);
        if (now - started >= windowMs) {
          resolve();
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      // A window that is not foreground produces no frames at all; resolve on
      // a timer so the probe does not hang on a hidden window.
      setTimeout(resolve, windowMs + 500);
    });
    const gaps = [];
    for (let i = 1; i < frameTimestamps.length; i += 1) {
      gaps.push(frameTimestamps[i] - frameTimestamps[i - 1]);
    }
    const sorted = [...gaps].sort((a, b) => a - b);
    const percentile = (p) =>
      sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

    // --- heap ---------------------------------------------------------
    let heap = null;
    try {
      const memory = performance.memory;
      if (memory) {
        heap = {
          usedJsHeapBytes: memory.usedJSHeapSize ?? null,
          totalJsHeapBytes: memory.totalJSHeapSize ?? null,
          jsHeapSizeLimitBytes: memory.jsHeapSizeLimit ?? null,
        };
      }
    } catch {
      heap = null;
    }

    // --- animations ---------------------------------------------------
    const animations = document.getAnimations();
    const animationStates = {};
    for (const animation of animations) {
      const state = animation.playState ?? 'unknown';
      animationStates[state] = (animationStates[state] ?? 0) + 1;
    }

    // --- canvases -----------------------------------------------------
    const canvases = [...document.querySelectorAll('canvas')].map((canvas) => ({
      width: canvas.width,
      height: canvas.height,
      clientWidth: canvas.clientWidth,
      clientHeight: canvas.clientHeight,
      context: canvas.getContext ? 'readable' : 'unreadable',
    }));

    return {
      url: location.href,
      title: document.title,
      dom: {
        elements: document.getElementsByTagName('*').length,
        rootChildren: root ? root.children.length : 0,
      },
      animations: {
        count: animations.length,
        byPlayState: animationStates,
      },
      canvases: {
        count: canvases.length,
        items: canvases.slice(0, 20),
      },
      heap,
      frames: {
        sampled: frameTimestamps.length,
        windowMs,
        maxGapMs: gaps.length ? Number(Math.max(...gaps).toFixed(1)) : null,
        p95GapMs: percentile(0.95) != null ? Number(percentile(0.95).toFixed(1)) : null,
        medianGapMs: percentile(0.5) != null ? Number(percentile(0.5).toFixed(1)) : null,
        gapsOver50Ms: gaps.filter((gap) => gap > 50).length,
        gapsOver100Ms: gaps.filter((gap) => gap > 100).length,
      },
      idleGate: {
        attribute: root ? root.getAttribute('data-window-idle') : null,
        idle: Boolean(root && root.getAttribute('data-window-idle') === 'true'),
      },
      visibility: document.visibilityState,
      hasFocus: document.hasFocus(),
    };
  }, frameWindowMs);
}

// The logs

/**
 * The last lines of a log file that match a predicate.
 *
 * A missing log is not an error: a fresh profile has no `buildmesh.log` yet,
 * and the bundle says so rather than failing the capture.
 */
export async function readLogTail(path, predicate, limit = LOG_TAIL_LINES) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return [];
  }
  const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
  const matched = lines.filter(predicate);
  return matched.slice(-limit);
}

/**
 * The renderer (frontend) lines from `buildmesh.log`.
 *
 * The frontend log bridge forwards the WebView's `console.*` into the Rust
 * log under the `frontend` target, so a renderer line is one carrying that
 * target.
 */
export function readRendererLines(profileDir, limit = LOG_TAIL_LINES) {
  return readLogTail(
    join(profileDir, 'logs', 'buildmesh.log'),
    line => /\bfrontend:/.test(line),
    limit,
  );
}

/**
 * The DIAG lines from `diagnostics.log`.
 *
 * These are the resource sampler's own lines: memory, handles, threads, the
 * PTY queue, the DB reader pool. They are the other half of a slow-UI story
 * — the page probe says what the renderer is doing, the DIAG lines say what
 * the process is holding.
 */
export async function readDiagLines(profileDir, limit = LOG_TAIL_LINES) {
  const lines = await readLogTail(
    join(profileDir, 'logs', 'diagnostics.log'),
    line => /^(?:\d{4}-\d{2}-\d{2}T\S+ )?DIAG /.test(line),
    Infinity,
  );
  const tail = lines.slice(-limit);
  const { sessionLine } = buildStampFromDiagLines(lines);
  return sessionLine && !tail.includes(sessionLine) ? [sessionLine, ...tail] : tail;
}

export function buildStampFromDiagLines(diagLines) {
  for (let i = diagLines.length - 1; i >= 0; i -= 1) {
    const match = /\bDIAG (?:session_start|build_stamp) git_sha=(\S+)/.exec(diagLines[i]);
    if (match) {
      return {
        gitSha: match[1],
        sessionLine: diagLines[i],
      };
    }
  }
  return { gitSha: null, sessionLine: null };
}

export const TRACE_ARTIFACT_FORMAT = 'buildmesh-diag-trace';
export const TRACE_ARTIFACT_FORMAT_VERSION = 2;
export const TRACE_MANIFEST_FILE = 'trace-manifest.json';

export const DEFAULT_TRACE_ARTIFACT_LIMITS = {
  maxChunkBytes: 64 * 1024 * 1024,
  maxEventJsonBytes: 1024 * 1024,
  maxStringChars: 64 * 1024,
};

function traceChunkFileName(index) {
  return `trace-events-${String(index).padStart(6, '0')}.json`;
}

function emptyChunkMetrics() {
  return {
    eventsTruncated: 0,
    stringsTruncated: 0,
    stringCharsOmitted: 0,
    circularReferencesOmitted: 0,
    serializationFailures: 0,
  };
}

async function writeAll(handle, text, position) {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesWritten === 0) {
      throw new Error('trace artifact write made no progress');
    }
    offset += bytesWritten;
  }
}

function copyPrimitiveTraceFields(event, maxStringChars) {
  const copied = {};
  if (!event || typeof event !== 'object') return copied;
  for (const key of ['name', 'cat', 'ph', 'ts', 'dur', 'tts', 'pid', 'tid', 'id', 'scope']) {
    const value = event[key];
    if (typeof value === 'string' && value.length > maxStringChars) {
      copied[key] = `${value.slice(0, maxStringChars)}…[truncated ${value.length - maxStringChars} chars]`;
    } else if (['string', 'number', 'boolean'].includes(typeof value) || value === null) {
      copied[key] = value;
    }
  }
  return copied;
}

function truncatedTraceEvent(event, reason, details = {}, maxStringChars) {
  return {
    ...copyPrimitiveTraceFields(event, maxStringChars),
    args: {
      buildmeshDiagCapture: {
        truncated: true,
        reason,
        ...details,
      },
    },
  };
}

function serializedTruncatedTraceEvent(event, reason, details, limits) {
  const maxEventJsonBytes = limits.maxEventJsonBytes ?? DEFAULT_TRACE_ARTIFACT_LIMITS.maxEventJsonBytes;
  const maxStringChars = limits.maxStringChars ?? DEFAULT_TRACE_ARTIFACT_LIMITS.maxStringChars;
  const stringLimits = [
    Math.max(0, Math.min(maxStringChars, Math.floor(maxEventJsonBytes / 16))),
    32,
    0,
  ];
  for (const stringLimit of [...new Set(stringLimits)]) {
    const json = JSON.stringify(truncatedTraceEvent(event, reason, details, stringLimit));
    if (Buffer.byteLength(json, 'utf8') <= maxEventJsonBytes) return json;
  }
  return JSON.stringify({
    args: {
      buildmeshDiagCapture: {
        truncated: true,
        reason,
        primitiveFieldsOmitted: true,
      },
    },
  });
}

export function serializeTraceEvent(event, limits = {}) {
  const maxStringChars = limits.maxStringChars ?? DEFAULT_TRACE_ARTIFACT_LIMITS.maxStringChars;
  const maxEventJsonBytes = limits.maxEventJsonBytes ?? DEFAULT_TRACE_ARTIFACT_LIMITS.maxEventJsonBytes;
  const metrics = {
    stringsTruncated: 0,
    stringCharsOmitted: 0,
    circularReferencesOmitted: 0,
  };
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { json: null, outcome: 'dropped', dropReason: 'event is not an object', metrics };
  }

  const seen = new WeakSet();
  const replacer = (_key, value) => {
    if (typeof value === 'string' && value.length > maxStringChars) {
      metrics.stringsTruncated += 1;
      metrics.stringCharsOmitted += value.length - maxStringChars;
      return `${value.slice(0, maxStringChars)}…[truncated ${value.length - maxStringChars} chars]`;
    }
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (value && typeof value === 'object') {
      if (seen.has(value)) {
        metrics.circularReferencesOmitted += 1;
        return '[circular reference omitted]';
      }
      seen.add(value);
    }
    return value;
  };

  let json;
  let serializationError = null;
  try {
    json = JSON.stringify(event, replacer);
  } catch (error) {
    serializationError = error instanceof Error ? error.message : String(error);
  }

  if (typeof json !== 'string') {
    const placeholderJson = serializedTruncatedTraceEvent(event, 'serialization-failure', {
      error: serializationError ?? 'the event did not serialize to a JSON string',
      ...metrics,
    }, limits);
    return {
      json: placeholderJson,
      outcome: 'truncated',
      truncationReason: 'serialization-failure',
      metrics: { ...metrics, serializationFailures: 1 },
    };
  }

  const jsonBytes = Buffer.byteLength(json, 'utf8');
  const wasBounded = metrics.stringsTruncated > 0 || metrics.circularReferencesOmitted > 0;
  if (jsonBytes <= maxEventJsonBytes) {
    return {
      json,
      outcome: wasBounded ? 'truncated' : 'written',
      truncationReason: wasBounded ? 'event-content-limit' : null,
      metrics: { ...metrics, serializationFailures: 0 },
    };
  }

  const placeholderJson = serializedTruncatedTraceEvent(event, 'event-json-limit', {
    originalJsonBytes: jsonBytes,
    maxEventJsonBytes,
    ...metrics,
  }, limits);
  return {
    json: placeholderJson,
    outcome: 'truncated',
    truncationReason: 'event-json-limit',
    metrics: { ...metrics, serializationFailures: 0 },
  };
}

class TraceArtifactWriter {
  constructor({ directory, metadata = {}, limits = {} }) {
    this.directory = directory;
    this.metadata = metadata;
    this.limits = { ...DEFAULT_TRACE_ARTIFACT_LIMITS, ...limits };
    this.queue = Promise.resolve();
    this.writeError = null;
    this.chunkIndex = 0;
    this.chunkHandle = null;
    this.chunkPartPath = null;
    this.chunkEvents = 0;
    this.chunkBytes = 0;
    this.chunkFirstSequence = null;
    this.chunkLastSequence = null;
    this.chunkMetrics = emptyChunkMetrics();
    this.chunks = [];
    this.nextSequence = 0;
    this.finalized = false;
    this.totals = {
      dataBatches: 0,
      eventsReceived: 0,
      eventsWritten: 0,
      eventsTruncated: 0,
      eventsDropped: 0,
      stringsTruncated: 0,
      stringCharsOmitted: 0,
      circularReferencesOmitted: 0,
      serializationFailures: 0,
      bytesWritten: 0,
    };
  }

  async open() {
    await mkdir(this.directory, { recursive: true });
    await this.writeManifest(this.buildManifest({
      partial: true,
      partialReason: 'capture in progress',
      endedAt: null,
    }));
  }

  appendEvents(events) {
    const batch = Array.from(events ?? []);
    this.totals.dataBatches += 1;
    this.totals.eventsReceived += batch.length;
    const firstSequence = this.nextSequence;
    this.nextSequence += batch.length;
    const written = this.queue.then(() => this.writeBatch(batch, firstSequence));
    this.queue = written.catch(() => {});
    return written;
  }

  async writeBatch(batch, firstSequence) {
    if (this.writeError) {
      this.totals.eventsDropped += batch.length;
      throw this.writeError;
    }
    for (const [index, event] of batch.entries()) {
      const item = {
        sequence: firstSequence + index,
        ...serializeTraceEvent(event, this.limits),
      };
      if (item.outcome === 'dropped' || typeof item.json !== 'string') {
        this.totals.eventsDropped += 1;
        continue;
      }
      try {
        await this.writeEventJson(item.json, item.sequence);
      } catch (error) {
        this.totals.eventsDropped += batch.length - index;
        this.writeError = error;
        throw error;
      }
      const metrics = item.metrics ?? {};
      if (item.outcome === 'truncated') this.chunkMetrics.eventsTruncated += 1;
      this.chunkMetrics.stringsTruncated += metrics.stringsTruncated ?? 0;
      this.chunkMetrics.stringCharsOmitted += metrics.stringCharsOmitted ?? 0;
      this.chunkMetrics.circularReferencesOmitted += metrics.circularReferencesOmitted ?? 0;
      this.chunkMetrics.serializationFailures += metrics.serializationFailures ?? 0;
    }
  }

  async writeEventJson(json, sequence) {
    const eventBytes = Buffer.byteLength(json, 'utf8');
    if (
      this.chunkHandle &&
      this.chunkEvents > 0 &&
      this.chunkBytes + eventBytes + 5 > this.limits.maxChunkBytes
    ) {
      await this.closeChunk();
    }
    if (!this.chunkHandle) {
      await this.openChunk();
    }
    const prefix = this.chunkEvents === 0 ? '' : ',\n';
    const payload = `${prefix}${json}`;
    const bytesBefore = this.chunkBytes;
    try {
      await writeAll(this.chunkHandle, payload, bytesBefore);
    } catch (error) {
      try {
        await this.chunkHandle.truncate(bytesBefore);
      } catch {
        await this.discardOpenChunk();
      }
      throw error;
    }
    this.chunkBytes += Buffer.byteLength(payload, 'utf8');
    this.chunkEvents += 1;
    this.chunkFirstSequence ??= sequence;
    this.chunkLastSequence = sequence;
  }

  async openChunk() {
    this.chunkIndex += 1;
    const finalPath = join(this.directory, traceChunkFileName(this.chunkIndex));
    this.chunkPartPath = `${finalPath}.part`;
    this.chunkHandle = await open(this.chunkPartPath, 'w');
    const prefix = '[\n';
    try {
      await writeAll(this.chunkHandle, prefix, 0);
    } catch (error) {
      await this.discardOpenChunk();
      throw error;
    }
    this.resetOpenChunk();
    this.chunkBytes = Buffer.byteLength(prefix, 'utf8');
  }

  resetOpenChunk() {
    this.chunkBytes = 0;
    this.chunkEvents = 0;
    this.chunkFirstSequence = null;
    this.chunkLastSequence = null;
    this.chunkMetrics = emptyChunkMetrics();
  }

  async discardOpenChunk() {
    const handle = this.chunkHandle;
    const partPath = this.chunkPartPath;
    const eventsInChunk = this.chunkEvents;
    this.chunkHandle = null;
    this.chunkPartPath = null;
    this.resetOpenChunk();
    if (handle) await handle.close().catch(() => {});
    if (partPath) await unlink(partPath).catch(() => {});
    this.totals.eventsDropped += eventsInChunk;
  }

  async closeChunk() {
    if (!this.chunkHandle) return;
    const handle = this.chunkHandle;
    const partPath = this.chunkPartPath;
    const eventsInChunk = this.chunkEvents;
    const firstSequence = this.chunkFirstSequence;
    const lastSequence = this.chunkLastSequence;
    const chunkMetrics = { ...this.chunkMetrics };
    let bytes = this.chunkBytes;
    const suffix = '\n]\n';
    try {
      await writeAll(handle, suffix, bytes);
      bytes += Buffer.byteLength(suffix, 'utf8');
      await handle.close();
      this.chunkHandle = null;
      const finalName = traceChunkFileName(this.chunkIndex);
      const finalPath = join(this.directory, finalName);
      await rename(partPath, finalPath);
      this.chunkPartPath = null;
      this.chunks.push({
        file: finalName,
        events: eventsInChunk,
        bytes,
        firstSequence,
        lastSequence,
      });
      this.totals.bytesWritten += bytes;
      this.totals.eventsWritten += eventsInChunk;
      this.totals.eventsTruncated += chunkMetrics.eventsTruncated;
      this.totals.stringsTruncated += chunkMetrics.stringsTruncated;
      this.totals.stringCharsOmitted += chunkMetrics.stringCharsOmitted;
      this.totals.circularReferencesOmitted += chunkMetrics.circularReferencesOmitted;
      this.totals.serializationFailures += chunkMetrics.serializationFailures;
      this.resetOpenChunk();
    } catch (error) {
      await this.discardOpenChunk();
      throw error;
    }
  }

  buildManifest({ endedAt = null, partial, partialReason = null, errors = [], processes = null }) {
    return {
      format: TRACE_ARTIFACT_FORMAT,
      formatVersion: TRACE_ARTIFACT_FORMAT_VERSION,
      partial,
      partialReason,
      capture: {
        ...(this.metadata.capture ?? {}),
        endedAt,
      },
      processes: processes ?? this.metadata.processes ?? {},
      storage: {
        encoding: 'json-array-chunks',
        eventFilePattern: 'trace-events-*.json',
        chunking: 'each file is a complete JSON array; rotate at maxChunkBytes',
        limits: { ...this.limits },
        chunks: this.chunks.map(chunk => ({ ...chunk })),
        totals: { ...this.totals },
      },
      errors: [...errors],
    };
  }

  async writeManifest(manifest) {
    const finalPath = join(this.directory, TRACE_MANIFEST_FILE);
    const partPath = `${finalPath}.part`;
    await writeFile(partPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await rename(partPath, finalPath);
  }

  async finalize({ endedAt = new Date().toISOString(), partial = false, partialReason = null, errors = [], processes = null } = {}) {
    if (this.finalized) {
      throw new Error('trace artifact has already been finalized');
    }
    await this.queue;
    const finalErrors = [...errors];
    const reasons = partialReason ? [partialReason] : [];
    if (this.writeError) {
      const message = errorMessage(this.writeError);
      finalErrors.push({ stage: 'artifact-write', message });
      reasons.push(`artifact-write: ${message}`);
    }
    try {
      await this.closeChunk();
    } catch (error) {
      const message = errorMessage(error);
      finalErrors.push({ stage: 'artifact-close', message });
      reasons.push(`artifact-close: ${message}`);
    }
    const isPartial = partial || finalErrors.length > errors.length;
    const manifest = this.buildManifest({
      endedAt,
      partial: isPartial,
      partialReason: reasons.join('; ') || null,
      errors: finalErrors,
      processes,
    });
    await this.writeManifest(manifest);
    this.finalized = true;
    return manifest;
  }
}

export async function createTraceArtifactWriter({ directory, metadata = {}, limits = {} }) {
  const writer = new TraceArtifactWriter({ directory, metadata, limits });
  await writer.open();
  return writer;
}

export async function readTraceArtifactManifest(directory) {
  const raw = await readFile(join(directory, TRACE_MANIFEST_FILE), 'utf8');
  const manifest = JSON.parse(raw);
  if (manifest.format !== TRACE_ARTIFACT_FORMAT || manifest.formatVersion !== TRACE_ARTIFACT_FORMAT_VERSION) {
    const version = `${manifest.format ?? 'unknown'}/${manifest.formatVersion ?? 'unknown'}`;
    throw new Error(
      `Unsupported diagnostic trace artifact version ${version}; ` +
        `this reader supports ${TRACE_ARTIFACT_FORMAT}/${TRACE_ARTIFACT_FORMAT_VERSION}.`,
    );
  }
  return manifest;
}

export async function streamTraceArtifactEvents(directory, onEvent) {
  const manifest = await readTraceArtifactManifest(directory);
  for (const chunk of manifest.storage?.chunks ?? []) {
    const raw = await readFile(join(directory, chunk.file), 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Trace chunk ${chunk.file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`Trace chunk ${chunk.file} does not contain a JSON array.`);
    }
    for (const event of parsed) await onEvent(event);
  }
  return manifest;
}

export async function readTraceArtifact(directory) {
  const events = [];
  const manifest = await streamTraceArtifactEvents(directory, event => {
    events.push(event);
  });
  return { manifest, events };
}

// The capture

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Attach to the running window over CDP and record a trace.
 *
 * The trace is recorded with `ReportEvents` so the events arrive as they
 * happen rather than in one dump at the end — the capture has to survive a
 * window that is already struggling.
 */
export async function captureTrace(page, seconds, { writeEvents, completionTimeoutMs = 5000 } = {}) {
  const collector = createCompleteEventCollector();
  let writeChain = Promise.resolve();
  let writeFailure = null;
  let failure = null;
  let client = null;

  try {
    client = await page.context().newCDPSession(page);
    client.on('Tracing.dataCollected', ({ value }) => {
      const batch = Array.from(value ?? []);
      for (const event of batch) collector.push(event);
      if (writeEvents) {
        writeChain = writeChain
          .then(() => writeEvents(batch))
          .catch((error) => {
            writeFailure ??= error instanceof Error ? error : new Error(String(error));
          });
      }
    });
    const complete = new Promise((resolve) => client.on('Tracing.tracingComplete', resolve));

    await client.send('Tracing.start', {
      categories: TRACE_CATEGORIES.join(','),
      transferMode: 'ReportEvents',
      options: 'sampling-frequency=10000',
    });
    await sleep(seconds * 1000);
    await client.send('Tracing.end');
    let timeoutId;
    try {
      await Promise.race([
        complete,
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error('timed out waiting for Tracing.tracingComplete')),
            completionTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }

  await writeChain;
  failure ??= writeFailure;
  if (client) await client.detach().catch(() => {});

  return { events: collector.finish(), failure };
}

/**
 * The page to capture.
 *
 * The dev profile serves the app from Vite (`http://localhost:1420`) and a
 * shipped build serves it from `http://tauri.localhost`, so both are
 * recognised; anything else is only used when it is the only page there is.
 */
export function pickPage(pages) {
  const known = pages.find(page => /tauri\.localhost/.test(page.url())) ??
    pages.find(page => /localhost:1420/.test(page.url()));
  return known ?? pages[0] ?? null;
}

/**
 * The bundle's folder name: a timestamp that sorts chronologically and says
 * what it is.
 */
export function bundleName(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `diag-capture-${stamp}`;
}

/**
 * The human-readable bundle report.
 */
export function renderBundleMarkdown({ summary, probe, stamp, options, missing, artifact }) {
  const rows = summary
    .slice(0, 25)
    .map(
      row =>
        `| \`${row.name}\` | ${row.count} | ${(row.totalUs / 1000).toFixed(1)} | ${(row.selfUs / 1000).toFixed(1)} |`,
    )
    .join('\n');

  const totals = artifact?.storage?.totals ?? {};
  const chunkCount = artifact?.storage?.chunks?.length ?? 0;
  const artifactRows = [
    ['Trace format', artifact ? `${artifact.format} v${artifact.formatVersion}` : 'n/a'],
    ['Trace chunks', chunkCount],
    ['Events written', totals.eventsWritten ?? 'n/a'],
    ['Events truncated', totals.eventsTruncated ?? 'n/a'],
    ['Events dropped', totals.eventsDropped ?? 'n/a'],
    ['Partial capture', artifact?.partial ? `yes — ${artifact.partialReason ?? 'unknown'}` : 'no'],
  ]
    .map(([name, value]) => `| ${name} | ${value} |`)
    .join('\n');

  const probeRows = [
    ['DOM elements', probe?.dom?.elements ?? 'n/a'],
    ['Animations', probe?.animations?.count ?? 'n/a'],
    ['Canvases', probe?.canvases?.count ?? 'n/a'],
    [
      'JS heap (used)',
      probe?.heap?.usedJsHeapBytes != null
        ? `${(probe.heap.usedJsHeapBytes / (1024 * 1024)).toFixed(1)} MiB`
        : 'n/a',
    ],
    ['Max frame gap', probe?.frames?.maxGapMs != null ? `${probe.frames.maxGapMs} ms` : 'n/a'],
    ['Frames over 50 ms', probe?.frames?.gapsOver50Ms ?? 'n/a'],
    [
      'Idle gate',
      probe?.idleGate?.idle
        ? 'idle (animations paused)'
        : probe?.idleGate?.attribute ?? 'not idle',
    ],
    ['Visibility', probe?.visibility ?? 'n/a'],
  ]
    .map(([name, value]) => `| ${name} | ${value} |`)
    .join('\n');

  return `# Buildmesh diagnostic capture

Captured at ${new Date().toISOString()}.

| | |
|---|---|
| DevTools port | ${options.port} (127.0.0.1) |
| Profile | \`${options.profileDir}\` |
| Trace window | ${options.seconds} s |
| Build stamp | \`${stamp.gitSha ?? 'unknown'}\` |
| Missing compositor events | ${missing.length === 0 ? 'none' : missing.join(', ')} |

## Trace artifact

| | |
|---|---|
${artifactRows}

## Compositor self time (top 25 by self time)

| Event | Count | Total (ms) | Self (ms) |
|---|---:|---:|---:|
${rows}

## Page probe

| | |
|---|---|
${probeRows}

## What to do with this

Hand the whole folder over. The raw trace is chunked into the
\`trace-events-*.json\` files named by \`trace-manifest.json\`; each chunk is a
complete JSON array, and the manifest records the capture window, versions,
categories, truncation/drop accounting, and whether the capture is partial.
There is no legacy single-file \`trace.json\` array in this format; readers
that cannot consume format v2 must reject it explicitly.
\`renderer.log\` and \`diag.log\` are the tails of the app's own logs, so the
page-level story and the process-level story sit next to each other.
`;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function captureProcessVersions(browser, gitSha = null) {
  let browserProduct = null;
  let browserVersion = null;
  try {
    browserProduct = browser.browserType().name();
  } catch {
    browserProduct = null;
  }
  try {
    browserVersion = browser.version();
  } catch {
    browserVersion = null;
  }
  return {
    captureTool: {
      runtime: 'node',
      version: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    browser: {
      product: browserProduct,
      version: browserVersion,
    },
    buildmesh: { gitSha },
  };
}

// Entry point

async function main() {
  const argv = process.argv.slice(2);
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const dev = hasFlag(argv, 'dev');
  const bundleId = dev ? DEV_BUNDLE_ID : STABLE_BUNDLE_ID;
  const profileDir = profileDirFor(bundleId);
  const preferencePort = await readPreferencePort(profileDir);
  const options = resolveOptions(argv, { profileDir, preferencePort });
  options.profileDir = options.profileDir ?? profileDir;

  console.log(`diag:capture — attaching to 127.0.0.1:${options.port} (${bundleId})`);

  const { chromium } = await import('playwright');
  let browser;
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${options.port}`);
  } catch (error) {
    console.error(
      `\nNo DevTools port answered on 127.0.0.1:${options.port}.\n` +
        'The port is opened when the hub window is created, so it has to be on\n' +
        'before the launch: set it in Settings → General → Diagnostics (or set\n' +
        `BUILDMESH_DIAG_CDP_PORT=${options.port} for a debug/dev-tools build) and\n` +
        'restart Buildmesh.\n\n' +
        `Underlying error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    return;
  }

  try {
    const pages = browser.contexts().flatMap(context => context.pages());
    const page = pickPage(pages);
    if (!page) {
      throw new Error(`No page found over CDP on port ${options.port}.`);
    }
    console.log(`diag:capture — recording ${options.seconds}s trace on ${page.url()}`);

    const startedAt = new Date().toISOString();
    const outRoot = resolve(repoRoot, options.outDir);
    const bundleDir = join(outRoot, bundleName());
    const artifactWriter = await createTraceArtifactWriter({
      directory: bundleDir,
      metadata: {
        capture: {
          startedAt,
          secondsRequested: options.seconds,
          traceCategories: TRACE_CATEGORIES,
          port: options.port,
          profileDir: options.profileDir,
          pageUrl: page.url(),
        },
        processes: captureProcessVersions(browser),
      },
    });

    const errors = [];
    const capture = await captureTrace(page, options.seconds, {
      writeEvents: batch => artifactWriter.appendEvents(batch),
    });
    if (capture.failure) {
      errors.push({ stage: 'capture', message: capture.failure.message });
    }
    const endedAt = new Date().toISOString();

    let probe = null;
    if (!capture.failure) {
      try {
        probe = await readPageProbe(page);
      } catch (error) {
        errors.push({ stage: 'page-probe', message: errorMessage(error) });
      }
    }

    const diagLines = await readDiagLines(options.profileDir);
    const rendererLines = await readRendererLines(options.profileDir);
    const stamp = buildStampFromDiagLines(diagLines);
    const processes = captureProcessVersions(browser, stamp.gitSha);
    const partialReason = errors.map(error => `${error.stage}: ${error.message}`).join('; ') || null;
    const artifact = await artifactWriter.finalize({
      endedAt,
      partial: errors.length > 0,
      partialReason,
      errors,
      processes,
    });

    const summary = summariseCompleteEvents(capture.events);
    const missing = missingCompositorEvents(summary);
    const payload = {
      capturedAt: startedAt,
      captureEndedAt: endedAt,
      port: options.port,
      profileDir: options.profileDir,
      seconds: options.seconds,
      buildStamp: stamp,
      processVersions: processes,
      missingCompositorEvents: missing,
      compositorSummary: summary,
      pageProbe: probe,
      traceArtifact: artifact,
    };

    await writeFile(join(bundleDir, 'summary.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await writeFile(
      join(bundleDir, 'README.md'),
      renderBundleMarkdown({ summary, probe, stamp, options, missing, artifact }),
      'utf8',
    );
    await writeFile(join(bundleDir, 'renderer.log'), `${rendererLines.join('\n')}\n`, 'utf8');
    await writeFile(join(bundleDir, 'diag.log'), `${diagLines.join('\n')}\n`, 'utf8');

    console.log(`diag:capture — bundle written to ${bundleDir}`);
    console.log(
      `diag:capture — trace events: ${artifact.storage.totals.eventsWritten} written, ` +
        `${artifact.storage.totals.eventsTruncated} truncated, ` +
        `${artifact.storage.totals.eventsDropped} dropped across ${artifact.storage.chunks.length} chunk(s).`,
    );
    console.log(
      `diag:capture — compositor events: ${summary.length} distinct; ` +
        (missing.length === 0
          ? 'the expected compositor steps are present.'
          : `MISSING: ${missing.join(', ')}`),
    );
    console.log(`diag:capture — build stamp: ${stamp.gitSha ?? 'unknown'}`);
    if (artifact.partial) {
      console.error(`diag:capture — partial capture preserved in the bundle: ${artifact.partialReason}`);
      process.exitCode = 1;
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
