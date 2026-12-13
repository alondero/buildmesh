const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export const defaults = {
  rendererInputP90Ms: 50,
  rendererSustainedSeconds: 600,
  rendererGapSeconds: 30,
  poolCheckoutsPerSecond: 200,
  poolSustainedSeconds: 600,
  logBytesPerMinute: 1_000_000,
  logRepeatsPerHour: 1000,
  syncFailures: 10,
  gitTimeoutsPerWindow: 5,
  gitTimeoutWindowSeconds: 300,
  stalledRunHours: 24,
  pendingCapacityHours: 1,
  diagGapSeconds: 30,
};

const native = 'src-tauri/src/diagnostics/mod.rs';
const renderer = 'src/lib/diagnostics/rendererHealth.ts';
const admission = 'src-tauri/src/services/circuit_worker/admission.rs';
const sync = 'src-tauri/src/services/pool_worker.rs';

export function parseTime(timestamp) {
  if (typeof timestamp !== 'string') return NaN;
  const utc = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(timestamp);
  return Date.parse(utc ? `${timestamp.replace(' ', 'T')}Z` : timestamp);
}

export const formatTime = time => new Date(time).toISOString();

function evidence(point) {
  return `${point.source}: ${point.line.slice(0, 480).trimEnd()}`;
}

function finding(id, priority, title, measured, threshold, unit, first, last, startingPoint, points = [first, last]) {
  return {
    id, priority, title, measured, threshold, unit,
    firstSeen: formatTime(first.time), lastSeen: formatTime(last.time), startingPoint,
    evidence: [...new Set(points.map(evidence))],
  };
}

function numberField(block, key, delimiter = ' ') {
  if (!block) return NaN;
  const index = block.startsWith(key) ? 0 : block.indexOf(delimiter + key) + 1;
  if (index === 0 && !block.startsWith(key)) return NaN;
  const start = index + key.length;
  const end = block.indexOf(delimiter, start);
  const value = block.slice(start, end === -1 ? undefined : end);
  return /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
}

function blockField(line, key) {
  const index = line.indexOf(` ${key}=`);
  if (index === -1) return undefined;
  const start = index + key.length + 2;
  const end = line.indexOf(' ', start);
  return line.slice(start, end === -1 ? undefined : end);
}

class TimeWindow {
  constructor(width) {
    this.width = width;
    this.items = [];
    this.head = 0;
    this.end = -Infinity;
    this.total = 0;
  }

