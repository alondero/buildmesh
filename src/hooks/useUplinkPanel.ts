import { useEffect } from 'react';
import { lastPromptKey, promptsSince } from '../lib/uplink';
import { useUplinkStore, type UplinkPanel } from '../stores/uplinkStore';
import type { UplinkEntry } from '../types/generated/UplinkEntry';

export function useUplinkPanel(nodeId: number, entries: readonly UplinkEntry[], loaded: boolean): UplinkPanel | undefined {
  const panel = useUplinkStore(s => s.panels[nodeId]);
  const hidePanel = useUplinkStore(s => s.hidePanel);
  const anchorPanel = useUplinkStore(s => s.anchorPanel);
  useEffect(() => {
    if (!panel || !loaded) return;
    if (panel.after === undefined) anchorPanel(nodeId, lastPromptKey(entries));
    else if (promptsSince(entries, panel.after) > panel.waiting) hidePanel(nodeId);
  }, [panel, loaded, entries, nodeId, hidePanel, anchorPanel]);
  return panel;
}
