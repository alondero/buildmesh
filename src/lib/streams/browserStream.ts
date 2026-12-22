import { listen } from '../tauri/eventListen';
import type { BrowserUpdate } from '../../types/generated/BrowserUpdate';
import { createStreamSubscription } from './streamSubscription';

export const BROWSER_UPDATED_EVENT = 'browser-updated';

const subscription = createStreamSubscription<BrowserUpdate>(
  'browserStream',
  async (notify) => listen<BrowserUpdate>(BROWSER_UPDATED_EVENT, ({ payload }) => {
    if (typeof payload?.node_id === 'number') notify(payload);
  }),
);

export function subscribeBrowserUpdates(listener: (update: BrowserUpdate) => void): () => void {
  return subscription.subscribe(listener);
}

export function __resetBrowserStreamForTests(): void {
  subscription.reset();
}
