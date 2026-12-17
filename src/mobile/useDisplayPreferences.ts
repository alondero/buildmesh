import { useSyncExternalStore } from 'react';
import {
  currentDisplayPreferences,
  subscribeDisplayPreferences,
  type DisplayPreferences,
} from './displayPreferences';

export function useDisplayPreferences(): DisplayPreferences {
  return useSyncExternalStore(
    subscribeDisplayPreferences,
    currentDisplayPreferences,
    currentDisplayPreferences,
  );
}
