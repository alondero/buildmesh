/**
 * `<UsageBar>` / `<BalanceCard>` / `<UsagePanel>` — the read-only Usage
 * Meter primitives shared by the Probe Panel's "Usage" tab (issue #601)
 * and the legacy Settings-side accounts panel.
 *
 * Extracted from `AppSettingsModal.tsx` (issue #601) so the glanceable
 * surface can live outside the Settings modal. Detection-gating logic
 * stays unchanged: native harnesses' subscription meters only show
 * when the harness is installed; keyed providers' meters only show
 * when the account is enabled (issue #574).
 *
 * What lives here:
 *   - `UsageBar`     — single `UsageWindow` → labeled fill bar (#537)
 *   - `BalanceCard`  — single `BillingBalance` → two-row wallet readout
 *   - `ExplicitUsageMeter` — capped, uncapped, unlimited, external, unavailable
 *   - `LastKnownNote` — "this meter is a cached reading, not a live one" caption
 *   - header `Cached` badge — same signal at the row title, with the absolute
 *     fetch instant on hover (`title`)
 *   - `UsagePanel`   — one provider's row on the glanceable surface
 *                      (icon + name + optional external-link usage-page button +
 *                      optional Refresh + meter body)
 *
 * What's NOT here: any edit affordance (enable toggle, credential editor,
 * Remove). Those live on the Settings-side `AccountCard`. This split is
 * the issue #601 contract — the Usage surface is read-only, the Settings
 * surface is config-only.
 */

import { useEffect, useState, type ReactNode } from 'react';
import type { ProviderAccount, ProviderMeters } from '../../lib/tauri';
import type { UsageWindow, BillingBalance, UsageAmount, UsageMeter, UsageSample } from '../../lib/tauri';
import { ProviderIcon } from '../Providers/ProviderIcon';
import { SafeLink } from '../shared/SafeLink';
import { OpenExternalIcon } from '../shared/OpenExternalIcon';
import { ClockIcon } from '../shared/ClockIcon';
import { describePeakState, isFullyPeak, type PeakState } from '../../lib/peakHours';
import { usePeakStates } from '../../hooks/usePeakStates';
import { formatRelativeAge, formatResetCountdown, formatResetDuration } from '../../lib/time';
import { getUsageAmountPacePercent, getUsageWindowPacePercent, inferUsageWindowDurationMs, MONTH_MS } from '../../lib/usagePace';
import { UsageBurnCard } from './UsageBurnCard';

interface BurnSource {
  samples: UsageSample[];
  observedAtMs: number | null;
}

const NO_HISTORY: BurnSource = { samples: [], observedAtMs: null };

function PaceTick({ percent }: { percent: number | null }) {
  if (percent == null) return null;
  return (
    <div
      data-testid="usage-pace-tick"
      role="img"
      aria-label={`Period ${percent.toFixed(0)}% elapsed`}
      title={`Period ${percent.toFixed(0)}% elapsed`}
      className="absolute -top-0.5 -bottom-0.5 w-0.5 -ml-px rounded-full bg-text-primary/80 pointer-events-none"
      style={{ left: `${percent}%` }}
    />
  );
}

function ResetCountdown({ resetsAt, ownRow = false, inCard = false }: { resetsAt: string | null; ownRow?: boolean; inCard?: boolean }) {
  const [, setTick] = useState(0);
  const now = new Date();
  const remainingMs = resetsAt ? Date.parse(resetsAt) - now.getTime() : Number.NaN;
  const countdown = resetsAt ? formatResetCountdown(resetsAt, now) : null;
  const duration = resetsAt ? formatResetDuration(resetsAt, now) : null;
  useEffect(() => {
    if (countdown == null) return undefined;
    const id = window.setTimeout(() => setTick((n) => n + 1), (remainingMs % 60_000) + 1);
    return () => window.clearTimeout(id);
  });
  if (!resetsAt || countdown == null || duration == null) return null;
  const absolute = new Date(resetsAt).toLocaleString();
  const text = (
    <time
      data-testid="usage-reset"
      dateTime={new Date(resetsAt).toISOString()}
      aria-label={`${countdown}, at ${absolute}`}
      title={inCard ? undefined : `Resets ${absolute}`}
      className="inline-flex items-center gap-1 h-[calc(14px_*_var(--ui-text-scale,1))] px-1 leading-none rounded-md border border-border-subtle bg-bg-card text-text-muted tabular-nums whitespace-nowrap cursor-default shrink-0"
    >
      <ClockIcon className="h-[calc(10px_*_var(--ui-text-scale,1))] w-[calc(10px_*_var(--ui-text-scale,1))]" strokeWidth={2.4} />
      {duration}
    </time>
  );
  return ownRow ? <p className="flex items-center text-micro pt-1">{text}</p> : text;
}

