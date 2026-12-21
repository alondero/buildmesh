import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { UsageSample } from '../../lib/tauri/provider';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { formatPercent, formatSpan, formatUsageRate, getUsageBurn, type UsageBurn } from '../../lib/usageBurn';
import { BesideCard } from '../shared/BesideCard';

const OPEN_DELAY_MS = 150;
const CLOSE_DELAY_MS = 150;
const CARD_WIDTH = 256;
const STALE_MS = 5 * 60_000;

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3">
      <dt className="text-text-muted">{label}</dt>
      <dd className="font-mono tabular-nums text-text-primary">{children}</dd>
    </div>
  );
}

function verdict(burn: UsageBurn): { text: string; warn: boolean } | null {
  const { projection } = burn;
  if (burn.usedPercent >= 100) return { text: 'Limit reached.', warn: true };
  if (!projection) return null;
  const rate = projection.recentSpanMs == null ? 'At the window average' : `At the rate of the last ${formatSpan(projection.recentSpanMs)}`;
  if (projection.kind === 'lasts') {
    return { text: `${rate}, about ${formatPercent(projection.percentAtReset)} used at the reset.`, warn: false };
  }
  const early = projection.beforeResetMs == null ? '' : `, ${formatSpan(projection.beforeResetMs)} before the reset`;
  return {
    text: projection.inMs === 0
      ? `${rate}, this has already run out. Refresh to check.`
      : `${rate}, runs out in about ${formatSpan(projection.inMs)}${early}.`,
    warn: true,
  };
}

function BurnDetails({ burn, resetsAt, elapsedPercent, nowMs }: {
  burn: UsageBurn;
  resetsAt: string | null;
  elapsedPercent: number | null;
  nowMs: number;
}) {
  if (burn.expired) {
    return <p className="text-text-secondary">This window has reset since the last reading. Refresh for the new one.</p>;
  }
  const outcome = verdict(burn);
  const ageMs = nowMs - burn.observedAtMs;
  return (
    <>
      {outcome && (
        <p className={outcome.warn ? 'text-status-warning' : 'text-text-primary'} data-testid="usage-burn-verdict">
          {outcome.text}
        </p>
      )}
      <dl className="flex flex-col gap-0.5">
        {burn.recent.map(rate => (
          <Fact key={rate.spanMs} label={`Last ${formatSpan(rate.spanMs)}`}>
            +{formatPercent(rate.changePercent)} ({formatUsageRate(rate)})
          </Fact>
        ))}
        {burn.average && <Fact label="Window average">{formatUsageRate(burn.average)}</Fact>}
        {elapsedPercent != null && <Fact label="Time elapsed">{formatPercent(elapsedPercent)}</Fact>}
        {resetsAt && <Fact label="Resets">{new Date(resetsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</Fact>}
        {ageMs > STALE_MS && <Fact label="Reading taken">{formatSpan(ageMs)} ago</Fact>}
      </dl>
      {burn.recent.length === 0 && (
        <p className="text-text-muted">No earlier reading to compare yet. Refresh again in 5 minutes or more to see the recent rate.</p>
      )}
    </>
  );
}

export function UsageBurnCard({ label, usedPercent, resetsAt, samples, observedAtMs, elapsedPercentAt, periodMs, children }: {
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  samples: UsageSample[];
  observedAtMs: number | null;
  elapsedPercentAt: (ms: number) => number | null;
  periodMs: number | null;
  children: ReactNode;
}) {
  const id = useId();
  const anchorRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const open = hovered || focused;
  const settle = (next: boolean, delayMs: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setHovered(next), delayMs);
  };
  const show = () => settle(true, OPEN_DELAY_MS);
  const hide = () => settle(false, CLOSE_DELAY_MS);
  const dismiss = () => {
    clearTimeout(timer.current);
    setHovered(false);
    setFocused(false);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEscapeKey(dismiss, open);

  const nowMs = Date.now();
  const burn = open
    ? getUsageBurn({ usedPercent, resetsAt, samples, observedAtMs: observedAtMs ?? nowMs, elapsedPercentAt, periodMs, nowMs })
    : null;
  return (
    <div
      ref={anchorRef}
      role="group"
      aria-label={`${label} meter`}
      aria-describedby={open ? id : undefined}
      tabIndex={0}
      data-testid="usage-burn-anchor"
      className="rounded-sm focus:outline-none focus-visible:ring-1 focus-visible:ring-accent-cyan"
      onPointerEnter={show}
      onPointerLeave={hide}
      onFocus={event => setFocused(event.currentTarget.matches(':focus-visible'))}
      onBlur={() => setFocused(false)}
    >
      {children}
      {burn && anchorRef.current && (
        <BesideCard
          anchor={anchorRef.current}
          id={id}
          width={CARD_WIDTH}
          testId="usage-burn-card"
          onPointerEnter={show}
          onPointerLeave={hide}
        >
          <div className="flex flex-col gap-2 text-micro">
            <p className="flex justify-between gap-3 text-meta font-medium text-text-primary">
              <span className="min-w-0 break-words">{label}</span>
              <span className="shrink-0 font-mono">{usedPercent.toFixed(1)}%</span>
            </p>
            <BurnDetails burn={burn} resetsAt={resetsAt} elapsedPercent={elapsedPercentAt(nowMs)} nowMs={nowMs} />
          </div>
        </BesideCard>
      )}
    </div>
  );
}
