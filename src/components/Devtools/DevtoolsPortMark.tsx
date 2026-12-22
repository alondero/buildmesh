import { useEffect } from 'react';
import { useDevtoolsStore } from '../../stores/devtoolsStore';
import { useUIStore } from '../../stores/uiStore';

function PlugIcon() {
  return (
    <svg
      className="h-[12px] w-[12px] shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 22v-5" />
      <path d="M9 8V2" />
      <path d="M15 8V2" />
      <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
    </svg>
  );
}

export function DevtoolsPortMark() {
  const status = useDevtoolsStore((s) => s.status);
  const initDevtoolsStatus = useDevtoolsStore((s) => s.initDevtoolsStatus);

  useEffect(() => {
    void initDevtoolsStatus();
  }, [initDevtoolsStatus]);

  const port = status?.port;
  if (!port) return null;

  return (
    <button
      type="button"
      onClick={() => useUIStore.getState().openAppSettings('general')}
      data-testid="devtools-port-mark"
      aria-label={`DevTools port ${port} is open`}
      title={`DevTools port ${port} is open on 127.0.0.1 — any program on this computer can drive this window. Close it in Settings → General → Diagnostics and restart Buildmesh.`}
      className="grid min-h-[24px] min-w-[24px] shrink-0 place-items-center rounded-md text-text-secondary hover:bg-bg-card-hover hover:text-text-primary"
    >
      <PlugIcon />
    </button>
  );
}
