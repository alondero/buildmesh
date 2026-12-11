import { formatError } from './errorUtils';
import type { AiContextStatus } from '../types/generated/AiContextStatus';
import { DEFAULT_WORKTREE_MODE } from '../types/generated/WorktreeModeDefaults';
import {
  createAiContextPortabilityPr,
  updateMeshColumn,
  updateMeshPoolSize,
  updateMeshUseWorktree,
  updateWorktreeBaseRef,
} from './tauri/mesh';

export type MeshCreateWorktreeMode = 'branched' | 'detached';

export type MeshCreateBaseRef = 'fresh' | 'head';

export interface MeshCreateSettings {
  useWorktree: boolean;
  derivedUseWorktree: boolean;
  worktreeMode: MeshCreateWorktreeMode;
  baseRef: MeshCreateBaseRef;
  defaultProvider: string;
  openPortabilityPr: boolean;
}

export interface MeshCreateSettingsOutcome {
  failures: string[];
  portabilityPrUrl: string | null;
  portabilityPrSkipped: boolean;
}

export interface PortabilityWork {
  needed: boolean;
  summary: string;
}

export function portabilityWork(status: AiContextStatus): PortabilityWork {
  const hasClaude = status.claude_md_exists || status.skills_dir_exists;
  const needsAgentsMd = status.claude_md_exists && !status.agents_md_exists;
  const needsAgentsSkills = status.skills_dir_exists && !status.agents_skills_exists;
  const needsGitignore = hasClaude && !status.gitignore_has_agent_patterns;
  const needed = needsAgentsMd || needsAgentsSkills || needsGitignore;

  const adds: string[] = [];
  if (needsAgentsMd) adds.push('AGENTS.md');
  if (needsAgentsSkills) adds.push('.agents/skills');
  if (needsGitignore) adds.push('an agent-harness block in .gitignore');

  return {
    needed,
    summary: needed
      ? `Opens a pull request adding ${adds.join(', ')}, so Codex, OpenCode and Antigravity read the same project context as Claude.`
      : '',
  };
}

export const DEFAULT_MESH_CREATE_SETTINGS: MeshCreateSettings = {
  useWorktree: true,
  derivedUseWorktree: true,
  worktreeMode: DEFAULT_WORKTREE_MODE,
  baseRef: 'fresh',
  defaultProvider: '',
  openPortabilityPr: false,
};

export async function applyMeshCreateSettings(
  meshId: number,
  settings: MeshCreateSettings,
): Promise<MeshCreateSettingsOutcome> {
  const failures: string[] = [];
  const attempt = async (label: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      failures.push(`${label}: ${formatError(error)}`);
    }
  };

  if (settings.useWorktree !== settings.derivedUseWorktree) {
    await attempt('Isolated worktrees', () =>
      updateMeshUseWorktree(meshId, settings.useWorktree),
    );
    await attempt('Warm worktree pool', () =>
      updateMeshPoolSize(meshId, settings.useWorktree ? 1 : 0),
    );
  }
  if (settings.useWorktree) {
    if (settings.worktreeMode !== DEFAULT_WORKTREE_MODE) {
      await attempt('Worktree mode', () =>
        updateMeshColumn(meshId, 'worktree_mode', settings.worktreeMode),
      );
    }
    if (settings.baseRef === 'head') {
      await attempt('Starting point', () => updateWorktreeBaseRef(meshId, 'head'));
    }
  }
  if (settings.defaultProvider !== '') {
    await attempt('Default provider', () =>
      updateMeshColumn(meshId, 'default_provider', settings.defaultProvider),
    );
  }

  let portabilityPrUrl: string | null = null;
  let portabilityPrSkipped = false;
  if (settings.openPortabilityPr) {
    try {
      portabilityPrUrl = await createAiContextPortabilityPr(meshId);
    } catch (error) {
      const message = formatError(error);
      if (message.includes('Nothing to port')) {
        portabilityPrSkipped = true;
      } else {
        failures.push(`Portability PR: ${message}`);
      }
    }
  }

  return { failures, portabilityPrUrl, portabilityPrSkipped };
}
