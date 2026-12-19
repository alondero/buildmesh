import { useEffect, useRef, useState } from 'react';
import { useMinuteClock } from '../../hooks/useMinuteClock';
import { useResizable } from '../../hooks/useResizable';
import { initializeCompanion } from '../../stores/companionStore';
import { loadRelay } from '../../stores/relayStore';
import { Separator } from '../shared/Separator';
import { FleetRollupPane } from './FleetRollupPane';
import { RelayComposer } from './RelayComposer';
import { RelayStreamPane } from './RelayStreamPane';

const WIDTH_KEY = 'buildmesh.relay.rollup-width';
const MIN_WIDTH = 320;
const MAX_WIDTH = 760;
const DEFAULT_WIDTH = 460;

function savedWidth(): number {
  try {
    const stored = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(stored) && stored >= MIN_WIDTH && stored <= MAX_WIDTH ? stored : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

export default function RelayDesk() {
  const now = useMinuteClock();
  const [width, setWidthState] = useState(savedWidth);
  const pane = useRef<HTMLDivElement>(null);
  const setWidth = (next: number) => {
    const clamped = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(next)));
    setWidthState(clamped);
    try {
      localStorage.setItem(WIDTH_KEY, String(clamped));
    } catch {
      return;
    }
  };
  const { isResizing, handleMouseDown } = useResizable({ value: width, min: MIN_WIDTH, max: MAX_WIDTH, onChange: setWidth });

  useEffect(() => {
    void loadRelay();
    void initializeCompanion().catch(() => undefined);
  }, []);

  return <section aria-label="Relay" data-testid="relay-desk" className="flex min-w-0 flex-1 overflow-hidden">
    <div ref={pane} className="relative flex shrink-0 flex-col border-r border-border-subtle" style={{ width }}>
      <div className="min-h-0 flex-1"><FleetRollupPane now={now} /></div>
      <Separator
        label="Resize Fleet Rollup"
        orientation="vertical"
        value={width}
        min={MIN_WIDTH}
        max={MAX_WIDTH}
        onResize={setWidth}
        onMouseDown={event => handleMouseDown(event, pane.current?.getBoundingClientRect().width || width)}
        data-testid="relay-separator"
        className={`absolute top-0 -right-1 z-10 h-full w-2.5 cursor-col-resize after:absolute after:inset-y-0 after:left-1 after:w-0.5 after:transition-colors ${
          isResizing ? 'after:bg-accent-cyan/60' : 'after:bg-transparent hover:after:bg-accent-cyan/40'
        }`}
      />
    </div>
    <div className="flex min-w-[320px] flex-1 flex-col overflow-hidden bg-bg-base">
      <RelayStreamPane now={now} />
      <RelayComposer />
    </div>
  </section>;
}
