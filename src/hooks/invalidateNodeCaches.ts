import { invalidateGitSummaryForPath } from './useGitSummary';
import { invalidateOpenPrForNode } from './useOpenPr';

export function invalidateNodeCaches(nodeId: number, gitPath: string): void {
  invalidateGitSummaryForPath(gitPath);
  invalidateOpenPrForNode(nodeId, gitPath);
}
