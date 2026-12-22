import { useEffect, useState } from 'react';
import { getPeakState, type PeakState } from '../lib/peakHours';
import type { PeakSchedule } from '../types/generated/PeakSchedule';

const MINUTE_MS = 60_000;

export function usePeakStates(schedules: PeakSchedule[]): PeakState[] {
  const [tick, setTick] = useState(0);
  const now = Date.now();
  const nextMinuteMs = (Math.floor(now / MINUTE_MS) + 1) * MINUTE_MS;
  const active = schedules.length > 0;
  useEffect(() => {
    if (!active) return undefined;
    const id = window.setTimeout(() => setTick(n => n + 1), Math.max(0, nextMinuteMs - Date.now()) + 1);
    return () => window.clearTimeout(id);
  }, [active, tick, nextMinuteMs]);
  return schedules.map(schedule => getPeakState(schedule, now));
}
