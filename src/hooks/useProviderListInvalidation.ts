import { useEffect } from 'react';
import {
  PROVIDER_LIST_CHANGED_EVENT,
  subscribeProviderListChanges,
} from '../lib/streams/providerListStream';

export { PROVIDER_LIST_CHANGED_EVENT };

export function useProviderListInvalidation(refresh: () => void): void {
  useEffect(() => subscribeProviderListChanges(() => {
    refresh();
  }), [refresh]);
}
