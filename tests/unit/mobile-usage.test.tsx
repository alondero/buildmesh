import { act, fireEvent, render, screen, waitFor, cleanup, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import UsageScreen, { UsageCard } from '../../src/mobile/screens/UsageScreen';
import { getUsage, isAuthError } from '../../src/mobile/api';
import type { MobileProviderUsage } from '../../src/types/generated/MobileProviderUsage';
vi.mock('../../src/mobile/api', () => ({ getUsage: vi.fn(), isAuthError: vi.fn() }));

const row: MobileProviderUsage = { name: 'Claude', meter: {
  provider: 'anthropic', usageTracked: true, cachedAt: 1_700_000_000,
  usage: { provider: 'anthropic', loggedIn: true, windows: [{ label: 'Weekly', usedPercent: 0, resetsAt: '2026-11-01T12:00:00Z' }],
    balance: { remaining: 0, monthlySpend: 12, currency: 'USD' }, meters: [{ state: 'unlimited' }], detail: 'Pro plan', error: null },
} };
beforeEach(() => { vi.mocked(getUsage).mockReset(); vi.mocked(isAuthError).mockReturnValue(false); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

function card(over: (value: MobileProviderUsage) => MobileProviderUsage) {
  return { ...row, ...over(row) };
}

describe('mobile usage', () => {
  it('opens a provider website with the external icon and keeps a blank URL as plain text', () => {
    const page = { url: 'https://claude.ai/settings/usage', label: 'View usage' };
    const { rerender } = render(<UsageCard row={{ ...row, meter: { ...row.meter, usagePage: page } }} />);
    const link = screen.getByRole('link', { name: 'Provider website' });
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe(page.url);
    expect(link.querySelector('svg')).not.toBeNull();

    rerender(<UsageCard row={{ ...row, meter: { ...row.meter, usagePage: { url: '', label: 'View usage' } } }} />);
    expect(screen.queryByRole('link')).toBeNull();
    const fallback = screen.getByText('Provider website');
    expect(fallback.tagName).toBe('SPAN');
    expect(fallback.querySelector('svg')).toBeNull();
  });

  it('renders zero quota, spend, explicit state, reset pill and last-known stamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-31T12:00:00Z'));
    render(<UsageCard row={row} />);
    expect(screen.getByText('0.0%')).toBeTruthy();
    expect(screen.queryByText('USD 0.00')).toBeNull();
    expect(screen.getByText('USD 12.00')).toBeTruthy();
    expect(screen.getByText('Unlimited')).toBeTruthy();
    expect(screen.getByTestId('usage-reset').textContent).toBe('1d');
    expect(screen.queryByText(/Resets:/)).toBeNull();
    expect(screen.getByText(/Last known value/)).toBeTruthy();
  });

  it('draws the reset as a clock chip in the value cluster beside the percentage', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T20:00:00Z'));
    const resetsAt = '2026-12-09T20:12:30Z';
    render(<UsageCard row={card(() => ({ meter: { ...row.meter, usage: { ...row.meter.usage!, windows: [{ label: '5-hour', usedPercent: 40, resetsAt }] } } }))} />);
    const reset = screen.getByTestId('usage-reset');
    expect(reset.textContent).toBe('12m');
    expect(reset.querySelector('svg')).not.toBeNull();
    expect(reset.tagName).toBe('TIME');
    expect(reset.getAttribute('datetime')).toBe(new Date(resetsAt).toISOString());
    expect(reset.getAttribute('title')).toBe(`Resets ${new Date(resetsAt).toLocaleString()}`);
    expect(reset.getAttribute('aria-label')).toBe(`resets in 12m, at ${new Date(resetsAt).toLocaleString()}`);
    const labelRow = screen.getByTestId('usage-label-row');
    expect(screen.getByTestId('usage-value-cluster').contains(reset)).toBe(true);
    expect(labelRow.contains(reset)).toBe(true);
    expect(labelRow.contains(screen.getByText('40.0%'))).toBe(true);
    expect(screen.queryByText(/Resets:/)).toBeNull();
  });

  it('keeps counting down and removes the reset pill once the reset passes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T20:00:00Z'));
    render(<UsageCard row={card(() => ({ meter: { ...row.meter, usage: { ...row.meter.usage!, windows: [{ label: '5-hour', usedPercent: 40, resetsAt: '2026-12-09T20:12:30Z' }] } } }))} />);
    expect(screen.getByTestId('usage-reset').textContent).toBe('12m');
    act(() => { vi.advanceTimersByTime(31_000); });
    expect(screen.getByTestId('usage-reset').textContent).toBe('11m');
    act(() => { vi.advanceTimersByTime(11 * 60_000); });
    expect(screen.getByTestId('usage-reset').textContent).toBe('<1m');
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.queryByTestId('usage-reset')).toBeNull();
  });

  it.each([
    ['missing', null],
    ['in the past', '2026-12-09T19:00:00Z'],
    ['unparsable', 'not-a-date'],
  ])('shows no reset pill when the reset is %s', (_case, resetsAt) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T20:00:00Z'));
    render(<UsageCard row={card(() => ({ meter: { ...row.meter, usage: { ...row.meter.usage!, windows: [{ label: '5-hour', usedPercent: 40, resetsAt }] } } }))} />);
    expect(screen.queryByTestId('usage-reset')).toBeNull();
    expect(screen.queryByText(/Resets/)).toBeNull();
  });

  it('marks the monthly period on an explicit metered amount and aligns its reset pill and amounts', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-16T12:00:00Z'));
      render(<UsageCard row={{ ...row, meter: { ...row.meter, usage: { ...row.meter.usage!, windows: [], meters: [{ state: 'metered', amount: { used: 25, limit: 100, remaining: 75, unit: 'USD', usedPercent: 25, resetsAt: '2026-11-01T00:00:00Z' } }] } } }} />);
      expect(screen.getByText('USD 25.00')).toBeTruthy();
      expect(screen.getByText('USD 100.00')).toBeTruthy();
      expect(screen.getByText('USD 75.00')).toBeTruthy();
      const pace = document.querySelector('.usage-pace') as HTMLElement | null;
      expect(pace).not.toBeNull();
      expect(pace!.getAttribute('role')).toBe('img');
      expect(pace!.getAttribute('aria-label')).toBe('Period 50% elapsed');
      expect(pace!.getAttribute('title')).toBe('Period 50% elapsed');
      expect(parseFloat(pace!.style.left)).toBeCloseTo(50, 1);
      const reset = screen.getByTestId('usage-reset');
      expect(reset.textContent).toBe('15d 12h');
      expect(screen.getByText('Usage').closest('[data-testid="usage-label-row"]')!.contains(reset)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the reset pill on its own row when an amount has no percentage', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-16T12:00:00Z'));
    render(<UsageCard row={{ ...row, meter: { ...row.meter, usage: { ...row.meter.usage!, windows: [], meters: [{ state: 'no_individual_limit', amount: { used: 25, limit: null, remaining: null, unit: 'USD', usedPercent: null, resetsAt: '2026-10-16T14:01:00Z' } }] } } }} />);
    const reset = screen.getByTestId('usage-reset');
    expect(reset.textContent).toBe('2h 1m');
    expect(reset.closest('.usage-reset-row')).not.toBeNull();
    expect(screen.queryByText(/Resets:/)).toBeNull();
  });

  it('draws the weekly pace tick with accessible text and hides it when pace is unknown', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T20:00:00Z'));
    const { unmount } = render(<UsageCard row={card(() => ({ meter: { ...row.meter, usage: { ...row.meter.usage!, windows: [{ label: 'Weekly', usedPercent: 15, resetsAt: '2026-12-12T00:48:00Z' }] } } }))} />);
    const tick = screen.getByTestId('usage-pace-tick');
    expect(parseFloat(tick.style.left)).toBeCloseTo(68.5, 0);
    expect(tick.getAttribute('title')).toBe('Period 69% elapsed');
    expect(tick.getAttribute('role')).toBe('img');
    unmount();

    render(<UsageCard row={card(() => ({ meter: { ...row.meter, usage: { ...row.meter.usage!, windows: [{ label: 'Fortnightly', usedPercent: 15, resetsAt: '2026-12-12T00:48:00Z' }] } } }))} />);
    expect(screen.queryByTestId('usage-pace-tick')).toBeNull();
  });

  it('keeps readings on failed forced refresh and retries successfully', async () => {
    vi.mocked(getUsage).mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error('Desktop unavailable')).mockResolvedValueOnce([]);
    const onNavigate = vi.fn();
    render(<UsageScreen onNavigate={onNavigate} onAuthFailed={vi.fn()} />);
    await screen.findByText('Claude');
    fireEvent.click(screen.getByText('Refresh'));
    await screen.findByRole('alert');
    expect(screen.getByText('Claude')).toBeTruthy();
    expect(getUsage).toHaveBeenLastCalledWith(true, expect.any(AbortSignal));
    fireEvent.click(screen.getByText('Refresh'));
    await screen.findByText('No usage meters available');
    expect(screen.getByText('Enable providers and sign in on the desktop.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    expect(Array.from(nav.querySelectorAll('button'), (b) => b.textContent)).toEqual(['Agents', 'Capture', 'Usage']);
    expect(nav.querySelector('button[aria-current="page"]')?.textContent).toBe('Usage');
    fireEvent.click(within(nav).getByRole('button', { name: 'Agents' }));
    expect(onNavigate).toHaveBeenCalledWith('agents');
  });

  it('shows a recoverable cold failure and delegates rejected sessions', async () => {
    vi.mocked(getUsage).mockRejectedValue(new Error('Unavailable'));
    const auth = vi.fn();
    render(<UsageScreen onNavigate={vi.fn()} onAuthFailed={auth} />);
    await screen.findByText('Could not load usage');
    expect(screen.getByText('Tap Refresh to try again.')).toBeTruthy();
    vi.mocked(isAuthError).mockReturnValue(true);
    fireEvent.click(screen.getByText('Refresh'));
    await waitFor(() => expect(auth).toHaveBeenCalledOnce());
  });

  it('cancels a manual refresh when leaving the page', async () => {
    let resolve!: (rows: MobileProviderUsage[]) => void;
    vi.mocked(getUsage).mockResolvedValueOnce([row]).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const auth = vi.fn();
    const view = render(<UsageScreen onNavigate={vi.fn()} onAuthFailed={auth} />);
    await screen.findByText('Claude');
    fireEvent.click(screen.getByText('Refresh'));
    const signal = vi.mocked(getUsage).mock.calls[1][1]!;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => resolve([]));
    expect(auth).not.toHaveBeenCalled();
  });
});
