import type { AgentNode } from '../types/generated/AgentNode';

export type BuildRunMode = 'build' | 'run' | 'terminal';

export function buildRunActions(node: Pick<AgentNode, 'use_worktree'>): Array<{ mode: BuildRunMode; label: string }> {
  return [
    { mode: 'build', label: node.use_worktree ? 'Build from worktree' : 'Build' },
    { mode: 'run', label: node.use_worktree ? 'Run from worktree' : 'Run' },
    { mode: 'terminal', label: node.use_worktree ? 'Terminal in worktree' : 'Terminal' },
  ];
}
