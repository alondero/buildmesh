import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { getUsage, isAuthError } from '../api';
import { AppBar, CenterNote, MobileNav, type MobileDestination } from '../ui';
import { useVisibilityPolling } from '../useVisibilityPolling';
import type { MobileProviderUsage } from '../../types/generated/MobileProviderUsage';
import type { UsageMeter } from '../../types/generated/UsageMeter';
import type { UsageAmount } from '../../types/generated/UsageAmount';
import { getUsageAmountPacePercent, getUsageWindowPacePercent } from '../../lib/usagePace';
import { describePeakState, isFullyPeak, type PeakState } from '../../lib/peakHours';
import { usePeakStates } from '../../hooks/usePeakStates';
import { formatRelativeAge, formatResetCountdown, formatResetDuration } from '../../lib/time';
import { OpenExternalIcon } from '../../components/shared/OpenExternalIcon';
import { ClockIcon } from '../../components/shared/ClockIcon';
import { textSize } from "../textSize";

function PaceTick({ percent }: { percent: number | null }) {
  if (percent == null) return null;
  const label = `Period ${percent.toFixed(0)}% elapsed`;
  return <span
    className="usage-pace"
    data-testid="usage-pace-tick"
    role="img"
    aria-label={label}
    title={label}
    style={{ left: `${percent}%` }}
  />;
}

function ResetCountdown({ resetsAt, ownRow = false }: { resetsAt: string | null; ownRow?: boolean }) {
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
  const text = <time
    data-testid="usage-reset"
    dateTime={new Date(resetsAt).toISOString()}
    aria-label={`${countdown}, at ${absolute}`}
    title={`Resets ${absolute}`}
    className="usage-reset"
  >
    <ClockIcon className="usage-reset-icon" strokeWidth={2.4} />
    {duration}
  </time>;
  return ownRow ? <p className="usage-reset-row">{text}</p> : text;
}

function MeterLabelRow({ label, resetsAt, value }: { label: string; resetsAt: string | null; value: ReactNode }) {
  return <div className="usage-label-row" data-testid="usage-label-row">
    <span className="usage-label" title={label}>{label}</span>
    <div className="usage-value-cluster" data-testid="usage-value-cluster">
      <ResetCountdown resetsAt={resetsAt} />
      {value}
    </div>
  </div>;
}

function Percent({ label, value, resetsAt, pace, colorize = false }: {
  label: string;
  value: number | null;
  resetsAt: string | null;
  pace?: number | null;
  colorize?: boolean;
}) {
  const width = value == null ? 0 : Math.min(100, Math.max(0, value));
  const fill = colorize && value != null
    ? value > 80 ? 'var(--red)' : value > 60 ? 'var(--amber)' : 'var(--accent)'
    : 'var(--accent)';
  return <div className="usage-window">
    <MeterLabelRow
      label={label}
      resetsAt={resetsAt}
      value={<span className="usage-percent">{value == null ? 'Unavailable' : `${value.toFixed(1)}%`}</span>}
    />
    <div
      className="usage-track"
      role={value == null ? undefined : 'progressbar'}
      aria-label={value == null ? undefined : label}
      aria-valuenow={value == null ? undefined : width}
      aria-valuemin={value == null ? undefined : 0}
      aria-valuemax={value == null ? undefined : 100}
      aria-valuetext={value == null ? undefined : `${value.toFixed(1)}% used`}
    >
      <div className="usage-fill" style={{ width: `${width}%`, background: fill }} />
      <PaceTick percent={pace ?? null} />
    </div>
  </div>;
}

function formatUsageAmount(value: number, unit: string) {
  const formatted = value.toFixed(2);
  return /^[A-Z]{3}$/.test(unit) ? `${unit} ${formatted}` : `${formatted} ${unit}`;
}

function AmountRow({ label, value, unit }: { label: string; value: number; unit: string }) {
  return <div className="usage-value"><span>{label}</span><span>{formatUsageAmount(value, unit)}</span></div>;
}

function Amount({ amount, uncapped }: { amount: UsageAmount; uncapped: boolean }) {
  return <div className="usage-window">
    <AmountRow label="Amount used" value={amount.used} unit={amount.unit} />
    {!uncapped && amount.limit != null && <AmountRow label="Limit" value={amount.limit} unit={amount.unit} />}
    {!uncapped && amount.remaining != null && <AmountRow label="Remaining" value={amount.remaining} unit={amount.unit} />}
    {uncapped && <p>No individual limit</p>}
    {amount.usedPercent != null
      ? <Percent label="Usage" value={amount.usedPercent} resetsAt={amount.resetsAt} pace={getUsageAmountPacePercent(amount)} />
      : <ResetCountdown resetsAt={amount.resetsAt} ownRow />}
  </div>;
}

function ExplicitMeter({ meter }: { meter: UsageMeter }) {
  switch (meter.state) {
    case 'metered': return <Amount amount={meter.amount} uncapped={false} />;
    case 'no_individual_limit': return <Amount amount={meter.amount} uncapped />;
    case 'unlimited': return <p>Unlimited</p>;
    case 'managed_externally': return <p>Managed by {meter.platform}</p>;
    case 'unavailable': return <p>Unavailable</p>;
  }
}

