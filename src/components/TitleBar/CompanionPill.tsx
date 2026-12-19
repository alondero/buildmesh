import { useEffect } from 'react';
import { companionRunning, initializeCompanion, useCompanionStore } from '../../stores/companionStore';
import { useUIStore } from '../../stores/uiStore';
import { formatError } from '../../lib/errorUtils';

export function CompanionPill() {
  const task = useCompanionStore(s => s.task);
  const inRelay = useUIStore(s => s.shellMode === 'relay');
  useEffect(() => { void initializeCompanion().catch(error => useCompanionStore.setState({ error: formatError(error) })); }, []);
  if (inRelay || !task || !companionRunning(task)) return null;
  return <div className="flex items-center gap-2 text-micro text-accent-violet-strong">
    <button type="button" onClick={() => {
      useCompanionStore.setState({ visible: true });
      useUIStore.getState().openOmnibar('files');
    }}>✦ Companion · {task.steps.length} steps</button>
    <button type="button" aria-label="Cancel Companion task" onClick={() => void useCompanionStore.getState().cancel()}>×</button>
  </div>;
}
