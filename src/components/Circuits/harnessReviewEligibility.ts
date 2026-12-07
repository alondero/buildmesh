import { HARNESS_REVIEW_ELIGIBILITY } from '../../types/generated/HarnessReviewEligibility';
import { harnessIdForProvider } from '../../lib/harnessIdentity';

export function blocksReviewCircuit(
  providerId: string | null | undefined,
): boolean {
  const harnessId = harnessIdForProvider(providerId);
  if (harnessId === null) return false;
  const caps = HARNESS_REVIEW_ELIGIBILITY[harnessId];
  return (
    caps.is_plain_terminal
    || (!caps.requires_attention_hook
      && !caps.supports_passive_turn_watcher
      && !caps.supports_native_turn_pull
      && !caps.supports_result_file_handoff)
  );
}
