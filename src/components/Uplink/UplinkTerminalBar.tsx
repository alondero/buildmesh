import { useEffect } from 'react';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useUplinkStore, type UplinkPanel } from '../../stores/uplinkStore';
import { terminalManager } from '../Terminal/Terminal';
import { UPLINK_ACTION } from './uplinkStyles';

export function UplinkTerminalBar({ nodeId, panel }: { nodeId: number; panel: UplinkPanel }) {
  const hidePanel = useUplinkStore(s => s.hidePanel);
  const { command, after } = panel;
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const terminal = terminalManager.getInstance(nodeId)?.term;
      terminal?.scrollToBottom();
      if (useAgentNodeStore.getState().activeNodeId === nodeId) terminal?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [nodeId, command, after]);
  return <div className="flex shrink-0 items-center gap-2 bg-bg-card px-3 py-0.5">
    <h3 className="shrink-0 text-meta font-medium text-text-primary">Terminal</h3>
    {command && <span className="min-w-0 truncate text-meta text-text-secondary">{command}</span>}
    <button type="button" aria-label="Close the terminal panel" onClick={() => hidePanel(nodeId)} className={`${UPLINK_ACTION} ml-auto`}>Close</button>
  </div>;
}
