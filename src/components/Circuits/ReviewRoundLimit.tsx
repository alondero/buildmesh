import { useId } from 'react';

/** The current review round and its limit (`unlimited`, a count, or absent). */
export function reviewRound(context: Record<string, string>, budget?: number): { attempt: string; limit: string | undefined } {
  const chosen = budget === undefined ? context['review.round_limit'] : String(budget);
  const recorded = context['retry.max_retries'];
  const limit = chosen === '0' ? 'unlimited' : chosen ?? (Number(recorded) < 1 ? '1' : recorded);
  return { attempt: context['retry.attempt'] ?? '1', limit };
}

export function reviewRoundLabel(context: Record<string, string>, budget?: number): string {
  const { attempt, limit } = reviewRound(context, budget);
  return `Round ${attempt}${limit ? ` of ${limit}` : ''}`;
}

export function ReviewRoundLimit({ value, busy, onChange, label = 'Review rounds' }: {
  value: number;
  busy: boolean;
  onChange: (value: number) => void;
  /** The visible label; inside a section already titled "Review rounds", "Round limit". */
  label?: string;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-micro">
      <label htmlFor={id} className="text-text-secondary">{label}</label>
      <select id={id} value={value} disabled={busy} onChange={(event) => onChange(Number(event.target.value))}
        title="Maximum review rounds. Lowering this lets the current round finish. Unlimited keeps allowing another round until approval."
        className="min-h-6 max-w-full rounded-md border border-border-subtle bg-bg-input px-1.5 text-text-primary disabled:opacity-40">
        {Array.from({ length: 9 }, (_, index) => index + 1).map((rounds) => <option key={rounds} value={rounds}>{rounds}</option>)}
        {value > 9 && <option value={value}>{value}</option>}
        <option value={0}>Unlimited</option>
      </select>
    </div>
  );
}
