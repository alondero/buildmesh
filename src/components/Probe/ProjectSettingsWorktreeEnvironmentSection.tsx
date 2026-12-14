import { useCallback, useEffect, useState } from 'react';
import {
  detectMeshWorktreeEnvironment,
  getMeshWorktreeEnvironment,
  previewWorktreeVariables,
  updateMeshWorktreeEnvironment,
} from '../../lib/tauri/mesh';
import type { ResolvedWorktreeVariable } from '../../types/generated/ResolvedWorktreeVariable';
import type { WorktreeEnvironment } from '../../types/generated/WorktreeEnvironment';
import type { WorktreeEnvironmentSuggestion } from '../../types/generated/WorktreeEnvironmentSuggestion';
import type { WorktreeVariable } from '../../types/generated/WorktreeVariable';
import { ProbeSection } from './ProbeSection';
import { Field } from './Field';

const INPUT_CLASS =
  'bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent-cyan';
const BUTTON_CLASS =
  'px-2 py-1.5 text-micro text-text-secondary hover:text-text-primary bg-bg-card hover:bg-bg-card-hover border border-border-subtle rounded-md transition-colors disabled:opacity-50';
const MAX_VARIABLES = 32;

interface Draft {
  setupCommand: string;
  variables: WorktreeVariable[];
}

const EMPTY_DRAFT: Draft = { setupCommand: '', variables: [] };

function toDraft(environment: WorktreeEnvironment | null | undefined): Draft {
  return {
    setupCommand: environment?.setup_command ?? '',
    variables: environment?.variables ?? [],
  };
}

function toEnvironment(draft: Draft): WorktreeEnvironment {
  return {
    setup_command: draft.setupCommand.trim() || null,
    variables: draft.variables.filter((row) => row.name.trim() || row.value.trim()),
  };
}

function mergeSuggestion(draft: Draft, suggestion: WorktreeEnvironment): Draft {
  const taken = new Set(draft.variables.map((row) => row.name.trim().toUpperCase()));
  return {
    setupCommand: draft.setupCommand.trim() || (suggestion.setup_command ?? ''),
    variables: [
      ...draft.variables,
      ...suggestion.variables.filter((row) => !taken.has(row.name.toUpperCase())),
    ],
  };
}

