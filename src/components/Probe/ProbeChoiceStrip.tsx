import { useId, type ComponentType, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import { ProbeTabBody, type ProbeTabPadding } from './ProbeTabBody';

export interface ProbeChoiceItem<Id extends string = string> {
  id: Id;
  label: string;
  glyph?: ComponentType<{ className?: string }>;
  hint?: string;
  count?: number;
}

function itemLabel(item: ProbeChoiceItem): string {
  return item.count === undefined ? item.label : `${item.label} (${item.count})`;
}

function choiceTarget(key: string, index: number, length: number): number | null {
  switch (key) {
    case 'ArrowRight': return (index + 1) % length;
    case 'ArrowLeft': return (index + length - 1) % length;
    case 'Home': return 0;
    case 'End': return length - 1;
    default: return null;
  }
}

const textTabClass = (active: boolean) =>
  `@[320px]:flex-1 min-w-0 min-h-[24px] inline-flex items-center justify-center rounded-md border px-2 py-1 text-label font-medium whitespace-normal break-words leading-tight transition-colors focus-visible:ring-1 focus-visible:ring-accent-cyan ${
    active
      ? 'bg-accent-cyan/15 border-accent-cyan/40 text-text-primary'
      : 'border-transparent text-text-secondary hover:text-text-primary hover:bg-bg-card-hover'
  }`;

const glyphTabClass = (active: boolean) =>
  `shrink-0 grid place-items-center min-h-[24px] min-w-[24px] rounded-md border p-1 transition-colors focus-visible:ring-1 focus-visible:ring-accent-cyan ${
    active
      ? 'bg-accent-cyan/15 border-accent-cyan/40 text-text-primary'
      : 'border-transparent text-text-muted hover:text-text-primary hover:bg-bg-card-hover'
  }`;

interface ProbeViewTabsProps<Id extends string> {
  id: string;
  label: string;
  items: readonly ProbeChoiceItem<Id>[];
  value: Id;
  onChange: (id: Id) => void;
  controlsPanel?: boolean;
}

export function ProbeViewTabs<Id extends string>({ id, label, items, value, onChange, controlsPanel = true }: ProbeViewTabsProps<Id>) {
  const textItems = items.filter(item => !item.glyph);
  const glyphItems = items.filter(item => item.glyph);
  const ordered = [...textItems, ...glyphItems];

  function handleKeyDown(event: KeyboardEvent) {
    const index = ordered.findIndex(item => item.id === value);
    const target = choiceTarget(event.key, index, ordered.length);
    if (target === null) return;
    event.preventDefault();
    onChange(ordered[target].id);
    document.getElementById(`${id}-tab-${ordered[target].id}`)?.focus();
  }

  function renderTab(item: ProbeChoiceItem<Id>) {
    const active = item.id === value;
    const labelText = itemLabel(item);
    return <button
      key={item.id}
      id={`${id}-tab-${item.id}`}
      type="button"
      role="tab"
      aria-selected={active}
      aria-controls={controlsPanel ? `${id}-panel` : undefined}
      tabIndex={active ? 0 : -1}
      onClick={() => onChange(item.id)}
      data-testid={`${id}-view-${item.id}`}
      aria-label={item.glyph ? labelText : undefined}
      title={item.glyph ? `${labelText}${item.hint ? ` — ${item.hint}` : ''}` : undefined}
      className={item.glyph ? glyphTabClass(active) : textTabClass(active)}
    >
      {item.glyph
        ? <item.glyph className="w-4 h-4" />
        : labelText}
    </button>;
  }

  return <div role="tablist" aria-label={label} className="@container flex items-center gap-1" onKeyDown={handleKeyDown}>
    <div className="flex-1 min-w-0 grid grid-cols-2 @[320px]:flex @[320px]:flex-wrap items-center gap-1">
      {textItems.map(renderTab)}
    </div>
    {glyphItems.length > 0 && textItems.length > 0 && <span className="mx-0.5 h-4 w-px shrink-0 bg-border-subtle" aria-hidden="true" />}
    {glyphItems.map(renderTab)}
  </div>;
}

interface ProbeViewTabPanelProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  id: string;
  activeTab: string;
  padding?: ProbeTabPadding | 'none';
  className?: string;
  children: ReactNode;
}

export function ProbeViewTabPanel({ id, activeTab, padding = 'p-3', className = '', children, ...rest }: ProbeViewTabPanelProps) {
  return <ProbeTabBody
    role="tabpanel"
    id={`${id}-panel`}
    aria-labelledby={`${id}-tab-${activeTab}`}
    padding={padding}
    className={className}
    {...rest}
  >
    {children}
  </ProbeTabBody>;
}

interface ProbeFilterSegmentsProps<Id extends string> {
  label: string;
  items: readonly ProbeChoiceItem<Id>[];
  value: Id;
  onChange: (id: Id) => void;
}

export function ProbeFilterSegments<Id extends string>({ label, items, value, onChange }: ProbeFilterSegmentsProps<Id>) {
  const baseId = useId();
  function handleKeyDown(event: KeyboardEvent) {
    const index = items.findIndex(item => item.id === value);
    const target = choiceTarget(event.key, index, items.length);
    if (target === null) return;
    event.preventDefault();
    onChange(items[target].id);
    document.getElementById(`${baseId}-segment-${items[target].id}`)?.focus();
  }

  return <div role="radiogroup" aria-label={label}
    className="inline-flex shrink-0 items-stretch rounded-md border border-border-subtle overflow-hidden divide-x divide-border-subtle"
    onKeyDown={handleKeyDown}>
    {items.map(item => {
      const active = item.id === value;
      return <button
        key={item.id}
        id={`${baseId}-segment-${item.id}`}
        type="button"
        role="radio"
        aria-checked={active}
        tabIndex={active ? 0 : -1}
        onClick={() => onChange(item.id)}
        data-testid={`segment-${item.id}`}
        className={`min-h-[24px] inline-flex items-center justify-center px-2 py-0.5 text-label font-medium transition-colors focus-visible:ring-1 focus-visible:ring-accent-cyan ${
          active
            ? 'bg-bg-card text-text-primary'
            : 'text-text-secondary hover:text-text-primary hover:bg-bg-card-hover'
        }`}
      >
        {itemLabel(item)}
      </button>;
    })}
  </div>;
}
