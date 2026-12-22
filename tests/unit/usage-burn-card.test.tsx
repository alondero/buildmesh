import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UsagePanel } from '../../src/components/AppSettings/UsageRender';
import type { ProviderMeters } from '../../src/lib/tauri';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const MIN = 60_000;
const resetsAt = new Date(NOW + 90 * MIN).toISOString();
const at = (minutesAgo: number) => (NOW - minutesAgo * MIN) / 1000;

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

function renderPanel(over: Partial<ProviderMeters> = {}) {
  const meter: ProviderMeters = {
    provider: 'anthropic', usageTracked: true,
    usage: {
      provider: 'anthropic', loggedIn: true, balance: null, detail: null, error: null,
      windows: [
        { label: '5-hour', usedPercent: 30, resetsAt },
        { label: 'Weekly', usedPercent: 12, resetsAt: null },
        { label: 'Broken', usedPercent: null, resetsAt: null },
      ],
      meters: [{ state: 'metered', amount: { used: 5, limit: 10, remaining: 5, unit: 'USD', usedPercent: 50, resetsAt: null } }],
    },
    history: [
      { meter: '5-hour', at: at(20), usedPercent: 10, resetsAt },
      { meter: 'meter:0', at: at(60), usedPercent: 40, resetsAt: null },
      { meter: '5-hour', at: at(0), usedPercent: 30, resetsAt },
      { meter: 'meter:0', at: at(0), usedPercent: 50, resetsAt: null },
    ],
    ...over,
  };
  render(<UsagePanel
    meter={meter}
    account={{ id: 'anthropic', name: 'Claude', enabled: true, billing_mode: 'plan', claude_compatible: false, api_key: null }}
  />);
}

const card = () => screen.queryByTestId('usage-burn-card');
const hover = (name: string) => {
  fireEvent.pointerEnter(screen.getByRole('group', { name }));
  act(() => { vi.advanceTimersByTime(200); });
};

it('shows the recent rate and run-out for the hovered meter only, then closes', () => {
  renderPanel();
  expect(card()).toBeNull();
  hover('5-hour meter');
  expect(card()!.textContent).toContain('+20% (60%/h)');
  expect(screen.getByTestId('usage-burn-verdict').textContent)
    .toBe('At the rate of the last 20m, runs out in about 1h 10m, 20m before the reset.');
  fireEvent.pointerLeave(screen.getByRole('group', { name: '5-hour meter' }));
  act(() => { vi.advanceTimersByTime(200); });
  expect(card()).toBeNull();
});

it('says there is nothing to compare when the meter has no earlier reading', () => {
  renderPanel();
  hover('Weekly meter');
  expect(card()!.textContent).toContain('No earlier reading to compare yet');
  expect(screen.queryByTestId('usage-burn-verdict')).toBeNull();
});

it('covers an explicit amount meter by its position', () => {
  renderPanel();
  hover('Usage meter');
  expect(card()!.textContent).toContain('+10% (10%/h)');
});

it('opens on keyboard focus and closes on Escape', () => {
  renderPanel();
  const meter = screen.getByRole('group', { name: '5-hour meter' });
  act(() => meter.focus());
  expect(meter.getAttribute('aria-describedby')).toBe(card()!.id);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(card()).toBeNull();
  expect(document.activeElement).toBe(meter);
});

it('dates a last-known reading', () => {
  renderPanel({ cachedAt: at(45), history: undefined });
  hover('5-hour meter');
  expect(card()!.textContent).toContain('Reading taken45m ago');
});

it('offers no details for a meter without a percentage', () => {
  renderPanel();
  expect(screen.queryByRole('group', { name: 'Broken meter' })).toBeNull();
});

it('stays open for keyboard focus after a pointer passes over it', () => {
  renderPanel();
  const meter = screen.getByRole('group', { name: '5-hour meter' });
  act(() => meter.focus());
  hover('5-hour meter');
  fireEvent.pointerLeave(meter);
  act(() => { vi.advanceTimersByTime(200); });
  expect(card()).not.toBeNull();
});

it('does not open for focus that is not keyboard focus', () => {
  renderPanel();
  const meter = screen.getByRole('group', { name: '5-hour meter' });
  vi.spyOn(meter, 'matches').mockReturnValue(false);
  act(() => meter.focus());
  expect(card()).toBeNull();
});
