import { useSyncExternalStore } from 'react';
import { currentTextScale, onTextScaleChange } from '../lib/textScale';

export function useTextScale(): number {
  return useSyncExternalStore(onTextScaleChange, currentTextScale);
}
