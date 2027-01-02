import { useCallback } from 'react';
import { formatError } from '../lib/errorUtils';
import { lastPromptKey } from '../lib/uplink';
import { readUplinkComposer, useUplinkStore } from '../stores/uplinkStore';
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
    const key = now.key ?? newKey();
    const others = () => readUplinkComposer(nodeId).pending.filter(prompt => prompt.key !== key);
    const sent = { key, text, state: 'sending' as const, after: lastPromptKey(entries), sentAt: Date.now() };
    update(nodeId, { sending: true, error: '', key, pending: [...others(), sent] });
    try {
      const state = await deliver(nodeId, key, text);
      const draft = readUplinkComposer(nodeId).draft;
      update(nodeId, {
        sending: false, key: null, draft: draft.trim() === text ? '' : draft,
        pending: [...others(), { ...sent, state, sentAt: Date.now() }],
      });
      onSent();
    } catch (error) {
      update(nodeId, { sending: false, error: formatError(error), pending: others() });
      onError?.(error);
    }
  }, [nodeId, entries, deliver, onSent, onError]);
}
