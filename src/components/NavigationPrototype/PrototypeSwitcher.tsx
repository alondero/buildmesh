import { useEffect } from 'react';

export interface NavigationVariantDescriptor {
  key: string;
  name: string;
  summary: string;
}

interface PrototypeSwitcherProps {
  variants: NavigationVariantDescriptor[];
  current: string;
  onSelect: (key: string) => void;
}

function editableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable="true"]');
}

export function PrototypeSwitcher({ variants, current, onSelect }: PrototypeSwitcherProps) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (editableTarget(event.target)) return;
      const index = variants.findIndex(variant => variant.key === current);
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const next = variants[(index + delta + variants.length) % variants.length];
      if (next) {
        event.preventDefault();
        onSelect(next.key);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, onSelect, variants]);

  if (!import.meta.env.DEV) return null;

  const index = variants.findIndex(variant => variant.key === current);
  const active = variants[index] ?? variants[0];
  const cycle = (delta: number) => {
    const next = variants[(index + delta + variants.length) % variants.length];
    if (next) onSelect(next.key);
  };

  return (
    <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border-strong bg-bg-overlay px-2 py-1.5 text-micro text-text-secondary shadow-2xl" data-testid="prototype-variant-switcher">
      <button type="button" aria-label="Previous prototype variant" onClick={() => cycle(-1)} className="inline-flex h-6 min-w-[24px] items-center justify-center rounded-full text-text-primary hover:bg-bg-card-hover">←</button>
      <div className="min-w-[220px] text-center">
        <div className="font-semibold text-text-primary">{active.key} · {active.name}</div>
        <div className="max-w-[360px] truncate text-micro text-text-muted" title={active.summary}>{active.summary}</div>
      </div>
      <button type="button" aria-label="Next prototype variant" onClick={() => cycle(1)} className="inline-flex h-6 min-w-[24px] items-center justify-center rounded-full text-text-primary hover:bg-bg-card-hover">→</button>
    </div>
  );
}
