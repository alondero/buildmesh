import {
  HARNESS_IDS,
  HARNESS_REVIEW_ELIGIBILITY,
  type InspectorHarnessId,
} from '../../types/generated/HarnessReviewEligibility';

/**
 * Resolve a stored provider id to the harness whose eligibility governs it,
 * or `null` when it names something this module doesn't model.
 *
 * `agent_nodes.provider` is an opaque string (`AgentNode.provider` in
 * `src/types/generated/AgentNode.ts`): a canonical harness id, a Spawn Option
 * id (`claude:minimax`), one of the legacy ids the column has carried since
 * before the harness/provider split, or a user-defined harness profile id.
 * The alias set below matches what the rest of the frontend already accepts —
 * `harnessIdFromProvider` in `Circuits/InspectorPanel.tsx` keeps the same
 * legacy mapping for the Inspector's provider field — plus the documented
 * `""` → `anthropic` rule the spawn resolver applies.
 *
 * The membership test is against the id list, not an object key: a key test
 * also matches `Object.prototype` names, so a provider string like
 * `"toString"` would resolve to a harness that does not exist and block a
 * review that Buildmesh cannot judge.
 */
function harnessIdForProvider(
  providerId: string | null | undefined,
): InspectorHarnessId | null {
  if (providerId == null) return null;
  const separator = providerId.indexOf(':');
  const harnessHalf = separator === -1 ? providerId : providerId.slice(0, separator);
  const normalised = harnessHalf.trim().toLowerCase();
  switch (normalised) {
    // Empty is documented as "anthropic" for this column, so an unset value
    // must not read as an unmodelled harness.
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
