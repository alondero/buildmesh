import { openUrl } from '@tauri-apps/plugin-opener';

type LinkOpener = (url: string, nodeId?: number) => boolean;

const SIGN_IN_PATH = /^\/(login\/)?(oauth2?|authorize|device|cli-auth)(\/|$)/i;
const SIGN_IN_PARAMS = ['client_id', 'response_type', 'code_challenge', 'user_code'];

function isSignInUrl(url: string): boolean {
  try {
    const { pathname, searchParams } = new URL(url);
    return SIGN_IN_PATH.test(pathname) || SIGN_IN_PARAMS.some(key => searchParams.has(key));
  } catch { return false; }
}

let openInBuildmesh: LinkOpener | null = null;

export function registerLinkOpener(opener: LinkOpener): () => void {
  openInBuildmesh = opener;
  return () => {
    if (openInBuildmesh === opener) openInBuildmesh = null;
  };
}

export function openLink(url: string, source: { nodeId?: number; element?: Element | null } = {}): void {
  if (/^https?:\/\//i.test(url) && !isSignInUrl(url) && !source.element?.closest('[role="dialog"]')
    && openInBuildmesh?.(url, source.nodeId)) return;
  openUrl(url).catch(console.error);
}
