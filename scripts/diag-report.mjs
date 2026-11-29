import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEV_BUNDLE_ID, profileDirFor, STABLE_BUNDLE_ID } from './diag-capture.mjs';
import { collectLogAnomalies, defaults, formatTime, parseTime } from './diag-report-logs.mjs';
import { legacyCapacityFindings, readCircuitAnomalies } from './diag-report-db.mjs';

const usage = `Usage: npm run diag:report -- [options]
  --profile hub|dev     App profile (default hub)
  --profile-dir PATH   Explicit app-data directory, including for saved fixtures
  --since DURATION     Log lookback (default 24h, e.g. 45m, 2d)
  --at TIMESTAMP       End of the lookback for a saved snapshot (default now)
  --thresholds PATH    JSON object overriding numeric thresholds
  --json PATH          Also write the report as JSON (use - for JSON on stdout)
  --help               Show options and default thresholds
`;

async function options() {
  const { values } = parseArgs({ options: {
    profile: { type: 'string', default: 'hub' },
    'profile-dir': { type: 'string' },
    since: { type: 'string', default: '24h' },
    at: { type: 'string' },
    thresholds: { type: 'string' },
    json: { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) return { help: true };
  if (!['hub', 'dev'].includes(values.profile)) throw new Error('--profile must be hub or dev');
  const duration = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(values.since);
  const windowMs = duration && Number(duration[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[duration[2]];
  const now = values.at === undefined ? Date.now() : parseTime(values.at);
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isFinite(now - windowMs)
    || !Number.isFinite(new Date(now - windowMs).getTime())) {
    throw new Error('Use a positive --since with s, m, h or d, and a valid --at timestamp');
  }
  const thresholds = { ...defaults };
  if (values.thresholds !== undefined) {
    const overrides = JSON.parse(await readFile(values.thresholds, 'utf8'));
    if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new Error('--thresholds must contain a JSON object');
    }
    for (const [name, value] of Object.entries(overrides)) {
      if (!Object.hasOwn(defaults, name) || !Number.isFinite(value) || value <= 0) {
        throw new Error(`Expected a known threshold with a positive numeric value: ${name}`);
      }
      thresholds[name] = value;
    }
  }
  let devProfile;
  if (values.profile === 'dev' && values['profile-dir'] === undefined) {
    devProfile = process.env.BUILDMESH_PROFILE_DIR;
    if (!devProfile) {
      try {
        const record = JSON.parse(await readFile(new URL('../.tmp/dev-instance.json', import.meta.url), 'utf8'));
        if (typeof record.profileDir === 'string' && record.profileDir) devProfile = record.profileDir;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  const bundle = values.profile === 'hub' ? STABLE_BUNDLE_ID : DEV_BUNDLE_ID;
  return {
    profile: values.profile,
    directory: resolve(values['profile-dir'] ?? devProfile ?? profileDirFor(bundle)),
    since: now - windowMs,
    now,
    thresholds,
    json: values.json,
  };
}

async function scanFile(path, visit) {
  let tail = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8', highWaterMark: 256 * 1024 })) {
    const lines = (tail + chunk).split('\n');
    tail = lines.pop();
    for (const line of lines) visit(line, true);
  }
  if (tail) visit(tail, false);
}

async function scanLogs(directory, sources, warnings) {
  const logDir = join(directory, 'logs');
  let names;
  try {
    names = await readdir(logDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    names = [];
  }
  for (const [source, visit] of Object.entries(sources)) {
    const generations = names.flatMap(name => {
      if (name === source) return [{ name, generation: 0 }];
      if (!name.startsWith(`${source}.`)) return [];
      const suffix = name.slice(source.length + 1);
      return /^\d+$/.test(suffix) ? [{ name, generation: Number(suffix) }] : [];
    }).sort((a, b) => b.generation - a.generation);
    if (!generations.length) warnings.push(`No ${source} files in ${logDir}`);
    for (const { name } of generations) {
      try {
        await scanFile(join(logDir, name), (line, newline) => visit(line, newline, name));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        warnings.push(`${name} moved during the scan. Rerun for a complete report.`);
      }
    }
  }
}

function printReport(report) {
  const { profile, directory, since, until, anomalies } = report;
  console.log(`Diagnostics for ${profile} (${directory})\n${since} to ${until}`);
  if (!anomalies.length) console.log('No anomalies found in available data.');
  for (const item of anomalies) {
    const measured = item.measured.toLocaleString('en-US', { maximumFractionDigits: 2 });
    const threshold = item.threshold.toLocaleString('en-US', { maximumFractionDigits: 2 });
    console.log(`\n${item.rank}. ${item.title}`);
    console.log(`   ${item.firstSeen} to ${item.lastSeen}`);
    console.log(`   ${measured} ${item.unit} (threshold ${threshold})`);
    if (item.durationSeconds !== undefined) {
      console.log(`   Sustained for ${item.durationSeconds} s (threshold ${item.durationThresholdSeconds} s)`);
    }
    console.log(`   Start with ${item.startingPoint}`);
    for (const evidence of item.evidence) console.log(`   ${evidence}`);
  }
}

async function main() {
  const settings = await options();
  if (settings.help) {
    console.log(`${usage}\nDefault thresholds\n${JSON.stringify(defaults, null, 2)}`);
    return;
  }
  const { profile, directory, since, now, thresholds, json } = settings;
  const warnings = [];
  const circuits = await readCircuitAnomalies(settings, warnings);
  const logs = collectLogAnomalies(settings, circuits.pendingRuns);
  await scanLogs(directory, logs.sources, warnings);
  const anomalies = [
    ...logs.finish(), ...circuits.anomalies,
    ...legacyCapacityFindings(settings, circuits.pendingRuns, logs.admissions),
  ];
  anomalies.sort((a, b) => a.priority - b.priority || b.measured - a.measured
    || a.firstSeen.localeCompare(b.firstSeen) || a.title.localeCompare(b.title));
  const report = {
    profile, directory, since: formatTime(since), until: formatTime(now), thresholds, warnings,
    anomalies: anomalies.map(({ priority: _priority, ...item }, index) => ({ rank: index + 1, ...item })),
  };
  if (json === '-') {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (json !== undefined) await writeFile(json, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    printReport(report);
    for (const warning of warnings) console.warn(`diag:report: ${warning}`);
  }
}

main().catch(error => {
  console.error(`diag:report: ${error.message}`);
  process.exitCode = 1;
});
