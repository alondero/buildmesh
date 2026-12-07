import {
  HARNESS_IDS,
  type InspectorHarnessId,
} from '../types/generated/HarnessReviewEligibility';

export function harnessIdForProvider(
  providerId: string | null | undefined,
): InspectorHarnessId | null {
  if (providerId == null) return null;
  const separator = providerId.indexOf(':');
  const harnessHalf = separator === -1 ? providerId : providerId.slice(0, separator);
  const normalised = harnessHalf.trim().toLowerCase();
  switch (normalised) {
    case '':
    case 'claude':
    case 'claude_code':
    case 'anthropic':
      return 'anthropic';
    case 'antigravity':
      return 'agy';
    case 'minimax-code':
      return 'mcode';
    case 'deepseek':
    case 'deepseek-harness':
      return 'dsh';
    case 'command-code':
    case 'cmdc':
    case 'cmd':
      return 'commandcode';
    default:
      return (HARNESS_IDS as readonly string[]).includes(normalised)
        ? (normalised as InspectorHarnessId)
        : null;
  }
}
