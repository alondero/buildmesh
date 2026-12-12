import { useEffect } from 'react';
import { subscribeProviderListChanges } from '../lib/streams/providerListStream';

export function useProviderListInvalidation(refresh: () => void): void {
  useEffect(() => subscribeProviderListChanges(() => {
    refresh();
  }), [refresh]);
}
