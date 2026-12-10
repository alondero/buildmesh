import { useCallback, useEffect, useRef, useState } from 'react';
import { setSubqApiKey } from '../../lib/tauri/circuit';
import type { AppPreferences } from '../../types/generated/AppPreferences';
import { formatError } from '../../lib/errorUtils';
import { useBlurCommit } from '../../hooks/useBlurCommit';
import { SettingsRow } from './SettingsRow';
import { useSettingsData } from './SettingsDataContext';

export const SNAP_DEFAULT_MODEL = 'subq-snap-1.3';

export function snapModel(selection: string | null): string | null {
  if (selection === 'snap') return SNAP_DEFAULT_MODEL;
  return selection?.startsWith('snap:') ? selection.slice('snap:'.length) : null;
}

export function snapLabel(selection: string): string {
  const model = snapModel(selection);
  return model === SNAP_DEFAULT_MODEL ? 'SubQ Snap' : `SubQ Snap (${model})`;
}

const inputClass =
  'w-full bg-bg-card border border-border-subtle rounded-md px-4 py-2.5 text-base text-text-primary focus:outline-none focus:border-accent-cyan disabled:opacity-50';

export function SubqSnapRows({
  classifier,
  onSelectClassifier,
}: {
  classifier: string | null;
  onSelectClassifier: (next: string) => void;
}) {
  const { prefsLoaded, preferences, loadPreferences, setError, siteDirtyChange } = useSettingsData();
  const commitOnBlur = useBlurCommit();
  const [keyDraft, setKeyDraft] = useState('');
  const [keySaving, setKeySaving] = useState(false);
  const [adoptedPrefs, setAdoptedPrefs] = useState<AppPreferences | null>(null);
  const keySavedRef = useRef('');
  const model = snapModel(classifier);
  const [modelDraft, setModelDraft] = useState('');
  const [adoptedClassifier, setAdoptedClassifier] = useState<string | null>(null);

  if (preferences && preferences !== adoptedPrefs) {
    setAdoptedPrefs(preferences);
    setKeyDraft(preferences.subq_api_key ?? '');
  }
  if (classifier !== adoptedClassifier) {
    setAdoptedClassifier(classifier);
    setModelDraft(model && model !== SNAP_DEFAULT_MODEL ? model : '');
  }

  useEffect(() => {
    if (preferences) keySavedRef.current = preferences.subq_api_key ?? '';
  }, [preferences]);

  useEffect(() => () => {
    siteDirtyChange('subq-api-key', false);
    siteDirtyChange('subq-snap-model', false);
  }, [siteDirtyChange]);

  const commitKey = useCallback(async () => {
    const trimmed = keyDraft.trim();
    siteDirtyChange('subq-api-key', false);
    if (trimmed === keySavedRef.current) {
      setKeyDraft(trimmed);
      return;
    }
    const previous = keySavedRef.current;
    keySavedRef.current = trimmed;
    setKeySaving(true);
    setError(null);
    try {
      await setSubqApiKey(trimmed === '' ? null : trimmed);
      await loadPreferences();
    } catch (cause) {
      keySavedRef.current = previous;
      setKeyDraft(previous);
      setError(formatError(cause));
    } finally {
      setKeySaving(false);
    }
  }, [keyDraft, loadPreferences, setError, siteDirtyChange]);

  const commitModel = () => {
    const trimmed = modelDraft.trim();
    siteDirtyChange('subq-snap-model', false);
    const next = trimmed === '' || trimmed === SNAP_DEFAULT_MODEL ? 'snap' : `snap:${trimmed}`;
    setModelDraft(next === 'snap' ? '' : trimmed);
    if (next !== classifier) onSelectClassifier(next);
  };

  const keyMissing = prefsLoaded && !(preferences?.subq_api_key ?? '').trim();

  return (
    <>
      <SettingsRow
        label="SubQ API key"
        htmlFor="subq-api-key"
        summary="Lets the Circuit classifier use SubQ Snap."
        details={
          <>
            On Windows the key is stored in Credential Manager rather than in{' '}
            <span className="font-mono">preferences.json</span>, and left out of
            redacted state exports. Create a key in the SubQ console. Clear the
            field to remove the key.
          </>
        }
      >
        <input
          id="subq-api-key"
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label="SubQ API key"
          placeholder="No key saved"
          value={keyDraft}
          disabled={!prefsLoaded || keySaving}
          onChange={(event) => {
            setKeyDraft(event.target.value);
            siteDirtyChange('subq-api-key', event.target.value.trim() !== keySavedRef.current);
          }}
          onBlur={commitOnBlur(commitKey)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void commitKey();
          }}
          className={inputClass}
        />
      </SettingsRow>
      <p className="pb-2 text-meta text-text-muted">
        With SubQ Snap as the Circuit classifier, each classified report&apos;s text is sent to
        SubQ, and SubQ&apos;s data retention terms apply.
      </p>
      {model !== null && keyMissing && (
        <p role="alert" className="pb-2 text-meta text-status-warning">
          SubQ Snap is selected but no SubQ API key is saved, so Circuit classifications fail
          until you add one above or choose another classifier.
        </p>
      )}
      {model !== null && (
        <SettingsRow
          label="SubQ Snap model"
          htmlFor="subq-snap-model"
          summary="Snap model the Circuit classifier asks."
          details={
            <>
              Leave empty for {SNAP_DEFAULT_MODEL}. Snap answers below 0.8 probability are
              treated as &quot;could not tell&quot; and retried like any other classifier failure.
            </>
          }
        >
          <input
            id="subq-snap-model"
            type="text"
            spellCheck={false}
            aria-label="SubQ Snap model"
            placeholder={SNAP_DEFAULT_MODEL}
            value={modelDraft}
            disabled={!prefsLoaded}
            onChange={(event) => {
              setModelDraft(event.target.value);
              const current = model === SNAP_DEFAULT_MODEL ? '' : model;
              siteDirtyChange('subq-snap-model', event.target.value.trim() !== current);
            }}
            onBlur={commitOnBlur(commitModel)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitModel();
            }}
            className={inputClass}
          />
        </SettingsRow>
      )}
    </>
  );
}
