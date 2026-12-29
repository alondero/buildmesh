import { useEffect } from 'react';
import { companionRunning, initializeCompanion, useCompanionStore } from '../../stores/companionStore';
import { useUIStore } from '../../stores/uiStore';
import { formatError } from '../../lib/errorUtils';

const PILL_ACTION_CLASS =
  'h-6 rounded-md bg-accent-violet/20 text-accent-violet-strong transition-colors hover:bg-accent-violet/30';

export function CompanionPill() {
  const task = useCompanionStore(s => s.task);
  const inRelay = useUIStore(s => s.shellMode === 'relay');
  useEffect(() => { void initializeCompanion().catch(error => useCompanionStore.setState({ error: formatError(error) })); }, []);
  if (inRelay || !task || !companionRunning(task)) return null;
  const label = `✦ Companion · ${task.steps.length} steps`;
  return <div className="mr-2 flex max-w-[calc(100%-46px)] shrink-0 items-center gap-1">
    <button type="button" title={label} className={`${PILL_ACTION_CLASS} truncate px-2 text-micro`} onClick={() => {
      useCompanionStore.setState({ visible: true });
      useUIStore.getState().openOmnibar('files');
    }}>{label}</button>
    <button type="button" aria-label="Cancel Companion task" title="Cancel Companion task" className={`${PILL_ACTION_CLASS} flex w-6 shrink-0 items-center justify-center text-label`} onClick={() => void useCompanionStore.getState().cancel()}>×</button>
  </div>;
}
