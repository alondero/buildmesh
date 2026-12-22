import type { UsageSample } from './tauri/provider';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const MIN_SPAN_MS = 5 * MINUTE_MS;
const BURST_MS = 15 * MINUTE_MS;
const MAX_BURST_MS = 45 * MINUTE_MS;
const MIN_DAILY_SPAN_MS = 6 * HOUR_MS;
const RESET_DRIFT_MS = 5 * MINUTE_MS;
const PERCENT_DRIFT = 1;

export interface UsageRate {
  changePercent: number;
  spanMs: number;
}

export type UsageProjection =
  | { kind: 'lasts'; percentAtReset: number }
  | { kind: 'runs-out'; inMs: number; beforeResetMs: number | null };

export interface UsageBurn {
  usedPercent: number;
  observedAtMs: number;
  recent: UsageRate[];
  average: UsageRate | null;
  projection: (UsageProjection & { recentSpanMs: number | null }) | null;
  expired: boolean;
}

interface Reading {
  at: number;
  usedPercent: number;
  resetMs: number | null;
}

function parseReset(resetsAt: string | null): number | null {
  const ms = resetsAt == null ? Number.NaN : Date.parse(resetsAt);
  return Number.isFinite(ms) ? ms : null;
}

function sameReset(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return a === b;
  return Math.abs(a - b) <= RESET_DRIFT_MS;
}

function earlierInWindow(samples: Reading[], latest: Reading): Reading[] {
  const earlier: Reading[] = [];
  let next = latest;
  for (const sample of [...samples].sort((a, b) => b.at - a.at)) {
    if (sample.at >= latest.at) continue;
    if (!sameReset(sample.resetMs, latest.resetMs)) break;
    if (sample.usedPercent > next.usedPercent + PERCENT_DRIFT) break;
    earlier.push(sample);
    next = sample;
  }
  return earlier;
}

function rateSince(
  earlier: Reading[], latest: Reading, targetMs: number, minMs: number, maxMs = Infinity,
): UsageRate | null {
  let best: Reading | null = null;
  const miss = (reading: Reading) => Math.abs(latest.at - reading.at - targetMs);
  for (const reading of earlier) {
    const span = latest.at - reading.at;
    if (span < minMs || span >= maxMs) continue;
    if (best === null || miss(reading) < miss(best)) best = reading;
  }
  return best && {
    changePercent: Math.max(0, latest.usedPercent - best.usedPercent),
    spanMs: latest.at - best.at,
  };
}

function faster(a: UsageRate | null, b: UsageRate | null): UsageRate | null {
  if (!a || !b) return a ?? b;
  return a.changePercent / a.spanMs > b.changePercent / b.spanMs ? a : b;
}

function project(rate: UsageRate, latest: Reading, nowMs: number): UsageProjection | null {
  const perMs = rate.changePercent / rate.spanMs;
  const fullAt = perMs > 0 ? latest.at + (100 - latest.usedPercent) / perMs : Infinity;
  if (latest.resetMs != null && fullAt >= latest.resetMs) {
    return { kind: 'lasts', percentAtReset: latest.usedPercent + perMs * (latest.resetMs - latest.at) };
  }
  if (fullAt === Infinity) return null;
  return {
    kind: 'runs-out',
    inMs: Math.max(0, fullAt - nowMs),
    beforeResetMs: latest.resetMs == null ? null : latest.resetMs - fullAt,
  };
}

export function getUsageBurn({ usedPercent, resetsAt, samples, observedAtMs, elapsedPercentAt, periodMs, nowMs }: {
  usedPercent: number;
  resetsAt: string | null;
  samples: UsageSample[];
  observedAtMs: number;
  elapsedPercentAt: (ms: number) => number | null;
  periodMs: number | null;
  nowMs: number;
}): UsageBurn {
  const readings = samples.map((sample): Reading => ({
    at: sample.at * 1000, usedPercent: sample.usedPercent, resetMs: parseReset(sample.resetsAt),
  }));
  const latest: Reading = { at: observedAtMs, usedPercent, resetMs: parseReset(resetsAt) };
  const burn = { usedPercent, observedAtMs: latest.at };
  if (latest.resetMs != null && latest.resetMs <= nowMs) {
    return { ...burn, recent: [], average: null, projection: null, expired: true };
  }

  const remainingMs = latest.resetMs == null ? null : latest.resetMs - latest.at;
  const elapsedShare = elapsedPercentAt(latest.at);
  let elapsedMs: number | null = null;
  if (remainingMs != null && elapsedShare != null && elapsedShare < 100) {
    elapsedMs = (remainingMs * elapsedShare) / (100 - elapsedShare);
  }
  const average = elapsedMs != null && elapsedMs >= MIN_SPAN_MS
    ? { changePercent: usedPercent, spanMs: elapsedMs }
    : null;

  const multiDay = Math.max(periodMs ?? 0, (remainingMs ?? 0) + (elapsedMs ?? 0)) > DAY_MS;
  const earlier = earlierInWindow(readings, latest);
  const lastHour = rateSince(earlier, latest, HOUR_MS, MIN_SPAN_MS, multiDay ? MIN_DAILY_SPAN_MS : Infinity);
  const lastDay = multiDay ? rateSince(earlier, latest, DAY_MS, MIN_DAILY_SPAN_MS) : null;
  const nearest = multiDay ? null : rateSince(earlier, latest, BURST_MS, MIN_SPAN_MS, MAX_BURST_MS);
  const burst = nearest?.spanMs === lastHour?.spanMs ? null : nearest;
  const forecast = multiDay ? lastDay : faster(burst, lastHour);
  const basis = forecast ?? average;
  const projection = basis && usedPercent < 100 ? project(basis, latest, nowMs) : null;
  return {
    ...burn,
    recent: [burst, lastHour, lastDay].filter(rate => rate !== null),
    average,
    projection: projection && { ...projection, recentSpanMs: forecast?.spanMs ?? null },
    expired: false,
  };
}

export function formatUsageRate(rate: UsageRate): string {
  const daily = rate.spanMs >= MIN_DAILY_SPAN_MS;
  const value = (rate.changePercent / rate.spanMs) * (daily ? DAY_MS : HOUR_MS);
  return `${formatPercent(value)}/${daily ? 'day' : 'h'}`;
}

export function formatPercent(value: number): string {
  return `${value >= 9.95 || value === 0 ? value.toFixed(0) : value.toFixed(1)}%`;
}

export function formatSpan(ms: number): string {
  const minutes = Math.round(ms / MINUTE_MS);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}