export function ProjectSettingsWorktreeEnvironmentSection({ meshId }: { meshId: number }) {
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [saved, setSaved] = useState<Draft>(EMPTY_DRAFT);
  const [preview, setPreview] = useState<ResolvedWorktreeVariable[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<WorktreeEnvironmentSuggestion | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let current = true;
    setSuggestion(null);
    setProblem(null);
    getMeshWorktreeEnvironment(meshId)
      .then((environment) => {
        if (!current) return;
        setDraft(toDraft(environment));
        setSaved(toDraft(environment));
      })
      .catch((error) => {
        if (current) setProblem(String(error));
      });
    return () => {
      current = false;
    };
  }, [meshId]);

  useEffect(() => {
    let current = true;
    previewWorktreeVariables(toEnvironment(draft))
      .then((resolved) => {
        if (!current) return;
        setPreview(resolved ?? []);
        setProblem(null);
      })
      .catch((error) => {
        if (current) setProblem(String(error));
      });
    return () => {
      current = false;
    };
  }, [draft]);

  const save = useCallback(
    async (next: Draft) => {
      try {
        const stored = await updateMeshWorktreeEnvironment(meshId, toEnvironment(next));
        setDraft(toDraft(stored));
        setSaved(toDraft(stored));
        setProblem(null);
      } catch (error) {
        setProblem(String(error));
      }
    },
    [meshId],
  );

  const editVariable = (index: number, patch: Partial<WorktreeVariable>) => {
    setDraft((previous) => ({
      ...previous,
      variables: previous.variables.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    }));
  };

  const detect = async () => {
    setDetecting(true);
    setCopied(false);
    try {
      setSuggestion(await detectMeshWorktreeEnvironment(meshId));
      setProblem(null);
    } catch (error) {
      setProblem(String(error));
    } finally {
      setDetecting(false);
    }
  };

  const copyPrompt = async (prompt: string) => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
    } catch (error) {
      setProblem(String(error));
    }
  };

  const variablesChanged = JSON.stringify(draft.variables) !== JSON.stringify(saved.variables);
  const suggested = suggestion?.environment;
  const hasSuggestion = Boolean(suggested?.setup_command || suggested?.variables.length);
  const uncovered = suggestion?.findings.filter((finding) => !finding.covered) ?? [];
  const covered = suggestion?.findings.filter((finding) => finding.covered) ?? [];

  return (
    <ProbeSection
      title="Worktree environment"
      testId="project-settings-worktree-environment"
      description="Prepares each new worktree and keeps the nodes running side by side from using the same ports or names."
    >
      <Field
        label="Setup command"
        htmlFor="mesh-worktree-setup"
        hint="runs once in each new worktree"
      >
        <input
          id="mesh-worktree-setup"
          type="text"
          value={draft.setupCommand}
          onChange={(e) => setDraft((previous) => ({ ...previous, setupCommand: e.target.value }))}
          onBlur={() => {
            if (draft.setupCommand.trim() !== saved.setupCommand) void save(draft);
          }}
          placeholder="e.g., npm ci"
          className={`w-full ${INPUT_CLASS}`}
        />
        <p className="mt-1 text-micro text-text-muted break-words">
          Pre-spawn worktrees run it ahead of time, so a new node starts ready. A node does not
          start when the command fails; the error shows its output.
        </p>
      </Field>

      <div data-testid="worktree-variables-editor">
        <p className="text-label text-text-muted mb-1">Variables for each worktree node</p>
        {draft.variables.map((row, index) => (
          <div key={index} data-testid="worktree-variable-row" className="mb-2 flex flex-wrap gap-2">
            <input
              aria-label={`Variable ${index + 1} name`}
              type="text"
              value={row.name}
              onChange={(e) => editVariable(index, { name: e.target.value })}
              placeholder="PORT"
              className={`min-w-0 flex-1 basis-24 ${INPUT_CLASS}`}
            />
            <input
              aria-label={`Variable ${index + 1} value`}
              type="text"
              value={row.value}
              onChange={(e) => editVariable(index, { value: e.target.value })}
              placeholder="{port}"
              className={`min-w-0 flex-[1.4] basis-36 ${INPUT_CLASS}`}
            />
            <button
              type="button"
              aria-label={`Delete variable ${index + 1}`}
              onClick={() =>
                setDraft((previous) => ({
                  ...previous,
                  variables: previous.variables.filter((_, rowIndex) => rowIndex !== index),
                }))
              }
              className="px-2 py-1.5 text-micro text-status-error hover:bg-status-error/10 border border-border-subtle rounded-md transition-colors"
            >
              Delete
            </button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={draft.variables.length >= MAX_VARIABLES}
            onClick={() =>
              setDraft((previous) => ({
                ...previous,
                variables: [...previous.variables, { name: '', value: '' }],
              }))
            }
            className={BUTTON_CLASS}
          >
            Add variable
          </button>
          <button
            type="button"
            disabled={!variablesChanged || problem !== null}
            onClick={() => void save(draft)}
            className={BUTTON_CLASS}
          >
            Save variables
          </button>
          <button type="button" disabled={detecting} onClick={() => void detect()} className={BUTTON_CLASS}>
            {detecting ? 'Detecting…' : 'Detect from project'}
          </button>
        </div>
        <p className="mt-2 text-micro text-text-muted break-words">
          Each worktree node gets its own block of 20 ports. Write {'{port}'} for the first,{' '}
          {'{port+1}'} to {'{port+19}'} for the rest, and {'{slot}'} for a small number unique to
          the node. The agent and its Build, Run and Terminal shells receive these; the project
          root keeps its own environment.
        </p>
      </div>

      {problem && (
        <p role="alert" className="text-micro text-status-error break-words">
          {problem}
        </p>
      )}

      {preview.length > 0 && (
        <div data-testid="worktree-variables-preview">
          <p className="text-label text-text-muted mb-1">What the first node receives</p>
          <ul className="space-y-0.5">
            {preview.map((variable) => (
              <li key={variable.name} className="text-micro text-text-secondary font-mono break-all">
                {variable.name}={variable.value}
              </li>
            ))}
          </ul>
        </div>
      )}

      {suggestion && (
        <div
          data-testid="worktree-environment-suggestion"
          className="space-y-2 bg-accent-cyan/5 border border-accent-cyan/30 rounded-md px-2 py-2"
        >
          {suggestion.findings.length === 0 && (
            <p className="text-micro text-text-secondary">
              Nothing in this project needs per-worktree settings.
            </p>
          )}
          {covered.length > 0 && (
            <div>
              <p className="text-label text-text-muted mb-1">Handled by the suggested settings</p>
              <ul className="space-y-0.5">
                {covered.map((finding, index) => (
                  <li key={index} className="text-micro text-text-secondary break-words">
                    <span className="font-mono text-text-primary">{finding.file}</span> — {finding.detail}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {uncovered.length > 0 && (
            <div>
              <p className="text-label text-text-muted mb-1">Needs a change in the project</p>
              <ul className="space-y-0.5">
                {uncovered.map((finding, index) => (
                  <li key={index} className="text-micro text-text-secondary break-words">
                    <span className="font-mono text-text-primary">{finding.file}</span> — {finding.detail}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {suggested?.setup_command && (
            <p className="text-micro text-text-secondary break-words">
              Suggested setup command:{' '}
              <span className="font-mono text-text-primary break-all">{suggested.setup_command}</span>
            </p>
          )}
          {suggested && suggested.variables.length > 0 && (
            <p className="text-micro text-text-secondary break-words">
              Suggested variables:{' '}
              <span className="font-mono text-text-primary break-all">
                {suggested.variables.map((row) => `${row.name}=${row.value}`).join('  ')}
              </span>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {hasSuggestion && suggested && (
              <button
                type="button"
                onClick={() => void save(mergeSuggestion(draft, suggested))}
                className={BUTTON_CLASS}
              >
                Apply suggestions
              </button>
            )}
            {suggestion.agent_prompt && (
              <button
                type="button"
                onClick={() => void copyPrompt(suggestion.agent_prompt!)}
                className={BUTTON_CLASS}
              >
                {copied ? 'Copied' : 'Copy instructions for an agent'}
              </button>
            )}
          </div>
        </div>
      )}
    </ProbeSection>
  );
}