function PeakHours({ states }: { states: PeakState[] }) {
  return <div className="usage-peak">
    {states.map(state => {
      const { schedule, isPeak } = state;
      const { text, label } = describePeakState(state);
      return <div key={schedule.label} className="usage-label-row" data-testid="usage-peak-row" data-peak={isPeak}>
        <span className="usage-label">{schedule.label}</span>
        <span role="img" aria-label={label} className={`usage-peak-chip${isPeak ? ' is-peak' : ''}`}>{text}</span>
      </div>;
    })}
  </div>;
}

export function UsageCard({ row: { name, meter } }: { row: MobileProviderUsage }) {
  const usage = meter.usage;
  const balance = usage?.balance;
  const balanceRenders = balance != null && (balance.remaining !== 0 || balance.monthlySpend != null);
  const hasMeters = (usage?.windows.length ?? 0) > 0 || balanceRenders || (usage?.meters.length ?? 0) > 0;
  const readable = usage != null && usage.loggedIn && !usage.error;
  const peakStates = usePeakStates(readable ? meter.peakHours ?? [] : []);
  return <section className={`usage-card${isFullyPeak(peakStates) ? ' is-peak' : ''}`} aria-label={`${name} usage`}>
    <div className="usage-value"><h2>{name}</h2>{meter.usagePage?.url ? <a href={meter.usagePage.url} target="_blank" rel="noreferrer" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>Provider website<OpenExternalIcon /></a> : meter.usagePage ? <span style={{ color: "var(--text-dim)", fontSize: textSize(13), lineHeight: 1.2 }}>Provider website</span> : null}</div>
    {peakStates.length > 0 && <PeakHours states={peakStates} />}
    {!meter.usageTracked ? <>
      <p>Usage not tracked</p>
      <p className="usage-note">Buildmesh has no usage integration for {name}.</p>
    </> : !usage ? <p>Unable to load usage data</p>
      : usage.error ? <p role="alert">{usage.error}</p>
      : !usage.loggedIn ? <p>Sign in or update credentials on the desktop.</p>
      : <>
        {usage.windows.map((window, i) => <Percent
          key={i}
          label={window.label}
          value={window.usedPercent}
          resetsAt={window.resetsAt}
          pace={getUsageWindowPacePercent(window)}
          colorize
        />)}
        {balance && balanceRenders && <div className="usage-window">
          {balance.remaining !== 0 && <div className="usage-value"><span>Balance remaining</span><span>{balance.currency} {balance.remaining.toFixed(2)}</span></div>}
          {balance.monthlySpend != null && <div className="usage-value"><span>Spent this month</span><span>{balance.currency} {balance.monthlySpend.toFixed(2)}</span></div>}
        </div>}
        {usage.meters.map((item, i) => <ExplicitMeter key={i} meter={item} />)}
        {!hasMeters && <p>Unavailable</p>}
        {usage.detail && <p className="usage-note">{usage.detail}</p>}
      </>}
    {meter.cachedAt != null && <p
      className="usage-note"
      data-testid="usage-last-known"
      data-cached-at={meter.cachedAt}
      title={new Date(meter.cachedAt * 1000).toLocaleString()}
    >Last known value · {formatRelativeAge(new Date(meter.cachedAt * 1000), new Date())}</p>}
  </section>;
}

export default function UsageScreen({ onAuthFailed, onNavigate }: { onAuthFailed: () => void; onNavigate: (destination: MobileDestination) => void }) {
  const [rows, setRows] = useState<MobileProviderUsage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const refresh = useCallback(async (isLatest: () => boolean, signal?: AbortSignal, force = false) => {
    const request = ++revision.current;
    const current = () => request === revision.current && isLatest();
    setBusy(true);
    try {
      const next = await getUsage(force, signal);
      if (!current()) return;
      setRows(next);
      setError(null);
    } catch (e) {
      if (!current()) return;
      if (isAuthError(e)) { onAuthFailed(); return; }
      setError(e instanceof Error ? e.message : 'Failed to load usage');
    } finally {
      if (current()) setBusy(false);
    }
  }, [onAuthFailed]);
  const manualController = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    manualController.current = controller;
    return () => { controller.abort(); };
  }, []);
  useVisibilityPolling(refresh, 60_000);
  return <div className="screen">
    <AppBar title="Usage" subtitle="Provider usage on your desktop">
      <button className="btn-ghost" disabled={busy} onClick={() => {
        const signal = manualController.current.signal;
        void refresh(() => !signal.aborted, signal, true);
      }}>{busy ? 'Refreshing…' : 'Refresh'}</button>
    </AppBar>
    {error && <div className="usage-error" role="alert">{error}{rows !== null && ' — showing last known data'}</div>}
    <div className="list-scroll" aria-busy={busy}>
      {rows === null ? (busy
        ? <CenterNote>Loading usage…</CenterNote>
        : <CenterNote title="Could not load usage">Tap Refresh to try again.</CenterNote>)
        : rows.length === 0 ? <CenterNote title="No usage meters available">Enable providers and sign in on the desktop.</CenterNote>
        : <div className="usage-list">{rows.map(row => <UsageCard key={row.meter.provider} row={row} />)}</div>}
    </div>
    <MobileNav current="usage" onSelect={onNavigate} />
  </div>;
}
