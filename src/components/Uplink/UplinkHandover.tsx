import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useContextMenu } from '../../hooks/useContextMenu';
import { formatError } from '../../lib/errorUtils';
import { handoverTargets } from '../../lib/nodeActivities';
import { getNodeStatusConfig } from '../../lib/status';
import { handoverToAgent } from '../../lib/tauri/agent';
import { handoverText } from '../../lib/uplink';
import { addToast } from '../../stores/toastStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useNodeActivityStore } from '../../stores/nodeActivityStore';
import type { AgentNode } from '../../types/generated/AgentNode';
import type { UplinkEntry } from '../../types/generated/UplinkEntry';
import { UPLINK_ACTION } from './uplinkStyles';

const ROW = 'flex min-h-6 w-full max-w-[260px] items-center justify-between gap-4 px-3 py-1 text-left text-meta text-text-primary hover:bg-bg-card-hover focus:bg-bg-selection focus:outline-none';

export function UplinkHandover({ node, entries }: { node: AgentNode; entries: readonly UplinkEntry[] }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [targets, setTargets] = useState<AgentNode[]>([]);
  const menu = useContextMenu({ surface: 'uplink-handover', id: node.id, returnFocusRef: trigger, contentKey: targets.length });
  const text = handoverText(node.name, entries);
  const open = () => {
    const { nodesById, circuitOwnerships } = useAgentNodeStore.getState();
    const found = handoverTargets(node.id, nodesById, circuitOwnerships, useNodeActivityStore.getState().groups);
    setTargets([...found.sameActivity, ...found.others].filter(target => target.provider !== 'terminal'));
    const box = trigger.current?.getBoundingClientRect();
    menu.openAt({ preventDefault: () => undefined, clientX: box?.left ?? 0, clientY: box?.top ?? 0 });
  };
  const give = (target?: AgentNode) => {
    menu.close();
    if (!text) return;
    if (!target) { void useAgentNodeStore.getState().spawnHandoverAgent(node.mesh_id, text).catch(() => undefined); return; }
    handoverToAgent(target.id, text).then(
      () => addToast('Handover', `Sent this work to ${target.name}.`, 'info'),
      error => addToast('Handover', `Could not send this work to ${target.name}: ${formatError(error)}`, 'error'),
    );
  };
  return <>
    <button ref={trigger} type="button" disabled={!text} onClick={open} aria-haspopup="menu" aria-expanded={menu.isOpen}
      title="Give another agent this task, the last report and the changed files" className={UPLINK_ACTION}>Hand over</button>
    {menu.isOpen && createPortal(<div {...menu.menuProps} aria-label="Hand over to"
      className="fixed z-[100] max-h-72 min-w-[180px] overflow-y-auto rounded-md border border-border-default bg-bg-overlay py-1 shadow-md">
      <button type="button" role="menuitem" tabIndex={-1} className={ROW} onClick={() => give()}>New node</button>
      {targets.map(target => <button key={target.id} type="button" role="menuitem" tabIndex={-1} className={ROW} onClick={() => give(target)}>
        <span className="min-w-0 truncate">{target.name}</span>
        <span className="shrink-0 text-micro text-text-secondary">{getNodeStatusConfig(target).label}</span>
      </button>)}
    </div>, document.body)}
  </>;
}
