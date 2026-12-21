/**
 * Tests for `<UsagePanel>` — the read-only per-provider Usage Meter
 * row on the Probe Panel's new "Usage" tab (issue #601).
 *
 * These cases are lifted from `account-card.test.tsx` because the meter
 * rendering moves out of `AccountCard` (which stays a settings-side
 * credential/editor card) and into a dedicated read-only surface. The
 * contracts preserved verbatim:
 *   - 0% renders as a real figure, not N/A (issue #537 regression)
 *   - a plan account renders % bars; pay-as-you-go renders a balance;
 *     a provider may carry BOTH and the row shows all of them
 *     (issue #574 AC3; also fixed the MiniMax payg-XOR bug)
 *   - "Usage not tracked" is the explicit state for a Generic provider
 *     (issue #574 AC4), not an empty gauge or misleading error
 *   - "Disabled" is the state when the underlying account is disabled
 *
 * New contracts added for the glanceable surface:
 *   - the row joins an account by id (so the name + icon appear with
 *     the meter, instead of the meter floating bare)
 *   - the Refresh button is wired (the tab owns refresh; the panel
 *     only renders the affordance — but a per-row refresh is also
 *     allowed via prop)
 *   - the panel has NO credential editor, enable toggle, or Remove
 *     button — those live on the Settings-side AccountCard.
 */

import { describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UsagePanel, UsageBar, BalanceCard, ExplicitUsageMeter } from '../../src/components/AppSettings/UsageRender';
import type { ProviderAccount, ProviderMeters, ProviderUsage } from '../../src/lib/tauri';
import { isClaudeCompatibleId } from '../../src/lib/providerClassification';

const { openUrlMock } = vi.hoisted(() => ({
  openUrlMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: openUrlMock }));

// Mirror the backend's derivation (preferences::is_claude_compatible_id):
// every account except the self-authenticating built-ins is
// Claude-compatible. Used to drive the "No API key" vs "Not logged in"
// copy in the "not logged in" branch.
function account(over: Partial<ProviderAccount> = {}): ProviderAccount {
  const id = over.id ?? 'anthropic';
  return {
    id: 'anthropic',
    name: 'Anthropic / Claude',
    enabled: true,
    billing_mode: 'plan',
    claude_compatible: isClaudeCompatibleId(id),
    api_key: null,
    ...over,
  };
}

function usage(over: Partial<ProviderUsage> = {}): ProviderUsage {
  return { provider: 'anthropic', loggedIn: true, windows: [], balance: null, meters: [], detail: null, error: null, ...over };
}

function meter(over: Partial<ProviderMeters> = {}): ProviderMeters {
  return { provider: 'anthropic', usageTracked: true, usage: null, ...over };
}

describe('UsageBar (extracted, was on AccountCard)', () => {
  it.each([0, 39, 100])('renders Command Code Monthly at %s percent with reset and separate credits', (percent) => {
    const resetsAt = new Date(Date.now() + 9 * 24 * 3600_000 + 60_000).toISOString();
    render(
      <UsagePanel
        account={account({ id: 'commandcode', name: 'Command Code' })}
        meter={meter({ provider: 'commandcode', usage: usage({
          provider: 'commandcode',
          windows: [
            { label: '5-hour', usedPercent: 10, resetsAt: null },
            { label: 'Weekly', usedPercent: 20, resetsAt: null },
            { label: 'Monthly', usedPercent: percent, resetsAt },
          ],
          detail: 'Additional credits: USD 5.00',
        }) })}
      />,
    );
    expect(screen.getByText('Monthly')).toBeTruthy();
    expect(screen.getByText(`${percent.toFixed(1)}%`)).toBeTruthy();
    expect(screen.getByTestId('usage-reset').textContent).toBe('9d');
    expect(screen.getByText('5-hour')).toBeTruthy();
    expect(screen.getByText('Weekly')).toBeTruthy();
    expect(screen.getByText('Additional credits: USD 5.00')).toBeTruthy();
    expect(screen.queryByText('Balance remaining')).toBeNull();
    expect(screen.queryByText('Unavailable')).toBeNull();
  });

  it('renders 0% used as a real figure, not N/A', () => {
    render(<UsageBar window={{ label: 'Claude Sonnet 4.6 (Thinking)', usedPercent: 0, resetsAt: null }} />);
    expect(screen.getByText('0.0%')).toBeTruthy();
    expect(screen.queryByText('N/A')).toBeNull();
  });

  it('renders a known non-zero percentage', () => {
    render(<UsageBar window={{ label: 'Gemini 3.5 Flash (Medium)', usedPercent: 20, resetsAt: null }} />);
    expect(screen.getByText('20.0%')).toBeTruthy();
  });

  it('shows Unavailable only when usedPercent is genuinely unknown (null)', () => {
    render(<UsageBar window={{ label: 'Unknown', usedPercent: null, resetsAt: null }} />);
    expect(screen.getByText('Unavailable')).toBeTruthy();
  });
});

