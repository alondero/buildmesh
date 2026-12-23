export function BrowserIcon({ className = 'h-3 w-3', title }: { className?: string; title?: string }) {
  return (
    <svg aria-hidden={title ? undefined : true} role={title ? 'img' : undefined} aria-label={title}
      viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={`shrink-0 ${className}`}>
      {title && <title>{title}</title>}
      <circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" />
    </svg>
  );
}
