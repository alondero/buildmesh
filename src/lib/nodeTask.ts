import type { AgentNode } from '../types/generated/AgentNode';
import {
  HARNESS_REVIEW_ELIGIBILITY,
  type InspectorHarnessId,
} from '../types/generated/HarnessReviewEligibility';
import { harnessIdForProvider } from './harnessIdentity';

type LaunchedNode = Pick<AgentNode, 'provider' | 'launch_configuration'>;

function nodeHarnessId(node: LaunchedNode): InspectorHarnessId | null {
  return harnessIdForProvider(node.launch_configuration?.resolved?.harness.harness)
    ?? harnessIdForProvider(node.launch_configuration?.spawn_option_id)
    ?? harnessIdForProvider(node.provider);
}

export function nodeNeedsTask(node: LaunchedNode): boolean {
  const harness = nodeHarnessId(node);
  return harness !== null && HARNESS_REVIEW_ELIGIBILITY[harness].requires_initial_prompt;
}

export function canAskForTask(node: Pick<AgentNode, 'status'>): boolean {
  return ['idle', 'error', 'suspended', 'lost'].includes(node.status);
}

export function isCloudNode(node: LaunchedNode): boolean {
  return nodeHarnessId(node) === 'claude-cloud';
}

export function cloudSessionUrl(
  node: LaunchedNode & Pick<AgentNode, 'cli_session_id'>,
): string | null {
  const id = node.cli_session_id;
  return id && isCloudNode(node)
    ? `https://claude.ai/code/${encodeURIComponent(id)}`
    : null;
}
