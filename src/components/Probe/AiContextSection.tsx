import { formatError } from '../../lib/errorUtils';
import { useEffect, useState } from 'react';
import {
  detectAiContext,
  createAiContextPortabilityPr,
  type AiContextStatus,
} from '../../lib/tauri';

interface AiContextSectionProps {
  meshId: number;
  meshPath: string;
  isAuthenticated: boolean;
}

/**
 * Detects a project's Claude AI context (CLAUDE.md / .claude/skills) and offers
 * to open a PR mirroring it as AGENTS.md + .agents/skills symlinks, so Codex,
 * OpenCode and Antigravity read the same context.
 */
export function AiContextSection({ meshId, meshPath, isAuthenticated }: AiContextSectionProps) {
  const [status, setStatus] = useState<AiContextStatus | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setStatus(null);
    detectAiContext(meshPath)
      .then((s) => alive && setStatus(s))
      .catch(() => alive && setStatus(null));
    return () => {
      alive = false;
    };
  }, [meshPath]);

  if (!status) return null;

  const hasClaude = status.claude_md_exists || status.skills_dir_exists;
  const needsAgentsMd = status.claude_md_exists && !status.agents_md_exists;
  const needsAgentsSkills = status.skills_dir_exists && !status.agents_skills_exists;
  // Issue #1401: a repo can already have AGENTS.md + .agents/skills but
  // still lack the agent-harness ignore block in its `.gitignore`. That
  // happens to projects ported before this PR. Treat the missing block
  // as a standalone reason to open a portability PR — `gitignore_update_for_portability`
  // is the only path that supports it, so the backend will accept it.
  const needsGitignoreUpdate =
    hasClaude && !status.gitignore_has_agent_patterns;
  const needsSymlinkWork = needsAgentsMd || needsAgentsSkills;
  const needsWork = needsSymlinkWork || needsGitignoreUpdate;
  const hasOnlyGitignoreWork = needsGitignoreUpdate && !needsSymlinkWork;

  // Nothing Claude-shaped to port — keep the panel quiet.
  if (!hasClaude) return null;

  const handleCreate = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const url = await createAiContextPortabilityPr(meshId);
      setPrUrl(url);
    } catch (e) {
      setError(formatError(e));
    } finally {
      setSubmitting(false);
    }
  };

  if (prUrl) {
    return (
      <div className="rounded-md border border-status-success/30 bg-status-success-bg p-3">
        <p className="text-micro text-status-success font-medium mb-1">Portability PR created!</p>
        <a
          href={prUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-micro text-text-secondary hover:text-text-primary hover:underline break-all"
        >
          {prUrl}
        </a>
      </div>
    );
  }

  return (
    <div className="rounded-md border border-border-default p-3 space-y-2" data-testid="ai-context-card">
      <p className="text-micro font-medium text-text-primary">AI context portability</p>

      {/* Issue #2465 — the dock resizes to 240px (`PROBE_PANEL_BOUNDS`), where
          these rows are wider than the card: `.claude/skills → .agents/skills
          ✓` measured scrollWidth 204 against clientWidth 189. They wrap instead
          of overflowing — `flex-wrap` for the row, `break-all` on the unspaced
          path spans (a word-boundary break has nowhere to land) and `break-words`
          on the prose label that used to squash into a one-word column. */}
      <div className="space-y-0.5 text-micro text-text-secondary">
        {status.claude_md_exists && (
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="font-mono text-text-primary break-all min-w-0">CLAUDE.md</span>
            <span>→</span>
            <span className="font-mono text-text-primary break-all min-w-0">AGENTS.md</span>
            {status.agents_md_exists ? (
              <span className="text-status-success">✓</span>
            ) : (
              <span className="text-text-muted break-words min-w-0">(will create)</span>
            )}
          </div>
        )}
        {status.skills_dir_exists && (
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="font-mono text-text-primary break-all min-w-0">.claude/skills</span>
            <span>→</span>
            <span className="font-mono text-text-primary break-all min-w-0">.agents/skills</span>
            {status.agents_skills_exists ? (
              <span className="text-status-success">✓</span>
            ) : (
              <span className="text-text-muted break-words min-w-0">(will create, {status.skill_count} skills)</span>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="font-mono text-text-primary break-all min-w-0">.gitignore</span>
          <span className="text-text-muted break-words min-w-0">(agent harness runtime rules)</span>
          {status.gitignore_has_agent_patterns ? (
            <span className="text-status-success">✓</span>
          ) : (
            <span className="text-text-muted break-words min-w-0">(will update)</span>
          )}
        </div>
      </div>

      {!needsWork ? (
        <p className="text-micro text-status-success">Already portable — Codex, OpenCode &amp; Antigravity can read this context.</p>
      ) : (
        <>
          <p className="text-micro text-text-muted leading-snug">
            {hasOnlyGitignoreWork
              ? 'Opens a PR amending .gitignore so agent-harness runtime files (e.g. .agents/hooks.json) do not pollute git status.'
              : 'Opens a PR adding the symlinks above (and amending .gitignore so agent-harness runtime files like .agents/hooks.json do not pollute git status). Note: a git symlink checked out on Windows without Developer Mode becomes a plain text file; macOS/Linux and Windows+Dev Mode resolve it correctly.'}
          </p>
          {error && <p className="text-micro text-status-error">{error}</p>}
          {!isAuthenticated ? (
            <span className="text-micro text-status-error">Run `gh auth login` first</span>
          ) : (
            <button
              onClick={handleCreate}
              disabled={submitting}
              className="w-full bg-accent-cyan/10 hover:bg-accent-cyan/20 text-accent-cyan text-micro py-1.5 rounded-md transition-colors disabled:opacity-50"
            >
              {submitting ? 'Creating PR…' : 'Make AI context portable'}
            </button>
          )}
        </>
      )}
    </div>
  );
}