describe('UsageBar reset countdown on the label row', () => {
  const HOUR = 3600_000;

  it('shows the countdown in the label row, with the full reset time in its name and no separate line', () => {
    const resetsAt = new Date(Date.now() + 3 * HOUR + 12 * 60_000 + 30_000).toISOString();
    render(<UsageBar window={{ label: 'Gemini Models — 5-hour', usedPercent: 0.3, resetsAt }} />);
    const reset = screen.getByTestId('usage-reset');
    expect(reset.textContent).toBe('3h 12m');
    expect(reset.getAttribute('aria-label')).toContain(new Date(resetsAt).toLocaleString());
    expect(reset.getAttribute('title')).toBeNull();
    const labelRow = screen.getByText('Gemini Models — 5-hour').closest('[data-testid="usage-label-row"]');
    expect(labelRow).not.toBeNull();
    expect(labelRow!.contains(reset)).toBe(true);
    expect(labelRow!.contains(screen.getByText('0.3%'))).toBe(true);
    expect(screen.queryByText(/Resets:/)).toBeNull();
  });

  it('draws the countdown as a clock chip in the value cluster, clear of the label', () => {
    const resetsAt = new Date(Date.now() + 3 * HOUR + 12 * 60_000 + 30_000).toISOString();
    render(<UsageBar window={{ label: 'Claude Sonnet 4.6 (Thinking)', usedPercent: 40, resetsAt }} />);
    const reset = screen.getByTestId('usage-reset');
    expect(screen.getByTestId('usage-value-cluster').contains(reset)).toBe(true);
    expect(reset.querySelector('svg')).not.toBeNull();
    expect(reset.textContent).toBe('3h 12m');
    const labelRow = screen.getByTestId('usage-label-row');
    expect(labelRow.children).toHaveLength(2);
    expect(labelRow.children[0].textContent).toBe('Claude Sonnet 4.6 (Thinking)');
  });

  it('keeps counting down while mounted and disappears once the reset passes', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-09T20:00:00Z'));
      render(<UsageBar window={{ label: '5-hour', usedPercent: 40, resetsAt: '2026-12-09T20:12:30Z' }} />);
      expect(screen.getByTestId('usage-reset').textContent).toBe('12m');
      act(() => { vi.advanceTimersByTime(31_000); });
      expect(screen.getByTestId('usage-reset').textContent).toBe('11m');
      act(() => { vi.advanceTimersByTime(11 * 60_000); });
      expect(screen.getByTestId('usage-reset').textContent).toBe('<1m');
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(screen.queryByTestId('usage-reset')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('schedules no timer when the reset is under a second away and nothing is shown', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-09T20:00:00Z'));
      render(<UsageBar window={{ label: '5-hour', usedPercent: 40, resetsAt: '2026-12-09T20:00:00.500Z' }} />);
      expect(screen.queryByTestId('usage-reset')).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exposes the countdown and the absolute reset time to assistive technology', () => {
    const resetsAt = new Date(Date.now() + 5 * HOUR + 90_000).toISOString();
    render(<UsageBar window={{ label: '5-hour', usedPercent: 40, resetsAt }} />);
    const reset = screen.getByTestId('usage-reset');
    expect(reset.tagName).toBe('TIME');
    expect(reset.getAttribute('datetime')).toBe(new Date(resetsAt).toISOString());
    expect(reset.getAttribute('aria-label')).toBe(`resets in 5h 1m, at ${new Date(resetsAt).toLocaleString()}`);
  });

  it.each([
    ['missing', null],
    ['in the past', new Date(Date.now() - HOUR).toISOString()],
    ['unparsable', 'not-a-date'],
  ])('shows no countdown when the reset is %s', (_case, resetsAt) => {
    render(<UsageBar window={{ label: '5-hour', usedPercent: 40, resetsAt }} />);
    expect(screen.queryByTestId('usage-reset')).toBeNull();
    expect(screen.queryByText(/Resets/)).toBeNull();
  });
});

describe('UsageBar pace tick (period progress)', () => {
  const HOUR = 3600_000;
  const DAY = 24 * HOUR;

  function tickLeft(window: { label: string; usedPercent: number | null; resetsAt: string | null }) {
    render(<UsageBar window={window} />);
    return screen.getByTestId('usage-pace-tick');
  }

  it('marks ~22% elapsed on a 5-hour window with 3.9h left', () => {
    const resetsAt = new Date(Date.now() + 3.9 * HOUR).toISOString();
    const tick = tickLeft({ label: '5-hour', usedPercent: 68, resetsAt });
    expect(parseFloat(tick.style.left)).toBeCloseTo(22, 0);
    expect(tick.getAttribute('title')).toBe('Period 22% elapsed');
    expect(tick.getAttribute('role')).toBe('img');
    expect(tick.getAttribute('aria-label')).toBe('Period 22% elapsed');
  });

  it('marks the trailing period on an Antigravity suffixed window', () => {
    const resetsAt = new Date(Date.now() + 2.2 * DAY).toISOString();
    const tick = tickLeft({ label: 'Gemini Models — Weekly', usedPercent: 15, resetsAt });
    expect(parseFloat(tick.style.left)).toBeCloseTo(68.6, 0);
    expect(tick.getAttribute('title')).toBe('Period 69% elapsed');
  });

  it('marks ~69% elapsed on a Weekly window with 2.2d left', () => {
    const resetsAt = new Date(Date.now() + 2.2 * DAY).toISOString();
    const tick = tickLeft({ label: 'Weekly', usedPercent: 15, resetsAt });
    expect(parseFloat(tick.style.left)).toBeCloseTo(68.6, 0);
    expect(tick.getAttribute('title')).toBe('Period 69% elapsed');
  });

  it('hides the tick when resetsAt is missing', () => {
    render(<UsageBar window={{ label: '5-hour', usedPercent: 40, resetsAt: null }} />);
    expect(screen.queryByTestId('usage-pace-tick')).toBeNull();
  });

  it('hides the tick when the label has no known duration', () => {
    const resetsAt = new Date(Date.now() + HOUR).toISOString();
    render(<UsageBar window={{ label: 'Fortnightly', usedPercent: 40, resetsAt }} />);
    expect(screen.queryByTestId('usage-pace-tick')).toBeNull();
  });

  it.each([
    'Claude Sonnet 4.6 (Thinking)',
    'Gemini (all models)',
    'GPT-OSS 120B',
    'Grok Build Quota',
    'Fast Requests',
  ])('keeps model and non-period labels tick-free even with a valid reset (%s)', (label) => {
    const resetsAt = new Date(Date.now() + HOUR).toISOString();
    render(<UsageBar window={{ label, usedPercent: 40, resetsAt }} />);
    expect(screen.queryByTestId('usage-pace-tick')).toBeNull();
  });

  it.each(['not-a-date', ''])('hides the tick when resetsAt is unparsable (%s)', (resetsAt) => {
    render(<UsageBar window={{ label: '5-hour', usedPercent: 40, resetsAt }} />);
    expect(screen.queryByTestId('usage-pace-tick')).toBeNull();
  });

  it.each([
    ['in the past', -HOUR],
    ['beyond the inferred duration (stale reset)', 6 * HOUR],
  ])('hides the tick when the reset is %s', (_case, offsetMs) => {
    const resetsAt = new Date(Date.now() + offsetMs).toISOString();
    render(<UsageBar window={{ label: '5-hour', usedPercent: 40, resetsAt }} />);
    expect(screen.queryByTestId('usage-pace-tick')).toBeNull();
  });
});

describe('BalanceCard (extracted, was on AccountCard)', () => {
  it('renders remaining balance and monthly spend with the currency', () => {
    render(<BalanceCard balance={{ remaining: 42.5, monthlySpend: 7.25, currency: 'USD' }} />);
    expect(screen.getByText('USD 42.50')).toBeTruthy();
    expect(screen.getByText('USD 7.25')).toBeTruthy();
    expect(screen.getByText('Balance remaining')).toBeTruthy();
    expect(screen.getByText('Spent this month')).toBeTruthy();
  });

  it('omits the spend row when monthlySpend is null', () => {
    render(<BalanceCard balance={{ remaining: 100, monthlySpend: null, currency: 'CNY' }} />);
    expect(screen.getByText('CNY 100.00')).toBeTruthy();
    expect(screen.queryByText('Spent this month')).toBeNull();
  });
});

describe('UsagePanel (issue #601 read-only surface)', () => {
  it('uses the backend usage page and opens it in the system browser on keyboard activation', async () => {
    const usagePage = { url: 'https://provider.example/account/usage', label: 'View usage' };
    const user = userEvent.setup();
    openUrlMock.mockClear();
    render(<UsagePanel account={account()} meter={meter({ usage: usage(), usagePage })} />);

    const link = screen.getByRole('link', { name: 'View usage for Anthropic / Claude on provider website' });
    expect(link.getAttribute('href')).toBe(usagePage.url);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    await user.tab();
    expect(document.activeElement).toBe(link);
    await user.keyboard('{Enter}');
    expect(openUrlMock).toHaveBeenCalledExactlyOnceWith(usagePage.url);
  });

  it.each([undefined, null, { url: '', label: 'View usage' }])('omits the link when usagePage is %s', (usagePage) => {
    render(<UsagePanel account={account()} meter={meter({ usage: usage(), usagePage })} />);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each(['Usage guide', 'Open console', 'Manage plan'])('names the fallback destination as %s via its accessible name', (label) => {
    render(<UsagePanel account={account()} meter={meter({ usagePage: { url: 'https://provider.example/', label } })} />);
    // The link body is the external-link icon — the destination travels in
    // the accessible name and the hover tooltip, never as visible text.
    const link = screen.getByRole('link', { name: `${label} for Anthropic / Claude on provider website` });
    expect(link.textContent).toBe('');
    const icon = link.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute('class')).toContain('h-[12px]');
    expect(icon?.getAttribute('class')).toContain('w-[12px]');
    expect(link.className).toContain('h-[24px]');
    expect(link.className).toContain('w-[24px]');
    expect(link.getAttribute('title')).toBe(`${label} — opens in your browser`);
  });

  it('puts the usage-page link in the header row beside the provider name, not below the meter', () => {
    // Vertical space contract: the link must not add a row of its own to
    // the panel. The header row is the flex container that holds both the
    // provider name and the link; the meter body is a later sibling of it.
    render(
      <UsagePanel
        account={account({ name: 'MiniMax' })}
        meter={meter({
          usagePage: { url: 'https://platform.minimax.io/console/plan', label: 'View usage' },
          usage: usage({ windows: [{ label: '5-hour', usedPercent: 1, resetsAt: null }] }),
        })}
      />,
    );
    const link = screen.getByRole('link', { name: /View usage for/ });
    const header = screen.getByTestId('usage-panel-header');
    // Same row as the provider name…
    expect(header.querySelector('[title="MiniMax"]')).not.toBeNull();
    expect(header.contains(link)).toBe(true);
    // …while the meter body is a later sibling of that row, not inside it.
    expect(header.contains(screen.getByText('5-hour'))).toBe(false);
  });

  it.each([
    { usage: usage({ error: 'Request failed' }) },
    { usage: usage({ loggedIn: false }) },
    { usage: usage(), cachedAt: 1_790_000_000 },
    { usage: null },
  ])('keeps the provider page available when the reading is incomplete or cached: %s', (reading) => {
    render(<UsagePanel account={account()} meter={meter({ ...reading, usagePage: { url: 'https://claude.ai/settings/usage', label: 'View usage' } })} />);
    expect(screen.getByRole('link').getAttribute('href')).toBe('https://claude.ai/settings/usage');
  });

  it('renders percentage bars for a plan account', () => {
    render(
      <UsagePanel
        account={account({ billing_mode: 'plan' })}
        meter={meter({ usage: usage({ windows: [{ label: '5-hour', usedPercent: 41, resetsAt: null }] }) })}
      />,
    );
    expect(screen.getByText('41.0%')).toBeTruthy();
    expect(screen.queryByText('Balance remaining')).toBeNull();
  });

  it('renders a cash-balance card for a pay-as-you-go account', () => {
    render(
      <UsagePanel
        account={account({ id: 'minimax', name: 'MiniMax', billing_mode: 'pay_as_you_go' })}
        meter={meter({
          provider: 'minimax',
          usage: usage({ provider: 'minimax', balance: { remaining: 12.34, monthlySpend: 1.5, currency: 'USD' } }),
        })}
      />,
    );
    expect(screen.getByText('USD 12.34')).toBeTruthy();
    expect(screen.queryByText(/%$/)).toBeNull();
  });

  it('shows "Unavailable" when a logged-in account has no meters yet', () => {
    // Meters render by what's present, not by billing mode (#574): no
    // windows and no balance → a neutral placeholder.
    render(
      <UsagePanel
        account={account({ id: 'minimax', name: 'MiniMax', billing_mode: 'pay_as_you_go' })}
        meter={meter({ provider: 'minimax', usage: usage({ provider: 'minimax', balance: null }) })}
      />,
    );
    expect(screen.getByText('Unavailable')).toBeTruthy();
  });

  it('shows "Unavailable" when balance is zero and there is no spend (would render empty box otherwise)', () => {
    // A fresh Codex-Business wallet whose /wham/usage returns
    // `{ credits: { balance: 0 } }` arrives as balance != null with
    // remaining === 0 and monthlySpend === null. The BalanceCard returns
    // null in that case, but the panel still needs to render the
    // "Unavailable" fallback rather than an empty box. Pin the
    // interaction between the two predicates.
    render(
      <UsagePanel
        account={account({ id: 'codex' })}
        meter={meter({
          provider: 'codex',
          usage: usage({ provider: 'codex', balance: { remaining: 0, monthlySpend: null, currency: 'credits' } }),
        })}
      />,
    );
    expect(screen.getByText('Unavailable')).toBeTruthy();
    expect(screen.queryByText(/0\.00 credits/)).toBeNull();
  });

  it('renders both quota windows and a cash balance together (#574 AC3)', () => {
    render(
      <UsagePanel
        account={account({ id: 'anthropic' })}
        meter={meter({
          usage: usage({
            windows: [{ label: '5-hour', usedPercent: 41, resetsAt: null }],
            balance: { remaining: 12.34, monthlySpend: null, currency: 'USD' },
          }),
        })}
      />,
    );
    expect(screen.getByText('41.0%')).toBeTruthy();
    expect(screen.getByText('USD 12.34')).toBeTruthy();
  });

  it('shows "Usage not tracked" for a Generic provider (#574 AC4)', () => {
    render(
      <UsagePanel
        account={account({ id: 'deepseek', name: 'DeepSeek' })}
        meter={meter({ provider: 'deepseek', usage: null, usageTracked: false })}
      />,
    );
    expect(screen.getByText('Usage not tracked')).toBeTruthy();
    expect(screen.queryByText('Unable to load usage data')).toBeNull();
  });

  it('shows "Disabled" when the account is disabled', () => {
    render(
      <UsagePanel
        account={account({ enabled: false })}
        meter={meter({ usage: null })}
      />,
    );
    expect(screen.getByText('Disabled')).toBeTruthy();
  });

  it('shows "No API key" for a keyed-but-logged-out provider', () => {
    render(
      <UsagePanel
        account={account({ id: 'minimax', name: 'MiniMax', billing_mode: 'pay_as_you_go' })}
        meter={meter({
          provider: 'minimax',
          usage: usage({ provider: 'minimax', loggedIn: false }),
        })}
      />,
    );
    expect(screen.getByText('No API key')).toBeTruthy();
    expect(screen.getByText(/Enter an API key for MiniMax above/i)).toBeTruthy();
  });

  it('shows "Not logged in" for a native-but-logged-out provider', () => {
    render(
      <UsagePanel
        account={account({ id: 'anthropic' })}
        meter={meter({ usage: usage({ loggedIn: false }) })}
      />,
    );
    expect(screen.getByText('Not logged in')).toBeTruthy();
    expect(screen.getByText(/Run the Anthropic \/ Claude CLI login first/i)).toBeTruthy();
  });

  it('surfaces a usage.error as a red message', () => {
    render(
      <UsagePanel
        account={account({ id: 'anthropic' })}
        meter={meter({ usage: usage({ error: 'Token expired' }) })}
      />,
    );
    expect(screen.getByText('Token expired')).toBeTruthy();
  });

  it('shows the provider name next to the meter (the glance contract)', () => {
    render(
      <UsagePanel
        account={account({ id: 'anthropic', name: 'Anthropic / Claude' })}
        meter={meter({ usage: usage({ windows: [{ label: '5-hour', usedPercent: 10, resetsAt: null }] }) })}
      />,
    );
    expect(screen.getByText('Anthropic / Claude')).toBeTruthy();
  });

  it('does NOT render an edit-credentials button (read-only surface)', () => {
    render(
      <UsagePanel
        account={account({ id: 'kimi', name: 'Kimi', billing_mode: 'pay_as_you_go' })}
        meter={meter({ provider: 'kimi', usage: usage({ provider: 'kimi' }) })}
      />,
    );
    // The Settings-side AccountCard keeps the credentials editor; the glance
    // surface (#601) is read-only.
    expect(screen.queryByRole('button', { name: /edit credentials/i })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /enable/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /remove/i })).toBeNull();
  });

  it('calls onRefresh when the row-level Refresh button is clicked', async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <UsagePanel
        account={account({ id: 'anthropic' })}
        meter={meter({ usage: usage() })}
        onRefresh={onRefresh}
      />,
    );
    await user.click(screen.getByRole('button', { name: /refresh usage for/i }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

describe('ExplicitUsageMeter (issue #1671 states)', () => {
  const amount = {
    used: 25,
    limit: 100,
    remaining: 75,
    unit: 'USD',
    usedPercent: 25,
    resetsAt: '2026-10-01T00:00:00Z',
  };

  it('renders every available capped-budget field, including valid zero values', () => {
    render(<ExplicitUsageMeter meter={{ state: 'metered', amount: { ...amount, used: 0, usedPercent: 0 } }} />);
    expect(screen.getByText('USD 0.00')).toBeTruthy();
    expect(screen.getByText('USD 100.00')).toBeTruthy();
    expect(screen.getByText('USD 75.00')).toBeTruthy();
    expect(screen.getByText('0.0%')).toBeTruthy();
  });

  it('shows the reset countdown on the Usage label row of a capped amount', () => {
    const resetsAt = new Date(Date.now() + 2 * 24 * 3600_000 + 5 * 3600_000 + 60_000).toISOString();
    render(<ExplicitUsageMeter meter={{ state: 'metered', amount: { ...amount, resetsAt } }} />);
    const reset = screen.getByTestId('usage-reset');
    expect(reset.textContent).toBe('2d 5h');
    expect(reset.getAttribute('aria-label')).toContain(new Date(resetsAt).toLocaleString());
    expect(reset.getAttribute('title')).toBeNull();
    const labelRow = screen.getByText('Usage').closest('[data-testid="usage-label-row"]');
    expect(labelRow!.contains(reset)).toBe(true);
    expect(screen.queryByText(/Resets:/)).toBeNull();
  });

  it('shows the reset countdown on its own row for an amount without a percentage', () => {
    const resetsAt = new Date(Date.now() + 2 * 3600_000 + 90_000).toISOString();
    render(<ExplicitUsageMeter meter={{ state: 'no_individual_limit', amount: { ...amount, limit: null, remaining: null, usedPercent: null, resetsAt } }} />);
    expect(screen.getByTestId('usage-reset').textContent).toBe('2h 1m');
    expect(screen.queryByText(/Resets:/)).toBeNull();
  });

  it('shows no countdown for an amount whose reset has passed', () => {
    render(<ExplicitUsageMeter meter={{ state: 'metered', amount: { ...amount, resetsAt: new Date(Date.now() - 3600_000).toISOString() } }} />);
    expect(screen.queryByTestId('usage-reset')).toBeNull();
    expect(screen.queryByText(/Resets/)).toBeNull();
  });

  it('renders uncapped spend without inventing a limit', () => {
    render(<ExplicitUsageMeter meter={{ state: 'no_individual_limit', amount: { ...amount, limit: null, remaining: null, usedPercent: null } }} />);
    expect(screen.getByText('USD 25.00')).toBeTruthy();
    expect(screen.getByText('No individual limit')).toBeTruthy();
    expect(screen.queryByText('Limit')).toBeNull();
  });

  it('marks the monthly period on a metered amount with a reset', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-16T12:00:00Z'));
      render(<ExplicitUsageMeter meter={{ state: 'metered', amount: { ...amount, resetsAt: '2026-11-01T00:00:00Z' } }} />);
      const tick = screen.getByTestId('usage-pace-tick');
      expect(parseFloat(tick.style.left)).toBeCloseTo(50, 1);
      expect(tick.getAttribute('title')).toBe('Period 50% elapsed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the period marker when the amount has no reset', () => {
    render(<ExplicitUsageMeter meter={{ state: 'metered', amount: { ...amount, resetsAt: null } }} />);
    expect(screen.queryByTestId('usage-pace-tick')).toBeNull();
  });

  it.each([
    [{ state: 'unlimited' } as const, 'Unlimited'],
    [{ state: 'managed_externally', platform: 'AWS Bedrock' } as const, 'Managed by AWS Bedrock'],
    [{ state: 'unavailable' } as const, 'Unavailable'],
  ])('renders %s as explicit copy', (meterState, label) => {
    render(<ExplicitUsageMeter meter={meterState} />);
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('does NOT render the provider plan label (glanceable noise — user does not find it actionable)', () => {
    render(
      <UsagePanel
        account={account({ name: 'Claude' })}
        meter={meter({ usage: usage() })}
      />,
    );
    expect(screen.queryByText(/Plan:/)).toBeNull();
  });

  it('keeps long billing-source text wrappable at 240px (separate from the removed plan label)', () => {
    const { container } = render(
      <div style={{ width: 240 }}>
        <UsagePanel
          account={account({ name: 'Claude' })}
          meter={meter({
            usage: usage({
              meters: [{ state: 'managed_externally', platform: 'A very long external cloud billing platform name' }],
            }),
          })}
        />
      </div>,
    );
    const managed = screen.getByTestId('usage-state-managed-externally');
    expect(managed.classList.contains('break-words')).toBe(true);
    expect(container.querySelector('.truncate [data-testid="usage-state-managed-externally"]')).toBeNull();
  });
});

/**
 * Last-known fallback (ADR-0037). A meter whose provider had no usable
 * credential this round is served from the durable last-known store — the row
 * stays visible, but it must be unmistakably labelled as a *remembered*
 * reading, never presented as live.
 */
describe('LastKnownNote (last-known fallback, ADR-0037)', () => {
  const FETCHED_AT_SECS = Math.floor(Date.parse('2026-09-17T09:00:00Z') / 1000);
  const THREE_DAYS_LATER = new Date('2026-09-20T09:00:00Z');

  function renderPanel(over: Partial<ProviderMeters>) {
    return render(
      <UsagePanel
        account={account({ id: 'grok', name: 'Grok' })}
        meter={meter({ provider: 'grok', ...over })}
      />,
    );
  }

  function rememberedReading(): ProviderUsage {
    return usage({
      provider: 'grok',
      windows: [{ label: 'Weekly', usedPercent: 72.5, resetsAt: null }],
    });
  }

  it('labels a cached reading with how long ago it was fetched', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(THREE_DAYS_LATER);
      renderPanel({ cachedAt: FETCHED_AT_SECS, usage: rememberedReading() });

      const note = screen.getByTestId('usage-last-known');
      expect(note.textContent).toBe('Last known value · 3d ago');
      // Raw value kept on a data attribute so tests/CSS never depend on prose.
      expect(note.getAttribute('data-cached-at')).toBe(String(FETCHED_AT_SECS));
      // The remembered numbers still render — that is the point of the fallback.
      expect(screen.getByText('Weekly')).toBeTruthy();
      expect(screen.getByText('72.5%')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a live reading unlabelled', () => {
    renderPanel({ usage: rememberedReading() });
    expect(screen.queryByTestId('usage-last-known')).toBeNull();
  });

  it('still says the row is last known when the remembered reading renders nothing', () => {
    // `cachedAt` sits outside the `hasMeters` guard deliberately: a fallback row
    // must admit what it is even when the remembered reading is empty.
    renderPanel({ cachedAt: FETCHED_AT_SECS, usage: usage({ provider: 'grok' }) });
    expect(screen.getByText('Unavailable')).toBeTruthy();
    expect(screen.getByTestId('usage-last-known')).toBeTruthy();
  });

  it('badges the row header as cached with the fetch instant on hover', () => {
    renderPanel({ cachedAt: FETCHED_AT_SECS, usage: rememberedReading() });

    const badge = screen.getByTestId('usage-cached-badge');
    expect(badge.textContent).toBe('Cached');
    expect(badge.getAttribute('title')).toBe(
      `Last updated ${new Date(FETCHED_AT_SECS * 1000).toLocaleString()}`,
    );
  });

  it('leaves a live row header unbadged', () => {
    renderPanel({ usage: rememberedReading() });
    expect(screen.queryByTestId('usage-cached-badge')).toBeNull();
  });
});
