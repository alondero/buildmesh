import { useEffect, useSyncExternalStore } from 'react';
import { listHarnessLogins, type HarnessLoginStatus } from '../lib/tauri/provider';
import { subscribeProviderListChanges } from '../lib/streams/providerListStream';

let cached: HarnessLoginStatus[] | null = null;
let inflight: Promise<void> | null = null;
let stopListening: (() => void) | null = null;
const subscribers = new Set<() => void>();
const EMPTY: HarnessLoginStatus[] = [];

export function publishHarnessLogins(list: HarnessLoginStatus[]): void {
  cached = list;
  for (const notify of subscribers) notify();
}

function load(): void {
  if (inflight) return;
  const request = Promise.resolve()
    .then(() => listHarnessLogins())
    .then((list) => (Array.isArray(list) ? list : []))
    .catch(() => [] as HarnessLoginStatus[])
    .then((list) => {
      if (inflight === request) {
        inflight = null;
        publishHarnessLogins(list);
      }
    });
  inflight = request;
}

function ensureListening(): void {
  if (stopListening) return;
  stopListening = subscribeProviderListChanges(() => {
    inflight = null;
    load();
  });
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
}

export function useHarnessLogins(enabled = true): HarnessLoginStatus[] {
  useEffect(() => {
    if (!enabled) return;
    ensureListening();
    if (cached === null) load();
  }, [enabled]);
  const snapshot = useSyncExternalStore(subscribe, () => cached ?? EMPTY);
  return enabled ? snapshot : EMPTY;
}

export function __resetHarnessLoginsForTests(): void {
  cached = null;
  inflight = null;
  stopListening?.();
  stopListening = null;
  subscribers.clear();
}
