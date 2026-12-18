import type { NodeIdentity } from '../../lib/nodeIdentity';
import { CopyValueButton } from './CopyValueButton';

interface NodeIdentityBranchProps {
  identity: NodeIdentity;
  copyable?: boolean;
  showRoot?: boolean;
  wrap?: boolean;
  testId?: string;
  copyButtonTestId?: string;
  className?: string;
  labelClassName?: string;
  valueClassName?: string;
}

export function NodeIdentityBranch({
  identity,
  copyable = false,
  showRoot = true,
  wrap = false,
  testId,
  copyButtonTestId,
  className = '',
  labelClassName = 'text-text-muted',
  valueClassName = 'font-mono text-text-secondary',
}: NodeIdentityBranchProps) {
  if (!identity.isWorktree) {
    if (!showRoot) return null;
    return (
      <span data-testid={testId} className={`min-w-0 text-micro text-text-secondary ${className}`}>
        Repository root
      </span>
    );
  }

  return (
    <span
      data-testid={testId}
      data-worktree-slug={identity.worktreeSlug ?? undefined}
      title={`Immutable branch and worktree: ${identity.worktreeSlug}`}
      className={`inline-flex min-w-0 items-center gap-0.5 text-micro ${wrap ? 'max-w-full flex-wrap' : ''} ${className}`}
    >
      <span className={`min-w-0 ${wrap ? 'break-all' : 'truncate'} ${labelClassName}`}>
        branch: <span className={`break-all ${valueClassName}`}>{identity.worktreeSlug}</span>
      </span>
      {copyable && (
        <CopyValueButton
          value={identity.worktreeSlug ?? ''}
          label="branch name"
          testId={copyButtonTestId}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-text-muted transition-colors hover:bg-bg-card-hover hover:text-accent-cyan"
        />
      )}
    </span>
  );
}

interface NodeIdentityDetailsProps {
  identity: NodeIdentity;
  includeBaseRef?: boolean;
  copyable?: boolean;
  testId?: string;
  className?: string;
}

export function NodeIdentityDetails({
  identity,
  includeBaseRef = true,
  copyable = true,
  testId,
  className = '',
}: NodeIdentityDetailsProps) {
  const pathLabel = identity.isWorktree ? 'worktree path' : 'repository path';
  return (
    <div data-testid={testId} className={`min-w-0 space-y-1 text-micro text-text-secondary ${className}`}>
      {identity.isWorktree ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
          <span className="min-w-0 break-all">
            branch: <span className="font-mono text-text-primary">{identity.worktreeSlug}</span>
          </span>
          {copyable && (
            <CopyValueButton
              value={identity.worktreeSlug ?? ''}
              label="branch name"
              testId={testId ? `${testId}-copy-branch` : undefined}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-card-hover hover:text-accent-cyan"
            />
          )}
        </div>
      ) : (
        <div className="break-words">Repository root</div>
      )}
      {identity.workingPath && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
          <span className="text-text-muted">{identity.isWorktree ? 'worktree:' : 'path:'}</span>
          <span className="min-w-0 break-all font-mono">{identity.workingPath}</span>
          {copyable && (
            <CopyValueButton
              value={identity.workingPath}
              label={pathLabel}
              testId={testId ? `${testId}-copy-path` : undefined}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-card-hover hover:text-accent-cyan"
            />
          )}
        </div>
      )}
      {includeBaseRef && identity.baseRef && (
        <div className="min-w-0 break-all">
          <span className="text-text-muted">base ref:</span> <span className="font-mono">{identity.baseRef}</span>
        </div>
      )}
    </div>
  );
}