function MeterLabelRow({ label, labelClassName, resetsAt, value, inCard }: {
  label: string;
  labelClassName: string;
  resetsAt: string | null;
  value: ReactNode;
  inCard: boolean;
}) {
  return (
    <div data-testid="usage-label-row" className="flex justify-between items-baseline gap-2 text-micro mb-1">
      <span className={`${labelClassName} truncate min-w-0`} title={inCard ? undefined : label}>{label}</span>
      <div data-testid="usage-value-cluster" className="flex items-center gap-2 shrink-0 self-center">
        <ResetCountdown resetsAt={resetsAt} inCard={inCard} />
        {value}
      </div>
    </div>
  );
}

/** A single subscription-quota window as a labeled fill bar. The "0%
 *  renders as a real figure" rule is the issue #537 regression — a `> 0`
 *  guard would wrongly render Antigravity Claude/GPT-OSS models as N/A.
 *  Sized for the probe dock (text-xs labels, a 6px bar) — the meters are
 *  glanceable, not a dashboard, so they match the dock's compact rhythm
 *  instead of the roomier Settings-modal scale they were ported from. */
export function UsageBar({ window, burn = NO_HISTORY }: { window: UsageWindow; burn?: BurnSource }) {
  const percent = window.usedPercent ?? 0;
  const color = percent > 80 ? 'bg-status-error' : percent > 60 ? 'bg-status-warning' : 'bg-accent-cyan';
  const display = window.usedPercent != null ? `${percent.toFixed(1)}%` : 'Unavailable';
  // Period-elapsed tick: where "now" sits in the window's period, so
  // the user can see whether usage is ahead of or behind the period so
  // far. Null (unknown label, missing/stale reset) renders no tick — the
  // bar stays exactly as before rather than showing an invented marker.
  const periodElapsedPct = getUsageWindowPacePercent(window);
  const meter = (
    <>
      <MeterLabelRow
        inCard={window.usedPercent != null}
        label={window.label}
        labelClassName="text-text-secondary"
        resetsAt={window.resetsAt}
        value={<span className="font-mono text-text-muted shrink-0">{display}</span>}
      />
      <div className="relative">
        <div className="h-1.5 bg-bg-card rounded-full overflow-hidden">
          <div
            className={`h-full ${color} rounded-full transition-[width] duration-300`}
            style={{ width: `${Math.min(percent, 100)}%` }}
          />
        </div>
        <PaceTick percent={periodElapsedPct} />
      </div>
    </>
  );
  return (
    <div className="mt-2 first:mt-0">
      {window.usedPercent == null ? meter : (
        <UsageBurnCard
          label={window.label}
          usedPercent={window.usedPercent}
          resetsAt={window.resetsAt}
          samples={burn.samples.filter(sample => sample.meter === window.label)}
          observedAtMs={burn.observedAtMs}
          elapsedPercentAt={ms => getUsageWindowPacePercent(window, ms)}
          periodMs={inferUsageWindowDurationMs(window.label)}
        >
          {meter}
        </UsageBurnCard>
      )}
    </div>
  );
}

function formatUsageAmount(value: number, unit: string) {
  const formatted = value.toFixed(2);
  return /^[A-Z]{3}$/.test(unit) ? `${unit} ${formatted}` : `${formatted} ${unit}`;
}

function AmountRow({ label, value, unit }: { label: string; value: number; unit: string }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5 text-micro">
      <span className="text-text-muted">{label}</span>
      <span className="font-mono text-text-primary break-words">
        {formatUsageAmount(value, unit)}
      </span>
    </div>
  );
}

