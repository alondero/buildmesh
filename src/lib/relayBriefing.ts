import type { FleetRollup } from '../types/generated/FleetRollup';
import type { RollupFinish } from '../types/generated/RollupFinish';
import type { RollupWork } from '../types/generated/RollupWork';

const MINUTE = 60_000;

export const AWAY_MS = 30 * MINUTE;
export const READ_MS = 5 * MINUTE;
export const LEAVING_MS = 15 * MINUTE;
export const SETTLE_MS = 2 * MINUTE;
const READ_STEP_MS = MINUTE;

export interface Briefing {
  from: number;
  backAt: number;
  readMs: number;
  caughtUp: boolean;
  open: boolean;
  hadUnseen: boolean;
  seen: Record<number, number>;
  caughtUpAt?: number;
}

export interface Presence {
  lastInputAt: number | null;
  briefing: Briefing | null;
}

export function returned({ lastInputAt }: Presence, now: number): boolean {
  return lastInputAt !== null && now - lastInputAt >= AWAY_MS;
}

export function caughtUp(briefing: Briefing, now: number): Briefing {
  return { ...briefing, caughtUp: true, open: false, caughtUpAt: now };
}

export const isOver = ({ open, caughtUpAt }: Briefing, now: number) => !open && now - (caughtUpAt ?? 0) >= AWAY_MS;

export function onInput(presence: Presence, now: number, reading: boolean): Presence {
  const { lastInputAt, briefing } = presence;
  if (lastInputAt === null || now < lastInputAt) return { lastInputAt: now, briefing };
  if (returned(presence, now)) {
    const carryOn = briefing !== null && !briefing.caughtUp && lastInputAt - briefing.backAt < AWAY_MS;
    return {
      lastInputAt: now,
      briefing: {
        from: carryOn ? briefing.from : lastInputAt,
        seen: carryOn ? briefing.seen : {},
        backAt: now, readMs: 0, caughtUp: false, open: true, hadUnseen: false,
      },
    };
  }
  if (!briefing || briefing.caughtUp || !reading) return { lastInputAt: now, briefing };
  const read = { ...briefing, readMs: briefing.readMs + Math.min(now - lastInputAt, READ_STEP_MS) };
  return { lastInputAt: now, briefing: read.readMs >= READ_MS ? caughtUp(read, now) : read };
}

export const isFailed = ({ status }: RollupFinish) => status === 'error' || status === 'lost';

export const isSeen = ({ seen }: Briefing, finish: RollupFinish) => (seen[finish.nodeId] ?? 0) >= finish.sinceMs;

export function isSettled(finish: RollupFinish, now: number): boolean {
  return isFailed(finish) || now - finish.sinceMs >= SETTLE_MS;
}

export interface BriefingView {
  failed: RollupFinish[];
  finished: RollupFinish[];
  going: RollupWork[];
  older: RollupFinish[];
}

export function briefingView(rollup: FleetRollup, { from }: Briefing, now: number): BriefingView {
  const view: BriefingView = { failed: [], finished: [], going: [...rollup.working], older: [] };
  for (const finish of rollup.finished) {
    if (!isSettled(finish, now)) {
      const { nodeId, meshId, meshName, name, status, text, sinceMs } = finish;
      view.going.push({ key: `node/${nodeId}`, kind: 'node', nodeId, meshId, meshName, name, status, text, sinceMs });
    } else if (finish.sinceMs < from - LEAVING_MS) view.older.push(finish);
    else (isFailed(finish) ? view.failed : view.finished).push(finish);
  }
  return view;
}

export function settleBriefing(briefing: Briefing, rollup: FleetRollup, now: number): Briefing {
  if (briefing.caughtUp || rollup.generatedAt < briefing.backAt) return briefing;
  const { failed, finished } = briefingView(rollup, briefing, now);
  const unseen = [...failed, ...finished].some(finish => !isSeen(briefing, finish));
  if (unseen) return briefing.hadUnseen ? briefing : { ...briefing, hadUnseen: true };
  if (rollup.working.some(({ kind, status }) => kind === 'node' && status === 'spawning')) return briefing;
  return briefing.hadUnseen ? caughtUp(briefing, now) : briefing;
}
