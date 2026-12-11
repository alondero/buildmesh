/**
 * `formatListTimestamp` — the label a Probe list row shows for a stored
 * timestamp (issue #2461).
 *
 * It owns two behaviours that used to live inside `ArchivedNodesTab` and are
 * easy to regress when the next tab asks for the same label: the historical
 * "days never reset" cut to an absolute date at 30 days, and passing an
 * unparseable value through instead of formatting NaN.
 */

import { describe, it, expect } from 'vitest';
import { formatListTimestamp, formatResetCountdown, formatResetDuration, parseSqliteTimestamp } from '../../src/lib/time';

const NOW = new Date('2026-10-18T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

describe('formatListTimestamp', () => {
  it('reads as a relative age while the timestamp is young', () => {
    expect(formatListTimestamp(ago(5 * 60_000), NOW)).toBe('5m ago');
    expect(formatListTimestamp(ago(3 * 3_600_000), NOW)).toBe('3h ago');
    expect(formatListTimestamp(ago(4 * 86_400_000), NOW)).toBe('4d ago');
  });

  it('cuts over to an absolute date past 30 days', () => {
    const old = '2026-08-01T09:30:00.000Z';
    expect(formatListTimestamp(old, NOW)).toBe(new Date(old).toLocaleDateString());
    expect(formatListTimestamp(old, NOW)).not.toMatch(/ago$/);
  });

  it('parses the nanosecond precision the backend stores', () => {
    // Rust serialises `DateTime<Utc>` with nine fractional digits; `Date`
    // keeps milliseconds, so the label must not echo the raw digits.
    const nanos = '2026-10-18T11:55:00.000596700Z';
    expect(formatListTimestamp(nanos, NOW)).toBe('5m ago');
  });

  it('passes an unparseable value through instead of formatting NaN', () => {
    expect(formatListTimestamp('not-a-timestamp', NOW)).toBe('not-a-timestamp');
  });
});

/**
 * `parseSqliteTimestamp` — the reader for the backend's zoneless UTC
 * timestamps (issue #589).
 *
 * SQLite writes `datetime('now')` as UTC but WITHOUT a zone designator, and
 * V8 reads that shape as LOCAL time. A naive parse is therefore wrong by the
 * host's UTC offset, which is exactly the kind of drift that makes a
 * "last active 3h ago" label quietly wrong.
 */
describe('parseSqliteTimestamp', () => {
  it('reads a zoneless SQLite timestamp as UTC, not local time', () => {
    const parsed = parseSqliteTimestamp('2026-10-18T11:55:00');
    expect(parsed?.toISOString()).toBe('2026-10-18T11:55:00.000Z');
  });

  it('accepts the space-separated shape SQLite actually writes', () => {
    const parsed = parseSqliteTimestamp('2026-06-22 09:30:00');
    expect(parsed?.toISOString()).toBe('2026-06-22T09:30:00.000Z');
  });

  it('accepts fractional seconds', () => {
    const parsed = parseSqliteTimestamp('2026-06-22 09:30:00.250');
    expect(parsed?.toISOString()).toBe('2026-06-22T09:30:00.250Z');
  });

  it('leaves an explicitly-zoned timestamp to Date.parse', () => {
    const parsed = parseSqliteTimestamp('2026-10-18T11:55:00.000Z');
    expect(parsed?.toISOString()).toBe('2026-10-18T11:55:00.000Z');
  });

  it('reports null for a value that is not a timestamp', () => {
    expect(parseSqliteTimestamp('not-a-timestamp')).toBeNull();
    expect(parseSqliteTimestamp('')).toBeNull();
  });
});

describe('formatResetDuration', () => {
  const ahead = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it('returns the bare duration the meter chip paints', () => {
    expect(formatResetDuration(ahead(3 * HOUR + 12 * MINUTE + 30_000), NOW)).toBe('3h 12m');
    expect(formatResetDuration(ahead(3 * DAY + 4 * HOUR + 59 * MINUTE), NOW)).toBe('3d 4h');
    expect(formatResetDuration(ahead(42 * MINUTE + 59_000), NOW)).toBe('42m');
    expect(formatResetDuration(ahead(5 * HOUR), NOW)).toBe('5h');
    expect(formatResetDuration(ahead(59_000), NOW)).toBe('<1m');
  });

  it('reports null for a reset that has passed or is unreadable', () => {
    expect(formatResetDuration(NOW.toISOString(), NOW)).toBeNull();
    expect(formatResetDuration(ahead(-HOUR), NOW)).toBeNull();
    expect(formatResetDuration('not-a-date', NOW)).toBeNull();
    expect(formatResetDuration('', NOW)).toBeNull();
  });
});

describe('formatResetCountdown', () => {
  const ahead = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it('counts down in the two largest units, flooring the smaller one', () => {
    expect(formatResetCountdown(ahead(3 * HOUR + 12 * MINUTE + 30_000), NOW)).toBe('resets in 3h 12m');
    expect(formatResetCountdown(ahead(3 * DAY + 4 * HOUR + 59 * MINUTE), NOW)).toBe('resets in 3d 4h');
    expect(formatResetCountdown(ahead(42 * MINUTE + 59_000), NOW)).toBe('resets in 42m');
  });

  it('drops a zero second unit', () => {
    expect(formatResetCountdown(ahead(5 * HOUR), NOW)).toBe('resets in 5h');
    expect(formatResetCountdown(ahead(7 * DAY + 20 * MINUTE), NOW)).toBe('resets in 7d');
  });

  it('reads under a minute as "<1m" rather than zero', () => {
    expect(formatResetCountdown(ahead(59_000), NOW)).toBe('resets in <1m');
  });

  it('reports null for a reset that has passed or cannot be read', () => {
    expect(formatResetCountdown(NOW.toISOString(), NOW)).toBeNull();
    expect(formatResetCountdown(ahead(-HOUR), NOW)).toBeNull();
    expect(formatResetCountdown('not-a-date', NOW)).toBeNull();
    expect(formatResetCountdown('', NOW)).toBeNull();
  });
});