  add(point, weight) {
    this.end = Math.max(this.end, point.time);
    const cutoff = this.end - this.width;
    if (point.time <= cutoff) return false;
    while (this.head < this.items.length && this.items[this.head].point.time <= cutoff) {
      const expired = this.items[this.head++];
      this.total -= expired.weight;
    }
    if (this.head >= 4096 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    let index = this.items.length;
    while (index > this.head && this.items[index - 1].point.time > point.time) index--;
    if (index === this.items.length) this.items.push({ point, weight });
    else this.items.splice(index, 0, { point, weight });
    this.total += weight;
    return true;
  }

  get first() {
    return this.items[this.head].point;
  }

  get last() {
    return this.items.at(-1).point;
  }
}

function sustained(threshold, seconds, record) {
  let first;
  let peak;
  let last;
  let measured;
  const flush = () => {
    if (first && last.time - first.time > seconds * SECOND) {
      record(measured, first, last, [first, peak, last], {
        durationSeconds: (last.time - first.time) / SECOND,
        durationThresholdSeconds: seconds,
      });
    }
    first = peak = last = undefined;
  };
  return {
    observe(value, point, start = point) {
      if (!(value > threshold)) {
        flush();
        return;
      }
      if (!first) {
        first = start;
        measured = 0;
      }
      if (value > measured) {
        measured = value;
        peak = point;
      }
      last = point;
    },
    flush,
  };
}

function syncFailure(message) {
  const match = /^pool_worker: background sync for mesh (\d+) (.+)$/.exec(message);
  if (!match) return null;
  const [, mesh, detail] = match;
  const retry = /^failed \(retry in \d+s\): (.+)$/.exec(detail);
  const permanent = /^(?:failed permanently|still failing \(attempt \d+\)): (.+); retrying in \d+s$/.exec(detail);
  if (!retry && !permanent) return null;
  const raw = retry?.[1] ?? permanent[1];
  const reason = /^FetchFailed\("(.*)"\)$/.exec(raw)?.[1] ?? raw;
  return { mesh, reason };
}

export function collectLogAnomalies({ since, now, thresholds: t }, pendingRuns) {
  const anomalies = new Map();
  const admissions = new Map();
  const syncGroups = new Map();
  const rendererSamples = [];
  const messages = new Map();
  const growth = new TimeWindow(MINUTE);
  let nextSweep = -Infinity;
  let lastMessage;
  let growthPeak;
  let timeoutBurst = new TimeWindow(t.gitTimeoutWindowSeconds * SECOND);
  let lastNative;
  let lastAppActivity;
  let lastMainTime;
  let session;
  let gapSeconds = t.diagGapSeconds;

  function save(item, key = item.id) {
    const previous = anomalies.get(key);
    if (!previous || item.measured > previous.measured
      || (item.measured === previous.measured && item.durationSeconds > previous.durationSeconds)) {
      anomalies.set(key, item);
    }
  }

  const poolRate = sustained(t.poolCheckoutsPerSecond, t.poolSustainedSeconds, (value, first, last, points, duration) => {
    save({
      ...finding('pool-checkouts', 6, 'Database reader pool checkout rate', value,
        t.poolCheckoutsPerSecond, 'checkouts/s', first, last, 'src-tauri/src/db/ and Circuit worker wake sources', points),
      ...duration,
    });
  });
  const inputDelay = sustained(t.rendererInputP90Ms, t.rendererSustainedSeconds, (value, first, last, points, duration) => {
    save({
      ...finding('renderer-keyboard-delay', 1, 'Renderer keystroke input delay p90', value,
        t.rendererInputP90Ms, 'ms', first, last, renderer, points),
      ...duration,
    });
  });

  function collectEvent(id, title, point, startingPoint, priority) {
    if (point.time < since) return;
    const previous = anomalies.get(id);
    if (previous) {
      previous.measured++;
      const observedAt = formatTime(point.time);
      if (observedAt < previous.firstSeen) {
        previous.firstSeen = observedAt;
        previous.evidence = [...new Set([evidence(point), previous.evidence.at(-1)])];
      }
      if (observedAt >= previous.lastSeen) {
        previous.lastSeen = observedAt;
        previous.evidence = [...new Set([previous.evidence[0], evidence(point)])];
      }
    } else {
      anomalies.set(id, finding(id, priority, title, 1, 0, 'records', point, point, startingPoint));
    }
  }

  function reportGap(first, last) {
    const elapsed = (last.time - first.time) / SECOND;
    if (first.time >= since && elapsed > gapSeconds) {
      save(finding('diag-gap', 8, 'Native DIAG sampling gap', elapsed, gapSeconds, 'seconds', first, last, native));
    }
  }

  function observeNative(point, body) {
    if (body.startsWith('DIAG session_start ')) {
      if (session || lastNative) collectEvent('diag-restart', 'Native DIAG session restarts', point, native, 8);
      session = point;
      lastNative = undefined;
      const cadence = numberField(body, 'interval_ms=');
      gapSeconds = Math.max(t.diagGapSeconds, 3 * (cadence || 0) / SECOND);
      poolRate.flush();
      timeoutBurst = new TimeWindow(t.gitTimeoutWindowSeconds * SECOND);
      return;
    }
    const uptime = numberField(body, 'uptime_s=');
    if (!Number.isFinite(uptime)) return;
    point.uptime = uptime;
    point.checkouts = numberField(blockField(body, 'db_pool'), 'checkouts:', '/');
    point.timeouts = numberField(body, 'git_timeouts=');
    const previous = lastNative;
    if (previous && previous.time >= point.time) return;
    lastNative = point;
    const elapsed = previous && (point.time - previous.time) / SECOND;
    const restarted = previous && point.uptime < previous.uptime;
    if (restarted) {
      collectEvent('diag-restart', 'Native DIAG session restarts', point, native, 8);
      session = point;
    } else if (previous) reportGap(previous, point);
    if (!previous && session) reportGap(session, point);
    if (!previous || restarted || elapsed > gapSeconds || previous.time < since) {
      poolRate.flush();
      timeoutBurst = new TimeWindow(t.gitTimeoutWindowSeconds * SECOND);
      return;
    }
    poolRate.observe((point.checkouts - previous.checkouts) / elapsed, point, previous);
    const delta = point.timeouts - previous.timeouts;
    if (delta < 0) timeoutBurst = new TimeWindow(t.gitTimeoutWindowSeconds * SECOND);
    if (delta > 0) {
      timeoutBurst.add(point, delta);
      if (timeoutBurst.total > t.gitTimeoutsPerWindow) {
        save(finding('git-timeouts', 7, 'Git subprocess timeout burst', timeoutBurst.total,
          t.gitTimeoutsPerWindow, `timeouts/${t.gitTimeoutWindowSeconds}s`, timeoutBurst.first, point, native));
      }
    }
  }

  function saveRepeat(body, group) {
    if (group.best <= t.logRepeatsPerHour) return;
    save(finding('log-repeats', 4, `Repeated log message · ${group.message.slice(0, 140)}`,
      group.best, t.logRepeatsPerHour, 'repeats/hour', { time: group.peakStart }, group.peakLast,
      group.hold ? admission : group.target ?? 'Buildmesh tracing', [group.example, group.peakLast]), `repeat:${body}`);
  }

  function getMessage(body, point) {
    if (point.time >= nextSweep) {
      nextSweep = point.time + 10 * MINUTE;
      for (const [key, group] of messages) {
        if (group.latest.time <= point.time - HOUR) {
          saveRepeat(key, group);
          messages.delete(key);
          if (group === lastMessage) lastMessage = undefined;
        }
      }
    }
    if (body === lastMessage?.body) return lastMessage;
    let group = messages.get(body);
    if (!group) {
      const header = /^\s*(?:TRACE|DEBUG|INFO|WARN|ERROR)\s+(\S+): /.exec(body);
      const message = header ? body.slice(header[0].length) : body;
      group = {
        body, message, target: header?.[1], times: [], head: 0, best: 0, example: point,
        hold: /^circuits: mesh (\d+) held (?:—|-) \d+ active run\(s\) >= \d+ capacity, run (\d+) stays pending$/.exec(message),
        failure: message.startsWith('pool_worker: background sync for mesh ') && syncFailure(message),
        processFailed: /\b(?:WebView2?\s+)?ProcessFailed\b/i.test(message),
        uiHang: /\b(?:UI[ _]hang|renderer[ _]hang)\b/i.test(message),
      };
      messages.set(body, group);
    }
    lastMessage = group;
    return group;
  }

  function countRepeat(group, point) {
    if (!group.latest || point.time >= group.latest.time) group.latest = point;
    const cutoff = group.latest.time - HOUR;
    if (point.time <= cutoff) return;
    while (group.head < group.times.length && group.times[group.head] <= cutoff) group.head++;
    if (group.head >= 4096 && group.head * 2 >= group.times.length) {
      group.times = group.times.slice(group.head);
      group.head = 0;
    }
    let index = group.times.length;
    while (index > group.head && group.times[index - 1] > point.time) index--;
    if (index === group.times.length) group.times.push(point.time);
    else group.times.splice(index, 0, point.time);
    const count = group.times.length - group.head;
    if (count > t.logRepeatsPerHour && count > group.best) {
      group.best = count;
      group.peakStart = group.times[group.head];
      group.peakLast = group.latest;
    }
  }

  function observeGrowth(point, newline) {
    if (!growth.add(point, Buffer.byteLength(point.line, 'utf8') + Number(newline))) return;
    if (growth.total > t.logBytesPerMinute && growth.total > (growthPeak?.value ?? 0)) {
      growthPeak = { value: growth.total, first: growth.first, last: growth.last };
    }
  }

  function observeMain(point, body, newline) {
    const group = getMessage(body, point);
    const { message, target, hold, failure } = group;
    point.target = target;
    if (!lastAppActivity || point.time >= lastAppActivity.time) lastAppActivity = point;
    if (target === 'frontend' && message.startsWith('RENDER_DIAG ')) {
      rendererSamples.push({ ...point, health: message });
    }
    observeGrowth(point, newline);

    if (hold) {
      const id = Number(hold[2]);
      const pending = pendingRuns.get(id);
      const firstHold = admissions.get(id);
      if (pending && Number(hold[1]) === pending.mesh_id && point.time >= pending.since
        && (!firstHold || point.time < firstHold.time)) {
        admissions.set(id, point);
      }
    }
    countRepeat(group, point);
    if (failure) {
      const key = `${failure.mesh}\0${failure.reason}`;
      const group = syncGroups.get(key) ?? { ...failure, count: 0, first: point, last: point };
      group.count++;
      if (point.time < group.first.time) group.first = point;
      if (point.time >= group.last.time) group.last = point;
      syncGroups.set(key, group);
    }
    if (group.processFailed) {
      collectEvent('webview-process-failed', 'WebView ProcessFailed', point, renderer, 1);
    }
    if (group.uiHang) {
      collectEvent('ui-hang', 'UI hang records', point, renderer, 1);
    }
    if (target === 'frontend' && (message.startsWith('[renderer-recovery] compositor-style input lag persisted')
      || message.startsWith('[renderer-recovery] compositor load persisted'))) {
      collectEvent('renderer-recovery', 'Renderer visibility recovery triggered', point,
        'src/lib/diagnostics/rendererRecovery.ts', 1);
    }
  }

  function readLine(line, newline, source) {
    const space = line.indexOf(' ');
    const time = space >= 19 && space <= 35 && line[10] === 'T' ? Date.parse(line.slice(0, space)) : NaN;
    const main = source.startsWith('buildmesh.log');
    if (!Number.isFinite(time)) {
      if (main && lastMainTime >= since && lastMainTime <= now) {
        observeGrowth({ time: lastMainTime, source, line }, newline);
      }
      return;
    }
    if (main) lastMainTime = time;
    if (time > now) return;
    const body = line.slice(space + 1).trimEnd();
    const point = { time, source, line };
    if (source.startsWith('diagnostics.log')) {
      observeNative(point, body);
    } else if (time >= since && source.startsWith('renderer-diagnostics.log') && body.startsWith('RENDER_DIAG ')) {
      rendererSamples.push({ ...point, health: body });
    } else if (time >= since && main) {
      observeMain(point, body, newline);
    }
  }

  return {
    admissions,
    sources: { 'diagnostics.log': readLine, 'renderer-diagnostics.log': readLine, 'buildmesh.log': readLine },
    finish() {
      poolRate.flush();
      for (const [body, group] of messages) saveRepeat(body, group);
      if (growthPeak) {
        save(finding('log-growth', 7, 'Buildmesh log growth', growthPeak.value, t.logBytesPerMinute,
          'bytes/min', growthPeak.first, growthPeak.last,
          growthPeak.last.target ?? growthPeak.first.target ?? 'Buildmesh tracing'));
      }
      let previous;
      for (const point of rendererSamples.sort((a, b) => a.time - b.time)) {
        const origin = blockField(point.health, 'time_origin');
        if (previous && (previous.origin !== origin || point.time - previous.time > t.rendererGapSeconds * SECOND)) {
          inputDelay.flush();
        }
        const keyboard = blockField(point.health, 'ev_kb');
        const value = numberField(keyboard, 'n:', '/') > 0 ? numberField(keyboard, 'p90:', '/') : NaN;
        inputDelay.observe(value, point);
        previous = { time: point.time, origin };
      }
      inputDelay.flush();
      const lastRenderer = rendererSamples.at(-1);
      const activity = lastRenderer?.time > (lastAppActivity?.time ?? -Infinity) ? lastRenderer : lastAppActivity;
      const lastSample = lastNative ?? session;
      if (lastSample && activity && activity.time > lastSample.time) reportGap(lastSample, activity);
      for (const [key, group] of syncGroups) {
        if (group.count <= t.syncFailures) continue;
        save(finding('bg-sync-failures', 3, `Mesh ${group.mesh} background sync failures · ${group.reason.slice(0, 140)}`,
          group.count, t.syncFailures, 'failures', group.first, group.last, sync), key);
      }
      return [...anomalies.values()];
    },
  };
}
