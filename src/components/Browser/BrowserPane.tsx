import { useDndContext } from '@dnd-kit/core';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useBrowserStore } from '../../stores/browserStore';
import { navigateBrowserTab, runBrowserAction } from '../../lib/browserTabs';
import { openBrowserExternally, resolveBrowserUrl } from '../../lib/tauri/browser';
import { formatError } from '../../lib/errorUtils';
import { OpenExternalIcon } from '../shared/OpenExternalIcon';
import { useBrowserPlacement } from './useBrowserPlacement';

function ToolbarButton({ label, onClick, disabled, children }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} disabled={disabled}
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent-cyan">
      {children}
    </button>
  );
}

function Icon({ path }: { path: string }) {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>
  );
}

export function BrowserPane({ nodeId, meshId, visible }: { nodeId: number; meshId: number; visible: boolean }) {
  const tab = useBrowserStore(s => s.tabs[nodeId]);
  const url = tab?.url ?? '';
  const viewportRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [addressError, setAddressError] = useState<string | null>(null);
  const dragging = useDndContext().active !== null;
  useBrowserPlacement(nodeId, viewportRef, visible && !dragging && url !== '');

  useEffect(() => {
    if (url === '') addressRef.current?.focus({ preventScroll: true });
  }, [url]);

  if (!tab) return null;
  const error = addressError ?? tab.error;

  const go = async (event: FormEvent) => {
    event.preventDefault();
    const target = (draft ?? url).trim();
    if (target === '') return;
    try {
      const resolved = await resolveBrowserUrl(meshId, nodeId, target);
      setAddressError(null);
      setDraft(null);
      addressRef.current?.blur();
      navigateBrowserTab(nodeId, resolved);
    } catch (failure) {
      setAddressError(formatError(failure));
    }
  };

  const openExternally = () => {
    openBrowserExternally(nodeId, url).catch((failure: unknown) => setAddressError(formatError(failure)));
  };

  return (
    <div data-testid={`browser-pane-${nodeId}`} className="flex min-h-0 flex-1 flex-col">
      <form onSubmit={event => void go(event)}
        className="flex shrink-0 items-center gap-0.5 border-b border-border-default bg-bg-card px-1 py-1">
        <ToolbarButton label="Back" disabled={url === ''} onClick={() => runBrowserAction(nodeId, 'back')}>
          <Icon path="M19 12H5m7 7-7-7 7-7" />
        </ToolbarButton>
        <ToolbarButton label="Forward" disabled={url === ''} onClick={() => runBrowserAction(nodeId, 'forward')}>
          <Icon path="M5 12h14m-7-7 7 7-7 7" />
        </ToolbarButton>
        <ToolbarButton label="Reload" disabled={url === ''} onClick={() => runBrowserAction(nodeId, 'reload')}>
          <Icon path="M21 12a9 9 0 1 1-2.64-6.36L21 8m0-5v5h-5" />
        </ToolbarButton>
        <input ref={addressRef} type="text" aria-label="Address" spellCheck={false} autoComplete="off"
          placeholder="Web address or HTML file in this project"
          value={draft ?? url}
          onFocus={event => event.currentTarget.select()}
          onChange={event => { setDraft(event.target.value); setAddressError(null); }}
          onBlur={() => { if (draft?.trim() === '') setDraft(null); }}
          onKeyDown={event => {
            if (event.key !== 'Escape' || draft === null) return;
            event.preventDefault();
            event.stopPropagation();
            setDraft(null);
            setAddressError(null);
          }}
          className="mx-1 h-6 min-w-0 flex-1 rounded-md border border-border-subtle bg-bg-overlay px-2 text-micro text-text-primary placeholder:text-text-muted focus:border-accent-cyan focus:outline-none" />
        <ToolbarButton label="Open in system browser" disabled={url === ''} onClick={openExternally}>
          <OpenExternalIcon />
        </ToolbarButton>
      </form>
      {error && (
        <p role="alert" className="shrink-0 border-b border-border-default bg-status-error-bg px-2 py-1 text-micro text-status-error break-words">
          {error}
        </p>
      )}
      <div ref={viewportRef} data-testid={`browser-viewport-${nodeId}`} aria-busy={tab.loading}
        className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-bg-base p-3 text-center text-micro text-text-muted">
        {url === ''
          ? 'Enter a web address, a local server such as localhost:3000, or an HTML file in this project.'
          : <span className="line-clamp-2 break-all">{tab.title || url}</span>}
      </div>
    </div>
  );
}
