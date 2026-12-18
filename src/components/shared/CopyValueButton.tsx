import type { CSSProperties } from 'react';
import { addToast } from '../../stores/toastStore';
import { formatError } from '../../lib/errorUtils';
import { writeTextToClipboard } from '../../lib/clipboard';

export async function copyIdentityValue(value: string, label: string): Promise<boolean> {
  try {
    const copied = await writeTextToClipboard(value);
    if (!copied) {
      addToast('Node identity', `Couldn't copy the ${label}: the clipboard is not available here.`, 'error');
      return false;
    }
    addToast('Node identity', `${label} copied to the clipboard.`, 'success');
    return true;
  } catch (error) {
    addToast('Node identity', `Couldn't copy the ${label}: ${formatError(error)}`, 'error');
    return false;
  }
}

interface CopyValueButtonProps {
  value: string;
  label: string;
  testId?: string;
  className?: string;
  style?: CSSProperties;
}

export function CopyValueButton({ value, label, testId, className, style }: CopyValueButtonProps) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={`Copy ${label}`}
      title={`Copy ${label}`}
      style={style}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void copyIdentityValue(value, label);
      }}
      className={className ?? 'flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-card-hover hover:text-accent-cyan'}
    >
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <rect x="8" y="8" width="12" height="12" rx="2" />
        <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
      </svg>
    </button>
  );
}