function AmountMeter({ amount, uncapped, burn }: { amount: UsageAmount; uncapped: boolean; burn: BurnSource }) {
  const periodElapsedPct = getUsageAmountPacePercent(amount);
  return (
    <div
      className="space-y-1"
      data-usage-state={uncapped ? 'no_individual_limit' : 'metered'}
      data-testid={uncapped ? 'usage-state-no-individual-limit' : 'usage-state-metered'}
    >
      <AmountRow label="Amount used" value={amount.used} unit={amount.unit} />
      {!uncapped && amount.limit != null && (
        <AmountRow label="Limit" value={amount.limit} unit={amount.unit} />
      )}
      {!uncapped && amount.remaining != null && (
        <AmountRow label="Remaining" value={amount.remaining} unit={amount.unit} />
      )}
      {uncapped && <p className="text-micro text-text-secondary">No individual limit</p>}
      {amount.usedPercent != null && (
        <div className="pt-1">
          <UsageBurnCard
            label="Usage"
            usedPercent={amount.usedPercent}
            resetsAt={amount.resetsAt}
            samples={burn.samples}
            observedAtMs={burn.observedAtMs}
            elapsedPercentAt={ms => getUsageAmountPacePercent(amount, ms)}
            periodMs={MONTH_MS}
          >
            <MeterLabelRow
              inCard
              label="Usage"
              labelClassName="text-text-muted"
              resetsAt={amount.resetsAt}
              value={(
                <span className="font-mono text-text-primary shrink-0">
                  {amount.usedPercent.toFixed(1)}%
                </span>
              )}
            />
            <div className="relative">
              <div className="h-1.5 bg-bg-card rounded-full overflow-hidden">
                <div
                  className="h-full bg-accent-cyan rounded-full transition-[width] duration-300"
                  style={{ width: `${Math.min(Math.max(amount.usedPercent, 0), 100)}%` }}
                />
              </div>
              <PaceTick percent={periodElapsedPct} />
            </div>
          </UsageBurnCard>
        </div>
      )}
      {amount.usedPercent == null && <ResetCountdown resetsAt={amount.resetsAt} ownRow />}
    </div>
  );
}

/** Explicit capped, uncapped, unlimited, externally managed, or unavailable meter. */
export function ExplicitUsageMeter({ meter, burn = NO_HISTORY }: { meter: UsageMeter; burn?: BurnSource }) {
  switch (meter.state) {
    case 'metered':
      return <AmountMeter amount={meter.amount} uncapped={false} burn={burn} />;
    case 'no_individual_limit':
      return <AmountMeter amount={meter.amount} uncapped burn={burn} />;
    case 'unlimited':
      return (
        <p className="text-micro text-text-secondary" data-usage-state="unlimited" data-testid="usage-state-unlimited">
          Unlimited
        </p>
      );
    case 'managed_externally':
      return (
        <p
          className="text-micro text-text-secondary break-words"
          data-usage-state="managed_externally"
          data-testid="usage-state-managed-externally"
        >
          Managed by {meter.platform}
        </p>
      );
    case 'unavailable':
      return (
        <p className="text-micro text-text-muted" data-usage-state="unavailable" data-testid="usage-state-unavailable">
          Unavailable
        </p>
      );
  }
}

/** Whether `BalanceCard` would render any row for a given balance.
 *  `BalanceCard` hides "Balance remaining" when exactly zero (a fresh
 *  wallet has nothing to compare against) and only renders "Spent this
 *  month" when monthly spend is set. Returns true if either row would
 *  appear. -0 collapses to 0 in JS so no special-case is needed; a
 *  negative remaining (overdrawn wallet) is informative and counts. */
function isBalanceVisible(balance: BillingBalance): boolean {
  return balance.remaining !== 0 || balance.monthlySpend != null;
}

/** Cash-balance view for a pay-as-you-go account (issue #537).
 *  Returns null when nothing is renderable (e.g.
 *  `{ remaining: 0, monthlySpend: null }`) so the parent doesn't show
 *  an empty box. */
export function BalanceCard({ balance }: { balance: BillingBalance }) {
  if (!isBalanceVisible(balance)) return null;
  const fmt = (n: number) => `${balance.currency} ${n.toFixed(2)}`;
  const showRemaining = balance.remaining !== 0;
  const showSpend = balance.monthlySpend != null;
  return (
    <div className="mt-2 space-y-1">
      {showRemaining && (
        <div className="flex justify-between text-micro">
          <span className="text-text-muted">Balance remaining</span>
          <span className="font-medium font-mono text-text-primary">{fmt(balance.remaining)}</span>
        </div>
      )}
      {showSpend && (
        <div className="flex justify-between text-micro">
          <span className="text-text-muted">Spent this month</span>
          <span className="font-mono text-text-primary">{fmt(balance.monthlySpend!)}</span>
        </div>
      )}
    </div>
  );
}

/** Caption for a meter served from the durable last-known cache (ADR-0037)
 *  rather than a live fetch — the provider had no usable credential this round,
 *  so the row shows the last reading it did report. Without this the value,
 *  which may be up to seven days old, would be indistinguishable from a live
 *  one. Relative-only (minute grain, no per-second ticker): the reading is
 *  stale by definition, so a ticking counter would imply freshness it doesn't
 *  have. The absolute instant stays available via `title`. */
