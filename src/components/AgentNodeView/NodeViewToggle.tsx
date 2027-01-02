import { useNodeView } from '../../hooks/useNodeView';
import type { AgentNode } from '../../types/generated/AgentNode';

const GLYPH = {
  uplink: 'M4 5h16v11H10l-4 4v-4H4zM8 9h8M8 12h5',
  terminal: 'm5 7 5 5-5 5M12 17h7',
} as const;

const TITLE = {
  uplink: 'Open Uplink: this agent as a conversation. The terminal keeps running.',
  terminal: 'Open Terminal',
} as const;

export function NodeViewToggle({ node, label }: { node: AgentNode; label: boolean }) {
  const { available, view, show } = useNodeView(node);
  if (!available) return null;
  const other = view === 'uplink' ? 'terminal' : 'uplink';
  const name = other === 'uplink' ? 'Uplink' : 'Terminal';
  return <button type="button" onClick={() => show(other)} aria-label={`Open ${name}`} title={TITLE[other]} data-testid="node-view-toggle"
    className="flex h-6 min-w-[24px] items-center justify-center gap-1 rounded-md px-1 text-micro text-text-muted hover:bg-bg-base hover:text-text-primary">
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={GLYPH[other]} />
    </svg>
    {label && <span>{name}</span>}
  </button>;
}
