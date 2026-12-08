import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { formatTime, parseTime } from './diag-report-logs.mjs';

const HOUR = 3_600_000;
const worker = 'src-tauri/src/services/circuit_worker/';
const capacityReasons = new Set(['mesh_capacity', 'agent_capacity']);

function runningFindings(db, now, threshold, hasHistory) {
  const rows = db.prepare(`
    SELECT r.id, r.mesh_id, r.updated_at, r.created_at,
           MAX(s.started_at) AS last_started, MAX(s.completed_at) AS last_completed
    FROM autopilot_circuit_runs r LEFT JOIN autopilot_circuit_run_steps s ON s.run_id = r.id
    WHERE r.state = 'running' AND julianday(r.updated_at) < julianday(?) - ? / 24.0
    GROUP BY r.id
  `).all(formatTime(now), threshold);
  const stepTransition = hasHistory && db.prepare(`
    SELECT MAX(observed_at) AS observed_at FROM circuit_run_history
    WHERE run_id = ? AND kind = 'step_transition'
  `);
  const groups = new Map();
  for (const row of rows) {
    const historyTime = stepTransition ? stepTransition.get(row.id).observed_at : undefined;
    const timestamps = [row.created_at, row.updated_at, row.last_started, row.last_completed, historyTime];
    const progress = Math.max(...timestamps.map(parseTime).filter(Number.isFinite));
    if (!Number.isFinite(progress) || now - progress <= threshold * HOUR) continue;
    const group = groups.get(row.mesh_id) ?? [];
    group.push({ ...row, progress });
    groups.set(row.mesh_id, group);
  }
  return [...groups].map(([mesh, runs]) => {
    runs.sort((a, b) => a.progress - b.progress || a.id - b.id);
    const first = runs[0].progress;
    return {
      id: 'circuit-stalled', priority: 2, title: `Mesh ${mesh} stalled Circuit runs (${runs.length})`,
      firstSeen: formatTime(first), lastSeen: formatTime(now), measured: (now - first) / HOUR,
      threshold, unit: 'hours without progress (oldest run)', startingPoint: worker,
      evidence: runs.slice(0, 3).map(row => `buildmesh.db: run ${row.id}, state=running, last progress ${formatTime(row.progress)}`),
    };
  });
}

function pendingCapacityFinding(row, first, now, threshold, evidence) {
  return {
    id: 'circuit-pending-capacity', priority: 5, title: `Circuit run ${row.id} pending for capacity on mesh ${row.mesh_id}`,
    firstSeen: formatTime(first), lastSeen: formatTime(now), measured: (now - first) / HOUR, threshold,
    unit: 'hours waiting for capacity', startingPoint: `${worker}admission.rs`,
    evidence: [`buildmesh.db: run ${row.id}, state=pending, updated_at=${row.updated_at}`, ...evidence],
  };
}

function pendingFindings(db, now, threshold, hasHistory, pendingRuns) {
  const rows = db.prepare(`
    SELECT id, mesh_id, updated_at FROM autopilot_circuit_runs
    WHERE state = 'pending' AND julianday(updated_at) < julianday(?) - ? / 24.0
  `).all(formatTime(now), threshold);
  const waits = hasHistory && db.prepare(`
    SELECT observed_at, detail, CASE WHEN json_valid(detail) THEN json_extract(detail, '$.reason') END AS reason
    FROM circuit_run_history
    WHERE run_id = ? AND kind = 'queue_wait'
      AND julianday(observed_at) BETWEEN julianday(?) AND julianday(?)
    ORDER BY id DESC
  `);
  const findings = [];
  for (const row of rows) {
    let latest;
    let hold;
    const events = waits ? waits.iterate(row.id, row.updated_at, formatTime(now)) : [];
    for (const event of events) {
      latest ??= event;
      if (!capacityReasons.has(event.reason)) break;
      hold = event;
    }
    if (!latest) pendingRuns.set(row.id, { ...row, since: parseTime(row.updated_at) });
    const first = parseTime(hold?.observed_at);
    if (!((now - first) / HOUR > threshold)) continue;
    const eventsSeen = latest === hold ? [hold] : [hold, latest];
    const evidence = eventsSeen.map(event => `buildmesh.db: ${event.observed_at} queue_wait ${event.detail.slice(0, 300)}`);
    findings.push(pendingCapacityFinding(row, first, now, threshold, evidence));
  }
  return findings;
}

export function legacyCapacityFindings({ now, thresholds }, pendingRuns, admissions) {
  const threshold = thresholds.pendingCapacityHours;
  const findings = [];
  for (const [id, point] of admissions) {
    if ((now - point.time) / HOUR > threshold) {
      findings.push(pendingCapacityFinding(pendingRuns.get(id), point.time, now, threshold,
        [`${point.source}: ${point.line.slice(0, 480).trimEnd()}`]));
    }
  }
  return findings;
}

export async function readCircuitAnomalies({ directory, now, thresholds }, warnings) {
  const path = join(directory, 'buildmesh.db');
  const pendingRuns = new Map();
  try {
    await stat(path);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('BEGIN');
      const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'");
      if (!hasTable.get('autopilot_circuit_runs')) {
        warnings.push('buildmesh.db has no Circuit ledger');
        return { anomalies: [], pendingRuns };
      }
      const hasHistory = Boolean(hasTable.get('circuit_run_history'));
      const anomalies = [
        ...runningFindings(db, now, thresholds.stalledRunHours, hasHistory),
        ...pendingFindings(db, now, thresholds.pendingCapacityHours, hasHistory, pendingRuns),
      ];
      return { anomalies, pendingRuns };
    } finally {
      db.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') warnings.push(`No database at ${path}`);
    else warnings.push(`Circuit ledger unavailable: ${error.message}`);
    return { anomalies: [], pendingRuns: new Map() };
  }
}
