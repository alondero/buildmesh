import type { ReactNode } from 'react';

export const OVERLAY_PRIMARY_BTN =
  'min-h-[32px] rounded-md border border-transparent bg-accent-cyan/80 px-3 py-1.5 text-micro font-medium text-on-accent-cyan transition-colors hover:bg-accent-cyan active:bg-accent-blue disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent-cyan';

export const OVERLAY_SECONDARY_BTN =
  'min-h-[32px] rounded-md border border-border-strong bg-bg-surface px-3 py-1.5 text-micro font-medium text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent-cyan';

interface TerminalOverlayCardProps {
  title: string;
  description: string;
  toneClass: string;
  role?: 'alert' | 'region';
  testId: string;
  children: ReactNode;
}

export function TerminalOverlayCard({ title, description, toneClass, role = 'region', testId, children }: TerminalOverlayCardProps) {
  return (
    <div
      data-testid={testId}
      role={role}
      aria-label={title}
      onClick={(e) => e.stopPropagation()}
      className="absolute inset-0 z-10 flex items-center justify-center bg-bg-base/90 p-4"
    >
      <div className={`w-full max-w-sm rounded-lg border ${toneClass} bg-bg-card p-4 shadow-md`}>
        <h3 className="text-meta font-semibold text-text-primary">{title}</h3>
        <p className="mt-1.5 max-h-28 select-text overflow-y-auto break-words text-micro leading-relaxed text-text-secondary [overflow-wrap:anywhere]">
          {description}
        </p>
        {children}
      </div>
    </div>
  );
}
