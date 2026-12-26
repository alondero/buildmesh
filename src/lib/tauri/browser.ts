import { _invoke } from './_invoke';
import type { BrowserAction } from '../../types/generated/BrowserAction';
import type { BrowserBounds } from '../../types/generated/BrowserBounds';

export const showBrowser = (nodeId: number, url: string, bounds: BrowserBounds, cutouts: BrowserBounds[]) =>
  _invoke<void>('show_browser', { nodeId, url, bounds, cutouts });

export const hideBrowser = (nodeId: number) =>
  _invoke<void>('hide_browser', { nodeId });

export const navigateBrowser = (nodeId: number, url: string) =>
  _invoke<void>('navigate_browser', { nodeId, url });

export const browserAction = (nodeId: number, action: BrowserAction) =>
  _invoke<void>('browser_action', { nodeId, action });

export const closeBrowser = (nodeId: number | null) =>
  _invoke<void>('close_browser', { nodeId });

export const openBrowserExternally = (nodeId: number, fallbackUrl: string) =>
  _invoke<void>('open_browser_externally', { nodeId, fallbackUrl });

export const resolveBrowserUrl = (meshId: number, nodeId: number | null, target: string) =>
  _invoke<string>('resolve_browser_url', { meshId, nodeId, target });
