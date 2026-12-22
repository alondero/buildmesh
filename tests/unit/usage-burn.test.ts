import { describe, expect, it } from 'vitest';
import { formatSpan, formatUsageRate, getUsageBurn } from '../../src/lib/usageBurn';
import { getUsageWindowPacePercent, inferUsageWindowDurationMs } from '../../src/lib/usagePace';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

function burnOf(label: string, usedPercent: number, resetInMs: number | null, earlier: [agoMs: number, percent: number, resetInMs?: number][], over: Partial<Parameters<typeof getUsageBurn>[0]> = {}) {
  const resetsAt = resetInMs == null ? null : iso(NOW + resetInMs);
  return getUsageBurn({
    usedPercent, resetsAt, nowMs: NOW, observedAtMs: NOW,
    samples: [...earlier, [0, usedPercent] as [number, number]].map(([ago, percent, reset]) => ({
      meter: label, at: (NOW - ago) / 1000, usedPercent: percent,
      resetsAt: reset === undefined ? resetsAt : iso(NOW + reset),
    })),
    periodMs: inferUsageWindowDurationMs(label),
    elapsedPercentAt: ms => getUsageWindowPacePercent({ label, resetsAt }, ms),
    ...over,
  });
}

describe('getUsageBurn', () => {
  it('warns when a recent burst outpaces a 5-hour window that is behind the period tick', () => {
    const burn = burnOf('5-hour', 30, 90 * MIN, [[20 * MIN, 10]]);
    expect(burn.recent).toEqual([{ changePercent: 20, spanMs: 20 * MIN }]);
    expect(burn.projection).toMatchObject({ kind: 'runs-out', recentSpanMs: 20 * MIN });
    expect(burn.projection).toMatchObject({ inMs: expect.closeTo(70 * MIN, -1), beforeResetMs: expect.closeTo(20 * MIN, -1) });
  });

  it('projects the percentage at the reset when the rate is sustainable', () => {
    const burn = burnOf('5-hour', 30, 90 * MIN, [[HOUR, 20]]);
    expect(burn.projection).toMatchObject({ kind: 'lasts', recentSpanMs: HOUR, percentAtReset: expect.closeTo(45, 5) });
  });

  it('compares with the reading nearest an hour ago and reports the real span', () => {
    expect(burnOf('5-hour', 30, 90 * MIN, [[3 * HOUR, 0], [50 * MIN, 12], [10 * MIN, 28]]).recent)
      .toEqual([{ changePercent: 2, spanMs: 10 * MIN }, { changePercent: 18, spanMs: 50 * MIN }]);
    expect(burnOf('5-hour', 30, 90 * MIN, [[3 * HOUR, 5]]).recent)
      .toEqual([{ changePercent: 25, spanMs: 3 * HOUR }]);
  });

  it('falls back to the window average, and says so, with no earlier reading', () => {
    const burn = burnOf('5-hour', 35, 90 * MIN, []);
    expect(burn.recent).toEqual([]);
    expect(burn.average).toEqual({ changePercent: 35, spanMs: expect.closeTo(3.5 * HOUR, -1) });
    expect(burn.projection).toMatchObject({ kind: 'lasts', recentSpanMs: null, percentAtReset: expect.closeTo(50, 5) });
  });

  it.each([
    ['a different reset', [[30 * MIN, 5, -10 * MIN]]],
    ['a higher percentage', [[30 * MIN, 90]]],
    ['too short a span', [[2 * MIN, 5]]],
  ] as const)('ignores an earlier reading with %s', (_case, earlier) => {
    expect(burnOf('5-hour', 30, 4 * HOUR, earlier.map(e => [...e]) as [number, number, number?][]).recent).toEqual([]);
  });

  it('accepts a reset time that drifts by seconds between responses', () => {
    expect(burnOf('5-hour', 30, 90 * MIN, [[30 * MIN, 20, 90 * MIN + 2_000]]).recent).toHaveLength(1);
  });

  it('does not forecast days ahead from one busy hour of a weekly window', () => {
    const burn = burnOf('Weekly', 40, 72 * HOUR, [[24 * HOUR, 30], [HOUR, 35]]);
    expect(burn.recent.map(rate => rate.spanMs)).toEqual([HOUR, 24 * HOUR]);
    expect(burn.projection).toMatchObject({ kind: 'lasts', recentSpanMs: 24 * HOUR, percentAtReset: expect.closeTo(70, 5) });
    expect(burnOf('Weekly', 40, 72 * HOUR, [[HOUR, 35]]).projection).toMatchObject({ recentSpanMs: null });
  });

  it('forecasts from a burst that the last hour averages out', () => {
    const burn = burnOf('5-hour', 30, 90 * MIN, [[HOUR, 9], [20 * MIN, 10]]);
    expect(burn.recent.map(rate => rate.spanMs)).toEqual([20 * MIN, HOUR]);
    expect(burn.projection).toMatchObject({ kind: 'runs-out', recentSpanMs: 20 * MIN });
  });

  it('does not forecast a monthly window without a reset from one hour', () => {
    const burn = burnOf('Monthly', 40, null, [[HOUR, 35]]);
    expect(burn.recent).toHaveLength(1);
    expect(burn.projection).toBeNull();
  });

  it('dates the percentage by its own reading, not by the newest sample', () => {
    const resetsAt = iso(NOW + 90 * MIN);
    const burn = getUsageBurn({
      usedPercent: 30, resetsAt, nowMs: NOW, observedAtMs: NOW, periodMs: 5 * HOUR, elapsedPercentAt: () => null,
      samples: [60, 50].map((ago, i) => ({ meter: '5-hour', at: (NOW - ago * MIN) / 1000, usedPercent: 10 + i, resetsAt })),
    });
    expect(burn.recent).toEqual([{ changePercent: 20, spanMs: HOUR }]);
    expect(burn.projection).toMatchObject({ kind: 'lasts' });
  });

  it('gives a rate but no forecast at the reset when the reset is unknown', () => {
    const burn = burnOf('Mystery', 50, null, [[HOUR, 40]]);
    expect(burn.average).toBeNull();
    expect(burn.projection).toMatchObject({ kind: 'runs-out', inMs: 5 * HOUR, beforeResetMs: null });
    expect(burnOf('Mystery', 50, null, [[HOUR, 50]]).projection).toBeNull();
  });

  it('counts a run-out from now, not from an old reading', () => {
    const burn = burnOf('5-hour', 90, 90 * MIN, [[HOUR, 60]], { nowMs: NOW + 10 * MIN });
    expect(burn.projection).toMatchObject({ kind: 'runs-out', inMs: 10 * MIN });
    expect(burnOf('5-hour', 90, 90 * MIN, [[HOUR, 60]], { nowMs: NOW + HOUR }).projection).toMatchObject({ inMs: 0 });
  });

  it('makes no claim about a window that has since reset', () => {
    expect(burnOf('5-hour', 90, HOUR, [[HOUR, 60]], { nowMs: NOW + 2 * HOUR }))
      .toMatchObject({ expired: true, recent: [], projection: null });
  });
});

it('formats rates and spans at a readable grain', () => {
  expect(formatUsageRate({ changePercent: 5, spanMs: HOUR })).toBe('5.0%/h');
  expect(formatUsageRate({ changePercent: 20, spanMs: 20 * MIN })).toBe('60%/h');
  expect(formatUsageRate({ changePercent: 0, spanMs: HOUR })).toBe('0%/h');
  expect(formatUsageRate({ changePercent: 30, spanMs: 48 * HOUR })).toBe('15%/day');
  expect([20_000, 45 * MIN, 210 * MIN, 52 * HOUR].map(formatSpan)).toEqual(['<1m', '45m', '3h 30m', '2d 4h']);
});
