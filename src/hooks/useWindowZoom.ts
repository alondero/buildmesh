import { useSyncExternalStore } from 'react';
import { currentWindowZoom, onWindowZoomChange } from '../lib/webviewZoom';

export function useWindowZoom(): number {
  return useSyncExternalStore(onWindowZoomChange, currentWindowZoom);
}
