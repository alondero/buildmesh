import { getNodeGitPath } from './paths';

export interface NodeIdentitySource {
  name?: string | null;
  path?: string | null;
  branch?: string | null;
  use_worktree?: boolean | null;
  worktree_name?: string | null;
  worktree_path?: string | null;
}

export interface ArchivedNodeIdentitySource {
  first_message?: string | null;
  branch?: string | null;
  cwd?: string | null;
  worktree_name?: string | null;
}

export interface NodeIdentity {
  displayName: string;
  worktreeSlug: string | null;
  isWorktree: boolean;
  workingPath: string;
  baseRef: string | null;
  displayDiffersFromSlug: boolean;
}

function trimmed(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

function buildIdentity(args: {
  displayName: string;
  worktreeSlug: string | null;
  workingPath: string;
  baseRef: string | null;
}): NodeIdentity {
  const { displayName, worktreeSlug, workingPath, baseRef } = args;
  return {
    displayName,
    worktreeSlug,
    isWorktree: worktreeSlug !== null,
    workingPath,
    baseRef,
    displayDiffersFromSlug: worktreeSlug !== null && displayName !== '' && displayName !== worktreeSlug,
  };
}

export function nodeIdentity(node: NodeIdentitySource): NodeIdentity {
  const displayName = trimmed(node.name) ?? '';
  const slug = node.use_worktree !== false ? trimmed(node.worktree_name) : null;
  const path = node.path?.trim() ?? '';
  const workingPath = slug
    ? getNodeGitPath({
      path,
      worktree_name: slug,
      use_worktree: node.use_worktree ?? undefined,
      worktree_path: node.worktree_path,
    })
    : path;
  return buildIdentity({
    displayName,
    worktreeSlug: slug,
    workingPath,
    baseRef: trimmed(node.branch),
  });
}

export function archivedNodeIdentity(session: ArchivedNodeIdentitySource): NodeIdentity {
  const displayName = trimmed(session.first_message) ?? '';
  const slug = trimmed(session.worktree_name);
  return buildIdentity({
    displayName,
    worktreeSlug: slug,
    workingPath: trimmed(session.cwd) ?? '',
    baseRef: trimmed(session.branch),
  });
}

export function closePromptIdentity(args: {
  nodeName: string;
  worktreePath: string | null | undefined;
  worktreeSlug?: string | null;
  baseRef?: string | null;
}): NodeIdentity {
  const displayName = args.nodeName.trim();
  const worktreePath = trimmed(args.worktreePath);
  const explicitSlug = trimmed(args.worktreeSlug);
  const pathSegment = worktreePath
    ? worktreePath.split(/[/\\]/).filter(Boolean).pop() ?? null
    : null;
  const slug = worktreePath ? explicitSlug ?? pathSegment : explicitSlug;
  return buildIdentity({
    displayName,
    worktreeSlug: slug,
    workingPath: worktreePath ?? '',
    baseRef: trimmed(args.baseRef),
  });
}

export function nodeIdentityBranchText(identity: NodeIdentity): string {
  return identity.isWorktree ? `branch: ${identity.worktreeSlug}` : 'Repository root';
}
