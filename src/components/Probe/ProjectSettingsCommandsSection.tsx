import { useMeshSettingsStore } from '../../stores/meshSettingsStore';
import { PROJECT_PRESETS, resolvePreset } from '../../lib/projectPresets';
import { ProbeSection } from './ProbeSection';
import { Field } from './Field';

export function ProjectSettingsCommandsSection() {
  const form = useMeshSettingsStore((s) => s.form);
  const detected = useMeshSettingsStore((s) => s.detected);
  const editForm = useMeshSettingsStore((s) => s.editForm);
  const save = useMeshSettingsStore((s) => s.save);
  const applyPreset = useMeshSettingsStore((s) => s.applyPreset);
  const saveCustomCommands = useMeshSettingsStore((s) => s.saveCustomCommands);

  const applyPresetById = async (id: string) => {
    const preset = resolvePreset(id, detected?.node_scripts);
    if (!preset) return;
    await applyPreset(preset);
  };

  const updateCustomCommand = (index: number, patch: Partial<{ name: string; command: string }>) => {
    editForm({
      customCommands: form.customCommands.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row
      ),
    });
  };

  return (
    <>
      <ProbeSection
        title="Build and run"
        testId="project-settings-build-run"
        description="Commands used to build and run this project."
      >
        <Field label="Project preset" htmlFor="mesh-prop-preset">
          <select
            id="mesh-prop-preset"
            value=""
            onChange={(e) => {
              if (e.target.value) void applyPresetById(e.target.value);
            }}
            className="w-full bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary focus:outline-none focus:border-accent-cyan"
          >
            <option value="">Choose a preset to fill Build/Run…</option>
            {PROJECT_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {detected?.preset_id === p.id
                  ? `✓ ${p.label} (detected)`
                  : p.label}
              </option>
            ))}
          </select>
          {detected?.preset_id &&
            !form.buildCommand.trim() &&
            !form.runCommand.trim() && (
              <div className="mt-2 flex items-start gap-2 bg-accent-cyan/5 border border-accent-cyan/30 rounded-md px-2 py-1.5">
                <span className="text-micro text-text-secondary flex-1">
                  Looks like a{' '}
                  <span className="text-text-primary">{detected.label}</span>{' '}
                  project.
                </span>
                <button
                  type="button"
                  onClick={() => void applyPresetById(detected.preset_id!)}
                  className="text-micro text-text-secondary hover:text-text-primary font-medium transition-colors"
                >
                  Apply preset
                </button>
              </div>
            )}
        </Field>

        <Field label="Build command" htmlFor="mesh-prop-build" hint="custom">
          <input
            id="mesh-prop-build"
            type="text"
            value={form.buildCommand}
            onChange={(e) => editForm({ buildCommand: e.target.value })}
            onBlur={(e) => void save('buildCommand', e.target.value)}
            placeholder="e.g., npm run build — type to override, or pick a preset above"
            className="w-full bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary placeholder:text-text-muted placeholder:italic focus:outline-none focus:border-accent-cyan"
          />
        </Field>

        <Field label="Run command" htmlFor="mesh-prop-run" hint="custom">
          <input
            id="mesh-prop-run"
            type="text"
            value={form.runCommand}
            onChange={(e) => editForm({ runCommand: e.target.value })}
            onBlur={(e) => void save('runCommand', e.target.value)}
            placeholder="e.g., npm run dev — type to override, or pick a preset above"
            className="w-full bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary placeholder:text-text-muted placeholder:italic focus:outline-none focus:border-accent-cyan"
          />
        </Field>
        <Field
          label="Root build command"
          htmlFor="mesh-prop-root-build"
          hint="optional — falls back to build command"
        >
          <input
            id="mesh-prop-root-build"
            type="text"
            value={form.rootBuildCommand}
            onChange={(e) => editForm({ rootBuildCommand: e.target.value })}
            onBlur={(e) => void save('rootBuildCommand', e.target.value)}
            placeholder="e.g., cargo build --workspace — run from the mesh root"
            className="w-full bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary placeholder:text-text-muted placeholder:italic focus:outline-none focus:border-accent-cyan"
          />
        </Field>

        <Field
          label="Root run command"
          htmlFor="mesh-prop-root-run"
          hint="optional — falls back to run command"
        >
          <input
            id="mesh-prop-root-run"
            type="text"
            value={form.rootRunCommand}
            onChange={(e) => editForm({ rootRunCommand: e.target.value })}
            onBlur={(e) => void save('rootRunCommand', e.target.value)}
            placeholder="e.g., npm run lint --workspaces — run from the mesh root"
            className="w-full bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary placeholder:text-text-muted placeholder:italic focus:outline-none focus:border-accent-cyan"
          />
        </Field>
      </ProbeSection>

      <ProbeSection
        title="Custom mesh commands"
        testId="project-settings-custom-commands"
        description="One-line commands shown in the mesh context menu and run in a terminal at the mesh root. A web address or an HTML file opens in a Browser tab instead."
      >
        <div data-testid="custom-commands-editor">
          {form.customCommands.map((row, index) => (
            <div key={index} data-testid="custom-command-row" className="mb-2 flex flex-wrap gap-2">
              <input
                aria-label={`Custom command ${index + 1} name`}
                type="text"
                value={row.name}
                onChange={(e) => updateCustomCommand(index, { name: e.target.value })}
                placeholder="Name"
                className="min-w-0 flex-1 basis-24 bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent-cyan"
              />
              <input
                aria-label={`Custom command ${index + 1} command`}
                type="text"
                value={row.command}
                onChange={(e) => updateCustomCommand(index, { command: e.target.value })}
                placeholder="git pull && npm run build, or docs/index.html"
                className="min-w-0 flex-[1.4] basis-36 bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent-cyan"
              />
              <button
                type="button"
                aria-label={`Save custom command ${index + 1}`}
                onClick={() => void saveCustomCommands(form.customCommands)}
                className="px-2 py-1.5 text-micro text-text-secondary hover:text-text-primary bg-bg-card hover:bg-bg-card-hover border border-border-subtle rounded-md transition-colors"
              >
                Save
              </button>
              <button
                type="button"
                aria-label={`Delete custom command ${index + 1}`}
                onClick={() => void saveCustomCommands(form.customCommands.filter((_, rowIndex) => rowIndex !== index))}
                className="px-2 py-1.5 text-micro text-status-error hover:bg-status-error/10 border border-border-subtle rounded-md transition-colors"
              >
                Delete
              </button>
            </div>
          ))}
          <button
            type="button"
            data-testid="add-custom-command"
            disabled={form.customCommands.length >= 10}
            onClick={() => editForm({
              customCommands: [...form.customCommands, { name: '', command: '' }],
            })}
            className="px-2 py-1.5 text-micro text-text-secondary hover:text-text-primary bg-bg-card hover:bg-bg-card-hover border border-border-subtle rounded-md transition-colors disabled:opacity-50"
          >
            Add command
          </button>
          <p className="mt-2 text-micro text-text-muted">
            Up to 10 commands. Names are unique without regard to case.
          </p>
        </div>
      </ProbeSection>
    </>
  );
}
