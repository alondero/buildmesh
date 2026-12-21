import { useEffect } from 'react';
import { useMinuteClock } from '../../hooks/useMinuteClock';
import { initializeCompanion } from '../../stores/companionStore';
import { loadRelay } from '../../stores/relayStore';
import { RelayAttention } from './RelayAttention';
import { RelayComposer } from './RelayComposer';
import { RelayOverview } from './RelayOverview';
import { RelayStreamHeader, RelayStreamPane } from './RelayStreamPane';

export default function RelayDesk() {
  const now = useMinuteClock();

  useEffect(() => {
    void loadRelay();
    void initializeCompanion().catch(() => undefined);
  }, []);

  return <section aria-label="Relay" data-testid="relay-desk" className="flex min-w-[320px] flex-1 flex-col overflow-hidden bg-bg-base">
    <RelayStreamHeader />
    <div className="max-h-[50%] shrink-0 divide-y divide-border-subtle overflow-y-auto border-b border-border-subtle empty:hidden">
      <RelayAttention now={now} />
      <RelayOverview now={now} />
    </div>
    <RelayStreamPane />
    <RelayComposer />
  </section>;
}
