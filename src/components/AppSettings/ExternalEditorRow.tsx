import { useEffect, useRef, useState } from 'react';
import { setAppExternalEditor } from '../../lib/tauri/preferences';
import { formatError } from '../../lib/errorUtils';
import { useBlurCommit } from '../../hooks/useBlurCommit';
import { SettingsRow } from './SettingsRow';
import { useSettingsData } from './SettingsDataContext';

export function ExternalEditorRow() {
  const { prefsLoaded, preferences, loadPreferences, setError, siteDirtyChange } = useSettingsData();
  const commitOnBlur = useBlurCommit();
  const saved = preferences?.external_editor?.trim() ?? '';
  const [draft, setDraft] = useState(saved);
  const [adopted, setAdopted] = useState(saved);
  const [saving, setSaving] = useState(false);
  const savedRef = useRef(saved);

  if (saved !== adopted) {
    setAdopted(saved);
    setDraft(saved);
  }
  useEffect(() => { savedRef.current = saved; }, [saved]);

  const commit = async () => {
    const next = draft.trim();
    setDraft(next);
    siteDirtyChange('external-editor', false);
    if (next === savedRef.current) return;
    const previous = savedRef.current;
    savedRef.current = next;
    setSaving(true);
    setError(null);
    try {
      await setAppExternalEditor(next === '' ? null : next);
      await loadPreferences();
    } catch (error) {
      savedRef.current = previous;
      setDraft(previous);
      setError(formatError(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsRow
      label="External editor"
      htmlFor="external-editor"
      summary="Program a Channel uses to open a file an agent mentioned."
      controlClassName="w-72 shrink-0"
      details={
        <>
          A program name on your PATH (for example <code>code</code>) or the full path to an
          editor. Buildmesh starts it with the file as its only argument, without a shell, so a
          script an agent mentions goes to your editor instead of the program its file type is
          associated with. Choose an editor, not a shell or interpreter. Leave empty to preview
          files inside Buildmesh only.
        </>
      }
    >
      <input
        id="external-editor"
        type="text"
        aria-label="External editor"
        placeholder="Not set"
        value={draft}
        disabled={!prefsLoaded || saving}
        onChange={e => {
          setDraft(e.target.value);
          siteDirtyChange('external-editor', e.target.value.trim() !== savedRef.current);
        }}
        onBlur={commitOnBlur(commit)}
        onKeyDown={e => {
          if (e.key === 'Enter') void commit();
        }}
        className="w-full bg-bg-card border border-border-subtle rounded-md px-4 py-2.5 text-base text-text-primary focus:outline-none focus:border-accent-cyan disabled:opacity-50"
      />
    </SettingsRow>
  );
}
