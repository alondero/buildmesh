import { useUIStore } from '../../stores/uiStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useMeshStore } from '../../stores/meshStore';
import { useProbeContext } from '../../hooks/useProbeContext';
import { PROBE_TAB_DEFINITIONS, type ProbeTab } from '../../lib/probeContext';
import { probeGroup } from '../../lib/probeGroups';
import { ProbeViewTabs } from './ProbeChoiceStrip';

const SUBVIEW_LABELS: Partial<Record<ProbeTab, string>> = { files: 'Explorer', review: 'Agent changes', issues: 'Issues', pulls: 'Pull requests' };

export function RelatedTools() {
  const tab = useUIStore(s => s.probeTab);
  const open = useUIStore(s => s.openProbeTab);
  const context = useProbeContext();
  const node = useAgentNodeStore(s => context.activeNodeId === null ? undefined : s.nodesById[context.activeNodeId]);
  const mesh = useMeshStore(s => context.activeMeshId === null ? undefined : s.meshesById.get(context.activeMeshId));
  const group = probeGroup(tab);
  if (!group) return null;
  return <div className="shrink-0 min-w-0 border-b border-border-subtle p-2">
    <p className="mb-1 text-2xs text-text-secondary">{group.label}</p>
    <ProbeViewTabs id={`related-${group.id}`} label={`${group.label} views`} controlsPanel={false}
      items={group.tabs.map(value => ({ id: value, label: SUBVIEW_LABELS[value] ?? PROBE_TAB_DEFINITIONS[value].label }))}
      value={tab} onChange={open} />
    {group.id === 'files' && <p className="mt-1 break-all text-2xs text-text-secondary" data-testid="files-baseline">
      {tab === 'files' ? 'Working tree vs HEAD' : `Agent changes vs merge base (${mesh?.base_ref || node?.branch || 'base ref unavailable'})`}
      {' · '}{PROBE_TAB_DEFINITIONS[tab].lens === 'agent' ? 'Agent scope' : 'Repository scope'}
    </p>}
  </div>;
}