export function LastKnownNote({ cachedAt }: { cachedAt: number }) {
  const fetchedAt = new Date(cachedAt * 1000);
  return (
    <p
      className="text-micro text-text-muted mt-2"
      data-testid="usage-last-known"
      data-cached-at={cachedAt}
      title={fetchedAt.toLocaleString()}
    >
      {`Last known value · ${formatRelativeAge(fetchedAt, new Date())}`}
    </p>
  );
}

function PeakHours({ states }: { states: PeakState[] }) {
  return (
    <div className="mb-2 space-y-1">
      {states.map(state => {
        const { schedule, isPeak } = state;
        const { text, label, title } = describePeakState(state);
        return (
          <div key={schedule.label} data-testid="usage-peak-row" data-peak={isPeak} className="flex justify-between items-center gap-2 text-micro" title={title}>
            <span className="text-text-secondary truncate min-w-0">{schedule.label}</span>
            <span
              role="img"
              aria-label={label}
              className={`px-1 py-px rounded-md tabular-nums whitespace-nowrap cursor-default shrink-0 ring-1 ring-inset ${isPeak
                ? 'bg-status-warning/10 text-status-warning-strong ring-status-warning/30'
                : 'bg-bg-card text-text-muted ring-border-subtle'}`}
            >
              {text}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** One provider's read-only Usage Meter row on the glanceable surface.
 *  Pairs an account (for name + icon + enabled state) with the matching
 *  `ProviderMeters` row from `get_provider_meters`. The optional
 *  `onRefresh` shows a per-row Refresh button when the parent owns
 *  refresh state (the Probe tab does — its tab-level Refresh already
 *  re-fetches every row, but a row-level refresh is allowed for future
 *  "refresh just this provider" affordances). */
export function UsagePanel({
  account,
  meter,
  onRefresh,
}: {
  account: ProviderAccount;
  meter: ProviderMeters;
  onRefresh?: () => Promise<void> | void;
}) {
  // Native harnesses self-authenticate via their own CLI; keyed
  // providers (Claude-compatible) authenticate with an API key. The
  // branch drives the "Not logged in" vs "No API key" copy in the
  // logged-out state.
  const keyed = account.claude_compatible;
  // A provider with more than one Harness Login (Codex) shows one panel per
  // login; the login names the panel and its controls.
  const login = meter.login;
  const subject = login ? `${account.name} (${login.label})` : account.name;

  const readable = account.enabled && meter.usage != null && meter.usage.loggedIn && !meter.usage.error;
  const peakStates = usePeakStates(readable ? meter.peakHours ?? [] : []);
  const fullyPeak = isFullyPeak(peakStates);

  const renderBody = () => {
    // Disabled-but-visible (e.g. the Settings-side AccountCard's row): no
    // meter, just a hint. The Probe Panel's UsageTab pre-filters disabled
    // accounts upstream, so this branch is unreachable from there; it
    // stays as a guard for any direct caller.
    if (!account.enabled) return <p className="text-micro text-text-muted">Disabled</p>;
    // Generic Model Provider without a fetcher: explicit, not an empty
    // gauge or misleading error (#574 AC4).
    if (!meter.usageTracked) {
      return (
        <div>
          <p className="text-micro text-text-muted">Usage not tracked</p>
          <p className="text-micro text-text-muted mt-1">
            Buildmesh has no usage integration for {account.name}.
          </p>
        </div>
      );
    }
    // Defensive: backend should always populate `usage` for a tracked
    // provider; if it doesn't, surface a neutral placeholder.
    if (!meter.usage) return <p className="text-micro text-text-muted">Unable to load usage data</p>;
    if (!meter.usage.loggedIn) {
      return (
        <div>
          <p className="text-micro text-status-warning">{keyed ? 'No API key' : 'Not logged in'}</p>
          <p className="text-micro text-text-muted mt-1">
            {keyed ? `Enter an API key for ${account.name} above`
              : login && login.id !== 'default' ? `Sign in to ${login.label} in Settings › Launch Configurations`
              : `Run the ${account.name} CLI login first`}
          </p>
        </div>
      );
    }
    if (meter.usage.error) return <p className="text-micro text-status-error">{meter.usage.error}</p>;
    // Render every Usage Meter the provider exposes — quota windows AND
    // a cash balance can both be present, so show all rather than
    // choosing one by billing mode (#574 AC3). Also unhides MiniMax's
    // quota bars that the old billing-mode XOR suppressed.
    const explicitMeters = meter.usage.meters ?? [];
    const samples = meter.history ?? [];
    const readAt = meter.readAt ?? meter.cachedAt;
    const observedAtMs = readAt == null ? null : readAt * 1000;
    // Mirror BalanceCard's render predicate via the shared helper so the
    // panel and the card cannot desynchronize. A balance with no
    // remaining (exact zero) and no monthly spend contributes nothing
    // and would be skipped by the BalanceCard null-return below; don't
    // count it as "has meters" or the panel would hide "Unavailable"
    // and show a blank box.
    const balanceRendersContent = meter.usage.balance != null
      && isBalanceVisible(meter.usage.balance);
    const hasMeters = meter.usage.windows.length > 0
      || balanceRendersContent
      || explicitMeters.length > 0;
    return (
      <div>
        {meter.usage.windows.map(w => (
          <UsageBar key={w.label} window={w} burn={{ samples, observedAtMs }} />
        ))}
        {meter.usage.balance && balanceRendersContent && <BalanceCard balance={meter.usage.balance} />}
        {explicitMeters.map((usageMeter, index) => (
          <div key={index} className="mt-2 first:mt-0">
            <ExplicitUsageMeter
              meter={usageMeter}
              burn={{ samples: samples.filter(sample => sample.meter === `meter:${index}`), observedAtMs }}
            />
          </div>
        ))}
        {!hasMeters && <p className="text-micro text-text-muted">Unavailable</p>}
        {meter.usage.detail && <p className="text-micro text-text-secondary mt-2">{meter.usage.detail}</p>}
        {/* Outside the `hasMeters` guard on purpose: a fallback row must say so
            even if the remembered reading turns out to have nothing renderable. */}
        {meter.cachedAt != null && <LastKnownNote cachedAt={meter.cachedAt} />}
      </div>
    );
  };

  return (
    <div
      className={`border rounded-lg p-3.5 ${fullyPeak ? 'border-status-warning/30 bg-status-warning-bg' : 'border-border-subtle bg-bg-card/30'}`}
      data-fully-peak={fullyPeak || undefined}
      data-testid={login && login.id !== 'default' ? `usage-panel-${account.id}-${login.id}` : `usage-panel-${account.id}`}
    >
      <div className="flex items-center gap-2 mb-2 min-w-0" data-testid="usage-panel-header">
        <ProviderIcon providerId={account.id} className="h-4 w-4" />
        <span className="text-meta font-medium text-text-primary truncate min-w-0" title={account.name}>{account.name}</span>
        {login && (
          <span className="text-micro text-text-secondary truncate min-w-0" data-testid="usage-panel-login" title={login.email ?? login.label}>
            {login.email ? `${login.label} · ${login.email}` : login.label}
          </span>
        )}
        {/* Provider destination, as an icon-only external link. It sits
            in the header row so it costs no vertical space, and the hover
            tooltip plus `ariaLabel` carry the destination instead of
            visible text. The 24px hit area is DESIGN.md's icon-button
            rule; the negative vertical margin keeps it from driving the
            header row's height, and `shrink-0` keeps it pinned while a
            long provider name truncates. */}
        {meter.usagePage?.url && (
          <SafeLink
            url={meter.usagePage.url}
            ariaLabel={`${meter.usagePage.label} for ${subject} on provider website`}
            title={`${meter.usagePage.label} — opens in your browser`}
            className="inline-flex items-center justify-center h-[24px] w-[24px] -my-1 shrink-0 rounded-sm text-text-secondary hover:bg-bg-card-hover hover:text-accent-cyan transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-accent-cyan"
          >
            <OpenExternalIcon className="h-[12px] w-[12px]" />
          </SafeLink>
        )}
        {meter.cachedAt != null && (
          <span
            className="text-micro text-text-muted border border-border-subtle rounded-md px-1 py-px shrink-0"
            data-testid="usage-cached-badge"
            title={`Last updated ${new Date(meter.cachedAt * 1000).toLocaleString()}`}
          >
            Cached
          </span>
        )}
        {onRefresh && (
          <button
            type="button"
            onClick={async () => {
              // CLAUDE.md "user.click swallows async onClick rejections": the
              // parent passes an async fetcher; wrap in try/catch so a future
              // refactor that drops the parent's internal try/catch doesn't
              // surface as an unhandled rejection in the console.
              try {
                await onRefresh();
              } catch {
                // Parent owns error UI (toast / inline banner); the row's
                // own Refresh button just needs to not throw.
              }
            }}
            aria-label={`Refresh usage for ${subject}`}
            className="ml-auto text-micro text-text-secondary hover:text-text-primary"
          >
            Refresh
          </button>
        )}
      </div>

      {peakStates.length > 0 && <PeakHours states={peakStates} />}
      {renderBody()}
    </div>
  );
}
