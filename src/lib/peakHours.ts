import type { PeakSchedule } from '../types/generated/PeakSchedule';
import { formatResetDuration } from './time';

const MINUTE_MS = 60_000;
const WEEK_MINUTES = 7 * 24 * 60;
const FIRST_MONDAY_MINUTE = 4 * 24 * 60;

export interface PeakState {
  schedule: PeakSchedule;
  readAtMs: number;
  isPeak: boolean;
  changesAtMs: number | null;
}

export function getPeakState(schedule: PeakSchedule, nowMs: number): PeakState {
  const nowMinute = Math.floor(nowMs / MINUTE_MS);
  const minuteOfWeek = (((nowMinute - FIRST_MONDAY_MINUTE) % WEEK_MINUTES) + WEEK_MINUTES) % WEEK_MINUTES;
  const isPeakAt = (minute: number) =>
    schedule.peak.some(span => minute >= span.startMinute && minute < span.endMinute);
  const isPeak = isPeakAt(minuteOfWeek);
  const waits = schedule.peak
    .flatMap(span => [span.startMinute, span.endMinute % WEEK_MINUTES])
    .filter(edge => isPeakAt(edge) !== isPeak)
    .map(edge => (edge - minuteOfWeek + WEEK_MINUTES) % WEEK_MINUTES);
  return {
    schedule,
    readAtMs: nowMs,
    isPeak,
    changesAtMs: waits.length === 0 ? null : (nowMinute + Math.min(...waits)) * MINUTE_MS,
  };
}

export function isFullyPeak(states: PeakState[]): boolean {
  return states.length > 0 && states.every(state => state.isPeak);
}

export function describePeakState({ schedule, readAtMs, isPeak, changesAtMs }: PeakState) {
  const duration = changesAtMs == null
    ? null
    : formatResetDuration(new Date(changesAtMs).toISOString(), new Date(readAtMs - readAtMs % MINUTE_MS));
  const name = isPeak ? 'Peak' : 'Off-peak';
  const at = changesAtMs == null ? null : new Date(changesAtMs).toLocaleString();
  return {
    text: duration == null ? name : `${name} · ${duration}`,
    label: duration == null
      ? `${name} hours`
      : `${name} hours, ${isPeak ? 'off-peak' : 'peak'} in ${duration}, at ${at}`,
    title: `${at == null ? `${name} hours.` : `${name} until ${at}.`} ${schedule.note}`,
  };
}
