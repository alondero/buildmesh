import { memo, useId, useState } from 'react';
import { diffLineKind, stepLine, stepTarget, stepVerb, workSummary } from '../../lib/uplink';
import type { UplinkStep } from '../../types/generated/UplinkStep';
import type { UplinkStepKind } from '../../types/generated/UplinkStepKind';

const ICONS: Record<UplinkStepKind, string> = {
  command: 'm5 7 5 5-5 5M12 18h7',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  read: 'M6 3h8l4 4v14H6zM9 12h6M9 16h6',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M16 16l4 4',
  web: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  plan: 'M4 6l1.5 1.5L8 5M4 13l1.5 1.5L8 12M12 6h8M12 13h8M12 19h8',
  agent: 'M6 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4M18 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4M6 9v4a4 4 0 0 0 4 4h6',
  other: 'M12 3v4M12 17v4M3 12h4M17 12h4M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
};

export function Glyph({ path, className = '' }: { path: string; className?: string }) {
  return <svg aria-hidden width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className}`}><path d={path} /></svg>;
}

const CHEVRON = 'm9 6 6 6-6 6';

const DIFF_LINE = { added: 'bg-accent-green/15 text-text-primary', removed: 'bg-accent-red/15 text-text-primary' };

function diffLineClass(line: string): string {
  const kind = diffLineKind(line);
  return kind ? DIFF_LINE[kind] : 'text-text-secondary';
}

function StepBody({ step }: { step: UplinkStep }) {
  return <div className="mb-1 ml-5 mt-0.5 max-h-72 overflow-auto rounded-md border border-border-subtle bg-bg-card font-mono text-micro">
    {step.diff !== null && <pre className="w-max min-w-full py-1">{step.diff.split('\n').map((line, index) =>
      <span key={index} className={`block whitespace-pre px-2 ${diffLineClass(line)}`}>{line || ' '}</span>)}</pre>}
    {step.detail !== null && <pre className="whitespace-pre-wrap break-words px-2 py-1 text-text-secondary">{step.detail}</pre>}
  </div>;
}

function Step({ step, doing }: { step: UplinkStep; doing: boolean }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const expandable = step.diff !== null || step.detail !== null;
  const line = <>
    <Glyph path={ICONS[step.kind]} className="text-text-muted" />
    <span className="shrink-0 text-text-secondary">{stepVerb(step, doing)}</span>
    <span className="min-w-0 truncate font-mono text-micro text-text-primary">{stepTarget(step)}</span>
  </>;
  const row = 'flex min-h-6 w-full min-w-0 items-center gap-2 rounded-md px-1 text-left text-meta';
  return <li>
    {expandable
      ? <button type="button" aria-expanded={open} aria-controls={open ? bodyId : undefined} title={stepLine(step, doing)}
          onClick={() => setOpen(value => !value)} className={`${row} hover:bg-bg-card-hover`}>
          {line}
          <Glyph path={CHEVRON} className={`ml-auto text-text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
        </button>
      : <div className={row} title={stepLine(step, doing)}>{line}</div>}
    {open && <div id={bodyId}><StepBody step={step} /></div>}
  </li>;
}

export const UplinkWork = memo(function UplinkWork({ steps, live }: { steps: UplinkStep[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const latest = steps[steps.length - 1];
  return <div className="rounded-md border border-border-subtle">
    <button type="button" aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => setOpen(value => !value)}
      className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-meta text-text-secondary hover:bg-bg-card-hover hover:text-text-primary">
      <Glyph path={CHEVRON} className={`transition-transform ${open ? 'rotate-90' : ''}`} />
      <span className="min-w-0 truncate">{live && latest ? stepLine(latest, true) : workSummary(steps)}</span>
      {steps.length > 1 && <span className="ml-auto shrink-0 tabular-nums text-micro text-text-muted">{steps.length} steps</span>}
    </button>
    {open && <ol id={listId} className="border-t border-border-subtle px-1 py-1">
      {steps.map((step, index) => <Step key={index} step={step} doing={live && index === steps.length - 1} />)}
    </ol>}
  </div>;
});
