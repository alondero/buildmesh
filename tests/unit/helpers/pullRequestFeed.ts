import type { GitHubPullRequest } from '../../../src/types/generated/GitHubPullRequest';
import type { GitHubPullRequestFeed } from '../../../src/types/generated/GitHubPullRequestFeed';

export function pullRequestFeed(items: GitHubPullRequest[] = []): GitHubPullRequestFeed {
  return {
    items,
    completeness: {
      returned: items.length,
      pages_fetched: items.length > 0 ? 1 : 0,
      complete: true,
      incomplete_reason: null,
      reported_total: null,
    },
    next_cursor: null,
  };
}
