import { useSyncExternalStore } from 'react';
import { listProviders } from '../lib/tauri';
import { mapBackendProviders, type SpawnOption } from '../lib/groups';
import { subscribeProviderListChanges } from '../lib/streams/providerListStream';
import { formatError } from '../lib/errorUtils';

export type ProviderListRow = SpawnOption & { resumable?: boolean };

let cached: ProviderListRow[] | null = null;
let inflight: Promise<ProviderListRow[]> | null = null;
const subscribers = new Set<() => void>();
let listening = false;
type ProviderReadiness = { status: 'loading' | 'loaded' | 'failed'; error: string | null };
const INITIAL_READINESS: ProviderReadiness = { status: 'loading', error: null };
let readiness = INITIAL_READINESS;

const EMPTY: ProviderListRow[] = [];

function publish(list: ProviderListRow[]): void {
  cached = list;
  for (const notify of subscribers) notify();
}

function load(): void {
  if (inflight) return;
  readiness = INITIAL_READINESS;
  for (const notify of subscribers) notify();
  let outcome: ProviderReadiness = INITIAL_READINESS;
  const request = listProviders()
    .then((backend) => {
      outcome = { status: 'loaded', error: null };
      const rows = backend ?? [];
      const resumableById = new Map(rows.map((p) => [p.id, p.resumable]));
      return mapBackendProviders(rows).map((o) => ({
        ...o,
        resumable: resumableById.get(o.id) ?? false,
      }));
    })
    .catch(error => {
      outcome = { status: 'failed', error: formatError(error) };
      return [] as ProviderListRow[];
    });
  inflight = request;
  void request.then((list) => {
    if (inflight === request) {
      inflight = null;
      readiness = outcome;
      publish(list);
    }
  });
}

function ensureListening(): void {
  if (listening) return;
  listening = true;
  subscribeProviderListChanges(() => {
    inflight = null;
    cached = null;
    load();
  });
}

function subscribe(onStoreChange: () => void): () => void {
  ensureListening();
  subscribers.add(onStoreChange);
  if (!cached && !inflight) load();
  return () => {
    subscribers.delete(onStoreChange);
  };
}

export function useProviderList(): SpawnOption[] {
  return useSyncExternalStore(subscribe, () => cached ?? EMPTY, () => EMPTY);
}

export function useProviderListWithResumable(): ProviderListRow[] {
  return useSyncExternalStore(subscribe, () => cached ?? EMPTY, () => EMPTY);
}

export function useProviderReadiness(): ProviderReadiness {
  return useSyncExternalStore(subscribe, () => readiness, () => INITIAL_READINESS);
}

export function retryProviderList(): void {
  cached = null;
  inflight = null;
  load();
}

export function __resetSharedProviderListForTests(): void {
  cached = null;
  inflight = null;
  subscribers.clear();
  listening = false;
  readiness = INITIAL_READINESS;
}
