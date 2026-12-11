import { SpawnOptionPicker } from '../Providers/SpawnOptionPicker';
import type { ProviderInfo } from '../../types/generated/ProviderInfo';
import type { MeshCreateBaseRef, MeshCreateWorktreeMode } from '../../lib/meshCreateSettings';

const SECTION_LABEL = 'text-micro uppercase tracking-wide text-text-muted mb-1.5';

export type PortabilityOffer =
  | { kind: 'none' }
  | { kind: 'available'; summary: string }
  | { kind: 'unknown' };

interface MeshCreateSettingsProps {
  canCutWorktrees: boolean | null;
  useWorktree: boolean;
  onUseWorktreeChange: (next: boolean) => void;
  worktreeMode: MeshCreateWorktreeMode;
  onWorktreeModeChange: (next: MeshCreateWorktreeMode) => void;
  baseRef: MeshCreateBaseRef;
  onBaseRefChange: (next: MeshCreateBaseRef) => void;
  providers: ProviderInfo[];
  defaultProvider: string;
  onDefaultProviderChange: (next: string) => void;
  appWideDefaultLabel: string;
  portability: PortabilityOffer;
  openPortabilityPr: boolean;
  onPortabilityChange: (next: boolean) => void;
  disabled: boolean;
}

const BASE_REF_OPTIONS: { value: MeshCreateBaseRef; label: string }[] = [
  { value: 'fresh', label: 'Fresh — new agent starts from the base branch' },
  { value: 'head', label: 'Head — new agent starts from this folder\u2019s current commit' },
];

const WORKTREE_MODE_OPTIONS: { value: MeshCreateWorktreeMode; label: string }[] = [
  { value: 'branched', label: 'Branched — a real Git branch per agent (default)' },
  { value: 'detached', label: 'Detached — detached HEAD per agent' },
];

export function MeshCreateSettings({
  canCutWorktrees,
  useWorktree,
  onUseWorktreeChange,
  worktreeMode,
  onWorktreeModeChange,
  baseRef,
  onBaseRefChange,
  providers,
  defaultProvider,
  onDefaultProviderChange,
  appWideDefaultLabel,
  portability,
  openPortabilityPr,
  onPortabilityChange,
  disabled,
}: MeshCreateSettingsProps) {
  const worktreesAvailable = canCutWorktrees === true;
  const worktreeNote =
    canCutWorktrees === null
      ? 'Choose a folder to see whether agents can work in isolated worktrees.'
      : canCutWorktrees
        ? 'Each agent gets its own checkout of this repository. Your folder is not modified.'
        : 'This folder has no Git repository to cut worktrees from, so agents will work directly in it.';

  return (
    <div className="mb-4 space-y-3" data-testid="mesh-create-settings">
      <div>
        <div className={SECTION_LABEL}>Project settings</div>
        <div className="flex items-start gap-2">
          <input
            id="mesh-create-worktrees"
            type="checkbox"
            checked={worktreesAvailable && useWorktree}
            disabled={disabled || !worktreesAvailable}
            onChange={(e) => onUseWorktreeChange(e.target.checked)}
            aria-describedby="mesh-create-worktrees-note"
            className="mt-0.5 accent-accent-cyan disabled:opacity-50"
          />
          <div className="min-w-0">
            <label
              htmlFor="mesh-create-worktrees"
              className={`text-micro ${
                worktreesAvailable ? 'text-text-primary cursor-pointer' : 'text-text-muted'
              }`}
            >
              Isolated worktrees
            </label>
            <p id="mesh-create-worktrees-note" className="text-micro text-text-secondary">
              {worktreeNote}
            </p>
          </div>
        </div>
      </div>

      {worktreesAvailable && useWorktree && (
        <details className="pl-5" data-testid="mesh-create-advanced">
          <summary className="cursor-pointer text-micro text-accent-cyan">
            Advanced worktree options
          </summary>
          <div className="mt-2 space-y-3">
            <fieldset className="border-0 p-0 m-0 space-y-1.5">
              <legend className="text-micro text-text-muted mb-1">Starting point</legend>
              {BASE_REF_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex items-start gap-2 text-micro text-text-primary cursor-pointer"
                >
                  <input
                    type="radio"
                    name="mesh-create-baseref"
                    value={option.value}
                    checked={baseRef === option.value}
                    disabled={disabled}
                    onChange={() => onBaseRefChange(option.value)}
                    className="mt-0.5 accent-accent-cyan"
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </fieldset>
            {baseRef === 'head' && (
              <p className="text-micro text-text-secondary">
                Head is stored in .claude/settings.json, so Buildmesh writes that file inside this
                folder.
              </p>
            )}
            <fieldset className="border-0 p-0 m-0 space-y-1.5">
              <legend className="text-micro text-text-muted mb-1">Worktree mode</legend>
              {WORKTREE_MODE_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex items-start gap-2 text-micro text-text-primary cursor-pointer"
                >
                  <input
                    type="radio"
                    name="mesh-create-mode"
                    value={option.value}
                    checked={worktreeMode === option.value}
                    disabled={disabled}
                    onChange={() => onWorktreeModeChange(option.value)}
                    className="mt-0.5 accent-accent-cyan"
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </fieldset>
          </div>
        </details>
      )}

      <div>
        <label htmlFor="mesh-create-provider" className={`block ${SECTION_LABEL}`}>
          Default provider
        </label>
        <SpawnOptionPicker
          id="mesh-create-provider"
          ariaLabel="Default provider"
          providers={providers}
          value={defaultProvider || null}
          unsetLabel={`Inherit (${appWideDefaultLabel})`}
          unsetValue=""
          onSelect={(next) => onDefaultProviderChange(next ?? '')}
          disabled={disabled}
        />
        <p className="mt-1 text-micro text-text-secondary">
          Which agent harness new agents in this mesh start with.
        </p>
      </div>

      {portability.kind !== 'none' && (
        <div className="flex items-start gap-2">
          <input
            id="mesh-create-portability"
            type="checkbox"
            checked={openPortabilityPr}
            disabled={disabled}
            onChange={(e) => onPortabilityChange(e.target.checked)}
            aria-describedby="mesh-create-portability-note"
            className="mt-0.5 accent-accent-cyan"
          />
          <div className="min-w-0">
            <label htmlFor="mesh-create-portability" className="text-micro text-text-primary cursor-pointer">
              Open a portability pull request now
            </label>
            <p id="mesh-create-portability-note" className="text-micro text-text-secondary">
              {portability.kind === 'available'
                ? portability.summary
                : 'If the cloned repository needs it, Buildmesh opens a pull request on its origin adding AGENTS.md, .agents/skills and an agent-harness block in .gitignore.'}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
