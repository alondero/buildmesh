import { useCallback } from 'react';
import { formatError } from '../lib/errorUtils';
import { PANEL_WARNING, holdsUnsentText, lastPromptKey, showsInTerminal } from '../lib/uplink';
import { newPanel, readUplinkComposer, useUplinkStore } from '../stores/uplinkStore';
import type { UplinkDelivery } from '../types/generated/UplinkDelivery';
import type { UplinkEntry } from '../types/generated/UplinkEntry';

function newKey(): string {
  const id = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint32Array(4)), part => part.toString(16)).join('-');
  return `uplink-${id}`;
}

export function useUplinkSend(
  nodeId: number, entries: readonly UplinkEntry[],
  deliver: (nodeId: number, key: string, text: string) => Promise<UplinkDelivery>,
  onSent: () => void, onError?: (error: unknown) => void,
): () => Promise<void> {
  return useCallback(async () => {
    const update = useUplinkStore.getState().updateComposer;
    const now = readUplinkComposer(nodeId);
    const text = now.draft.trim();
    if (!text || now.sending) return;
    const { panels, commands, showPanel, warnPanel, hidePanel } = useUplinkStore.getState();
    const panel = panels[nodeId];
    if (panel && !panel.warned) {
      warnPanel(nodeId);
      update(nodeId, { error: PANEL_WARNING });
      return;
    }
    const inTerminal = showsInTerminal(text, commands[nodeId]?.commands ?? []);
    const key = now.key ?? newKey();
    const others = () => readUplinkComposer(nodeId).pending.filter(prompt => prompt.key !== key);
    const sent = { key, text, state: 'sending' as const, after: lastPromptKey(entries), sentAt: Date.now() };
    update(nodeId, { sending: true, error: '', key, pending: inTerminal ? others() : [...others(), sent] });
    if (inTerminal) showPanel(nodeId, newPanel(nodeId, text, entries));
    try {
      const state = await deliver(nodeId, key, text);
      const draft = readUplinkComposer(nodeId).draft;
      update(nodeId, {
        sending: false, key: null, draft: draft.trim() === text ? '' : draft,
        pending: inTerminal ? others() : [...others(), { ...sent, state, sentAt: Date.now() }],
      });
      if (panel && !inTerminal) hidePanel(nodeId);
      onSent();
    } catch (error) {
      const reason = formatError(error);
      update(nodeId, { sending: false, error: reason, pending: others() });
      if (holdsUnsentText(reason)) showPanel(nodeId, { ...newPanel(nodeId, null, entries), warned: true });
      else if (inTerminal && !panel) hidePanel(nodeId);
      onError?.(error);
    }
  }, [nodeId, entries, deliver, onSent, onError]);
}
