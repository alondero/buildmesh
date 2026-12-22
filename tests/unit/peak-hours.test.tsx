import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsagePanel } from '../../src/components/AppSettings/UsageRender';
import { UsageCard } from '../../src/mobile/screens/UsageScreen';
import { getPeakState } from '../../src/lib/peakHours';
import type { PeakSchedule, ProviderAccount, ProviderMeters } from '../../src/lib/tauri';

const daily = (days: number, hours: [number, number][]) =>
  Array.from({ length: days }, (_, day) => hours.map(([start, end]) => ({
    startMinute: day * 1440 + start * 60, endMinute: day * 1440 + end * 60,
  }))).flat();
const minimax: PeakSchedule = { label: 'MiniMax Code models', note: 'In MiniMax Code only.', peak: daily(7, [[1, 15]]) };
const flash: PeakSchedule = { label: 'DeepSeek Flash', note: 'Half rate.', peak: daily(5, [[1, 4], [6, 10]]) };

const account: ProviderAccount = { id: 'minimax', name: 'MiniMax', enabled: true, billing_mode: 'plan', claude_compatible: true, api_key: null };
const meter = (over: Partial<ProviderMeters> = {}): ProviderMeters => ({
  provider: 'minimax', usageTracked: true, peakHours: [minimax, flash],
  usage: { provider: 'minimax', loggedIn: true, windows: [{ label: '5-hour', usedPercent: 41, resetsAt: null }], balance: null, meters: [], detail: null, error: null },
  ...over,
});
const at = (iso: string) => Date.parse(iso);

describe('getPeakState', () => {
  it.each([
    ['the first peak minute', '2026-12-21T01:00:00Z', true, '2026-12-21T04:00:00Z'],
    ['inside a minute', '2026-12-21T03:59:30Z', true, '2026-12-21T04:00:00Z'],
    ['the gap between spans', '2026-12-21T04:00:00Z', false, '2026-12-21T06:00:00Z'],
    ['the weekend, across the end of the week', '2026-12-25T10:00:00Z', false, '2026-12-28T01:00:00Z'],
  ])('reads %s', (_, now, isPeak, changesAt) => {
    expect(getPeakState(flash, at(now))).toEqual({ schedule: flash, readAtMs: at(now), isPeak, changesAtMs: at(changesAt) });
  });

  it('joins spans that meet at midnight, including the end of the week', () => {
    const overnight: PeakSchedule = { label: 'x', note: '', peak: daily(7, [[0, 2], [22, 24]]) };
    expect(getPeakState(overnight, at('2026-12-27T23:00:00Z')).changesAtMs).toBe(at('2026-12-28T02:00:00Z'));
  });

  it('has no next change when the rate never changes', () => {
    expect(getPeakState({ ...flash, peak: [] }, at('2026-12-21T01:00:00Z'))).toMatchObject({ isPeak: false, changesAtMs: null });
    expect(getPeakState({ ...flash, peak: daily(7, [[0, 24]]) }, at('2026-12-21T01:00:00Z'))).toMatchObject({ isPeak: true, changesAtMs: null });
  });
});

describe.each([
  ['desktop', (m: ProviderMeters) => <UsagePanel account={account} meter={m} />,
    () => screen.getByTestId('usage-panel-minimax').hasAttribute('data-fully-peak')],
  ['mobile', (m: ProviderMeters) => <UsageCard row={{ name: 'MiniMax', meter: m }} />,
    () => screen.getByRole('region', { name: 'MiniMax usage' }).classList.contains('is-peak')],
])('peak hours on the %s meter', (_, view, washed) => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });
  const rows = () => screen.queryAllByTestId('usage-peak-row').map(row => row.textContent);

  it('washes the meter only while every rate is at peak, and flips on the clock', () => {
    vi.setSystemTime(new Date('2026-12-21T03:59:00Z'));
    render(view(meter()));
    expect(rows()).toEqual(['MiniMax Code modelsPeak · 11h 1m', 'DeepSeek FlashPeak · 1m']);
    expect(washed()).toBe(true);

    act(() => { vi.advanceTimersByTime(60_001); });
    expect(rows()).toEqual(['MiniMax Code modelsPeak · 11h', 'DeepSeek FlashOff-peak · 2h']);
    expect(washed()).toBe(false);
  });

  it('reads the state and its countdown from one clock sample', () => {
    const boundary = at('2026-12-21T04:00:00Z');
    vi.setSystemTime(new Date(boundary));
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(boundary - 1).mockReturnValue(boundary);
    render(view(meter()));
    clock.mockRestore();
    expect(rows()).toEqual(['MiniMax Code modelsPeak · 11h 1m', 'DeepSeek FlashPeak · 1m']);

    act(() => { vi.advanceTimersByTime(5); });
    expect(rows()).toEqual(['MiniMax Code modelsPeak · 11h', 'DeepSeek FlashOff-peak · 2h']);
    expect(washed()).toBe(false);
  });

  it('names the state and the next change for assistive technology', () => {
    vi.setSystemTime(new Date('2026-12-21T16:00:00Z'));
    render(view(meter({ peakHours: [minimax] })));
    const change = new Date('2026-12-22T01:00:00Z').toLocaleString();
    expect(screen.getByRole('img', { name: `Off-peak hours, peak in 9h, at ${change}` })).toBeTruthy();
    expect(washed()).toBe(false);
  });

  it.each([
    ['a provider without peak hours', meter({ peakHours: undefined })],
    ['a failed reading', meter({ usage: { ...meter().usage!, error: 'Invalid API key' } })],
    ['a logged-out provider', meter({ usage: { ...meter().usage!, loggedIn: false } })],
  ])('adds nothing to %s', (__, value) => {
    vi.setSystemTime(new Date('2026-12-21T02:00:00Z'));
    render(view(value));
    expect(rows()).toEqual([]);
    expect(washed()).toBe(false);
  });
});
