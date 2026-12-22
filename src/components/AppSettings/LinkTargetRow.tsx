import { useState } from 'react';
import { setAppLinkTarget } from '../../lib/tauri/preferences';
import { formatError } from '../../lib/errorUtils';
import { useBrowserStore } from '../../stores/browserStore';
import type { LinkTarget } from '../../types/generated/LinkTarget';
import { SegmentedRadio } from './SegmentedRadio';
import { SettingsRow } from './SettingsRow';
import { useSettingsData } from './SettingsDataContext';

export function LinkTargetRow() {
  const { prefsLoaded, preferences, loadPreferences, setError } = useSettingsData();
  const [pending, setPending] = useState<LinkTarget | null>(null);
  const value = pending ?? preferences?.link_target ?? 'system';

  const choose = async (target: LinkTarget) => {
    if (target === value) return;
    setPending(target);
    setError(null);
    try {
      await setAppLinkTarget(target);
      useBrowserStore.getState().setLinkTarget(target);
      await loadPreferences();
    } catch (error) {
      setError(formatError(error));
    } finally {
      setPending(null);
    }
  };

  return (
    <SettingsRow
      label="Open links in"
      controlClassName="shrink-0"
      details="Buildmesh opens a terminal's web links in that agent's Browser tab, and panel links in the active agent's. Links in dialogs and sign-in links it recognises use your system browser."
    >
      <SegmentedRadio id="link-target" name="link-target" label="Open links in"
        value={value} disabled={!prefsLoaded || pending !== null} onChange={target => void choose(target)}
        options={[
          { value: 'system', label: 'System browser', testId: 'link-target-system' },
          { value: 'buildmesh', label: 'Buildmesh', testId: 'link-target-buildmesh' },
        ]} />
    </SettingsRow>
  );
}
