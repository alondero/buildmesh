import { DestinationRow } from '../DestinationRow';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useUIStore } from '../../stores/uiStore';
import { HeaderPillButton } from './HeaderPillButton';
import { UsageIcon } from '../Probe/probeIcons';
import { HelpIcon, MobileIcon, SettingsIcon, ZoomIcon } from './utilityIcons';
import { InterfaceTextSize, TerminalTextSize } from './ZoomControl';
import { TOOL_DISCOVERY_TILES } from '../CommandOmnibar/toolDiscovery';
import { dropdownId } from '../../lib/dropdownId';


const OVERFLOW_ID = dropdownId('titlebar', 'tools-overflow');

const USAGE_TILE = TOOL_DISCOVERY_TILES.find(entry => entry.tab === 'usage');

/** Lucide `ellipsis` — the conventional overflow affordance. */
function MoreIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden
    >
      <circle cx="12" cy="12" r="1.75" />
      <circle cx="5" cy="12" r="1.75" />
      <circle cx="19" cy="12" r="1.75" />
    </svg>
  );
}

export function TitleBarOverflow({ includeUtilities = false }: { includeUtilities?: boolean }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openProbeTab = useUIStore((s) => s.openProbeTab);
  const probeOpen = useUIStore((s) => s.probeOpen);
  const probeTab = useUIStore((s) => s.probeTab);
  const usageOpen = probeOpen && probeTab === 'usage';
  const inRelay = useUIStore((s) => s.shellMode === 'relay');

  const closeAndReturnFocus = useCallback(() => {
    const trigger = triggerRef.current;
    setOpen(false);
    requestAnimationFrame(() => trigger?.focus());
  }, []);

  useClickOutside(open ? OVERFLOW_ID : null, () => setOpen(false));
  useEscapeKey(closeAndReturnFocus, open);

  useEffect(() => { if (!includeUtilities) setOpen(false); }, [includeUtilities]);

  if (!includeUtilities) return null;

  return (
    <div className="relative" data-dropdown-for={open ? OVERFLOW_ID : undefined}>
      <HeaderPillButton
        buttonRef={triggerRef}
        testId="titlebar-overflow"
        ariaLabel="More"
        ariaExpanded={open}
        ariaHasPopup="dialog"
        ariaControls={open ? OVERFLOW_ID : undefined}
        onClick={() => setOpen((value) => !value)}
        title={usageOpen ? 'Usage is open in the inspector' : 'Usage, terminal text size, settings, mobile access and help'}
        label="More"
        active={open}
        icon={<MoreIcon className="h-4 w-4 shrink-0" />}
      />
      {open && (
        <div
          id={OVERFLOW_ID}
          role="dialog"
          aria-label="Tools"
          data-testid="titlebar-overflow-panel"
          data-tauri-drag-region="false"
          className="absolute right-0 top-full z-50 mt-1 max-h-[calc(100dvh-4rem)] w-84 overflow-y-auto rounded-md border border-border-default bg-bg-card p-1 shadow-md animate-scale-in origin-top-right"
        >
          <>
              <DestinationRow
                onClick={() => {
                  openProbeTab('usage');
                  closeAndReturnFocus();
                }}
                aria-current={usageOpen ? 'true' : undefined}
                data-testid="titlebar-overflow-usage"
                icon={UsageIcon}
                label={USAGE_TILE?.title ?? 'Usage'}
                description={USAGE_TILE?.description}
                active={usageOpen}
              />
              <div className="flex items-start gap-2 px-2 py-1.5" data-testid="titlebar-overflow-zoom">
                <ZoomIcon className="mt-0.5 h-4 w-4 shrink-0 text-text-muted" />
                <div className="min-w-0 flex-1">
                  {/* Out of the Zoom popover's context, the row names what it sizes. */}
                  {inRelay ? <InterfaceTextSize title="Interface text size" /> : <TerminalTextSize title="Terminal text size" />}
                </div>
              </div>
              {/* These rows open a modal that returns focus to the trigger on
                  close; see the comment on the Settings row. */}
              <DestinationRow
                onClick={() => {
                  // The shared Modal records focus at mount and restores it on
                  // close. Focus the trigger first, because the row is about to
                  // unmount and would otherwise leave the body focused (#2421 review).
                  triggerRef.current?.focus();
                  useUIStore.getState().openAppSettings();
                  setOpen(false);
                }}
                data-testid="titlebar-overflow-settings"
                icon={SettingsIcon}
                label="Settings"
              />
              <DestinationRow
                onClick={() => {
                  triggerRef.current?.focus();
                  useUIStore.getState().openRemoteAccess();
                  setOpen(false);
                }}
                data-testid="titlebar-overflow-remote-access"
                icon={MobileIcon}
                label="Mobile remote access"
              />
              <DestinationRow
                onClick={() => {
                  triggerRef.current?.focus();
                  useUIStore.getState().openHelpSupport();
                  setOpen(false);
                }}
                data-testid="titlebar-overflow-help-support"
                icon={HelpIcon}
                label="Help & Support"
                description="Guides, shortcuts and bug reports"
              />
          </>
        </div>
      )}
    </div>
  );
}
