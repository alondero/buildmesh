import type {
  NodeTokenUse,
  ObservedContextUse,
  ObservedTokenCounts,
  TokenUseAvailability,
} from '../types/generated/ObservedTokenUse';

export const TOKEN_USE_PERIODS = [
  { id: '1', label: '24 h' },
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
] as const;
export type TokenUsePeriodId = (typeof TOKEN_USE_PERIODS)[number]['id'];
export const DEFAULT_TOKEN_USE_PERIOD: TokenUsePeriodId = '7';

export const TOKEN_USE_NOTE = 'Observed in agent transcripts — not account quota or spend.';

export function formatTokenCount(value: number): string {
  const n = Math.max(0, Math.trunc(value));
  if (n < 1000) return String(n);
  const units: Array<[number, string]> = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']];
  for (const [size, suffix] of units) {
    if (n >= size) {
      const scaled = n / size;
      const text = scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1).replace(/\.0$/, '');
      return `${text}${suffix}`;
    }
  }
  return String(n);
}

export function formatTokenCountExact(value: number): string {
  return Math.trunc(value).toLocaleString('en-US');
}

const HARNESS_LABELS: Record<string, string> = {
  anthropic: 'Claude Code',
  claude: 'Claude Code',
  codex: 'Codex',
};

export function counterHarnessLabel(harness: string | null): string | null {
  return harness ? HARNESS_LABELS[harness] ?? null : null;
}

export function unavailableReason(availability: TokenUseAvailability): string | null {
  switch (availability) {
    case 'observed':
      return null;
    case 'unsupported':
      return 'Counters not available — this harness does not record token use.';
    case 'no_session':
      return 'No session captured yet.';
    case 'transcript_missing':
      return 'Transcript not found on this machine.';
    case 'transcript_unreadable':
      return 'Transcript found but could not be read.';
    default:
      return 'Counters not available.';
  }
}

export interface TokenBreakdownItem {
  id: 'input' | 'output' | 'cache_read' | 'cache_write';
  label: string;
  value: number;
}

export function tokenBreakdown(counts: ObservedTokenCounts): TokenBreakdownItem[] {
  return [
    { id: 'input', label: 'Input', value: counts.input_tokens },
    { id: 'output', label: 'Output', value: counts.output_tokens },
    { id: 'cache_read', label: 'Cache read', value: counts.cache_read_tokens },
    { id: 'cache_write', label: 'Cache write', value: counts.cache_write_tokens },
  ];
}

export function requestsLabel(requests: number): string {
  return `${formatTokenCountExact(requests)} ${requests === 1 ? 'request' : 'requests'}`;
}

export function contextLabel(context: ObservedContextUse): string {
  if (context.window_tokens != null && context.window_tokens > 0) {
    const percent = Math.round((context.used_tokens / context.window_tokens) * 100);
    return `${formatTokenCount(context.used_tokens)} / ${formatTokenCount(context.window_tokens)} (${percent}%)`;
  }
  return `${formatTokenCount(context.used_tokens)} in context`;
}

export function subagentLabel(node: Pick<NodeTokenUse, 'subagent' | 'totals'>): string | null {
  if (node.subagent.total_tokens <= 0 || node.totals.total_tokens <= 0) return null;
  const percent = Math.round((node.subagent.total_tokens / node.totals.total_tokens) * 100);
  return `${formatTokenCount(node.subagent.total_tokens)} by subagents (${percent}%)`;
}

export function nodeDisplayName(node: Pick<NodeTokenUse, 'node_name' | 'node_id' | 'removed'>): string {
  if (node.node_name === null) return `Removed node #${node.node_id}`;
  return node.removed ? `${node.node_name} (removed)` : node.node_name;
}

const RUN_STATE_LABELS: Record<string, string> = {
  pending: 'Queued',
  running: 'Running',
  paused: 'Paused',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export function runStateLabel(state: string): string {
  return RUN_STATE_LABELS[state] ?? 'Unknown state';
}

export function runTitle(run: { circuit_name: string; run_id: number }): string {
  return `${run.circuit_name} · run #${run.run_id}`;
}
