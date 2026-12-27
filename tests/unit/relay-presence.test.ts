import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AWAY_MS, READ_MS, briefingView, caughtUp, isOver, onInput, settleBriefing, type Briefing, type Presence } from '../../src/lib/relayBriefing';
import { recordInput, resetPresenceForTests, savedPresence, useRelayPresence, watchPresence } from '../../src/stores/relayPresenceStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { resetRelayStoreForTests, useRelayStore } from '../../src/stores/relayStore';
import { useUIStore } from '../../src/stores/uiStore';
import type { FleetRollup } from '../../src/types/generated/FleetRollup';
import type { RollupFinish } from '../../src/types/generated/RollupFinish';

const ipc = vi.hoisted(() => ({ relayRollup: vi.fn(async () => { throw new Error('offline'); }) }));
vi.mock('../../src/lib/tauri/relay', () => ({ relayRollup: ipc.relayRollup }));

const MINUTE = 60_000;
const LEFT = 1_800_000_000_000;
const BACK = LEFT + 185 * MINUTE;

const finish = (nodeId: number, sinceMs: number, status = 'ready'): RollupFinish =>
  ({ key: `finished/${nodeId}`, meshId: 1, meshName: 'api', nodeId, name: `node-${nodeId}`, status, text: 'Done.', sinceMs });
const rollup = (finished: RollupFinish[], generatedAt = BACK): FleetRollup =>
  ({ generatedAt, needsYou: [], stalled: [], working: [], finished, active: [], idle: [], relayUnread: 0 });
const back = (presence: Presence = { lastInputAt: LEFT, briefing: null }, at = BACK) => onInput(presence, at, false);
const inputs = (presence: Presence, from: number, count: number, reading: boolean) => {
  let next = presence;
  for (let step = 1; step <= count; step += 1) next = onInput(next, from + step * MINUTE, reading);
  return next;
};

describe('knowing when the person left', () => {
  it('opens no briefing on a first run or while inputs keep coming', () => {
    expect(onInput({ lastInputAt: null, briefing: null }, LEFT, true).briefing).toBeNull();
    expect(onInput({ lastInputAt: LEFT, briefing: null }, LEFT + AWAY_MS - 1, true).briefing).toBeNull();
  });

  it('opens one from the last input at the first input after thirty minutes', () => {
    expect(onInput({ lastInputAt: LEFT, briefing: null }, LEFT + AWAY_MS, true).briefing)
      .toMatchObject({ from: LEFT, backAt: LEFT + AWAY_MS, open: true, caughtUp: false });
  });

  it('keeps the first start when the person only dropped in', () => {
    const popped = onInput(back(), BACK + 2000, true);
    expect(back(popped, BACK + 140 * MINUTE).briefing).toMatchObject({ from: LEFT, backAt: BACK + 140 * MINUTE, readMs: 0 });
  });

  it('starts afresh after catching up, or after half an hour of work elsewhere', () => {
    const read = inputs(back(), BACK, READ_MS / MINUTE, true);
    expect(read.briefing).toMatchObject({ caughtUp: true, open: false });
    expect(back(read, BACK + 100 * MINUTE).briefing?.from).toBe(read.lastInputAt);

    const worked = inputs(back(), BACK, 30, false);
    expect(worked.briefing?.caughtUp).toBe(false);
    expect(back(worked, BACK + 100 * MINUTE).briefing?.from).toBe(BACK + 30 * MINUTE);
  });

  it('does not count a long pause as reading', () => {
    const paused = onInput(back(), BACK + 20 * MINUTE, true);
    expect(paused.briefing).toMatchObject({ readMs: MINUTE, caughtUp: false });
  });

  it('survives a clock that moves back', () => {
    expect(onInput({ lastInputAt: BACK, briefing: null }, LEFT, true)).toEqual({ lastInputAt: LEFT, briefing: null });
  });
});

describe('what a briefing says', () => {
  const briefing = back().briefing as Briefing;

  it('puts a node by when it last did something', () => {
    const view = briefingView(rollup([
      finish(1, BACK - MINUTE), finish(2, BACK - 60 * MINUTE), finish(3, LEFT - 5 * MINUTE),
      finish(4, LEFT - 7 * 24 * 60 * MINUTE), finish(5, BACK - 1000, 'error'),
    ]), briefing, BACK);
    expect(view.going.map(work => work.nodeId)).toEqual([1]);
    expect(view.finished.map(({ nodeId }) => nodeId)).toEqual([2, 3]);
    expect(view.older.map(({ nodeId }) => nodeId)).toEqual([4]);
    expect(view.failed.map(({ nodeId }) => nodeId)).toEqual([5]);
  });

  it('is done when everything in it was looked at, not when there was nothing in it', () => {
    expect(settleBriefing(briefing, rollup([]), BACK).caughtUp).toBe(false);
    const shown = settleBriefing(briefing, rollup([finish(2, BACK - 60 * MINUTE)]), BACK);
    expect(shown.hadUnseen).toBe(true);
    expect(settleBriefing({ ...shown, seen: { 2: BACK } }, rollup([finish(2, BACK - 60 * MINUTE)]), BACK).caughtUp).toBe(true);
    expect(settleBriefing(shown, rollup([]), BACK).caughtUp).toBe(true);
    expect(settleBriefing({ ...shown, seen: { 2: LEFT } }, rollup([finish(2, BACK - 60 * MINUTE)]), BACK).caughtUp).toBe(false);
  });

  it('is not done while a node is only starting, as when the app resumes them', () => {
    const shown = settleBriefing(briefing, rollup([finish(2, BACK - 60 * MINUTE)]), BACK);
    const work = (status: string) => ({ ...rollup([]), working: [{ key: 'node/2', kind: 'node' as const, meshId: 1, meshName: 'api', nodeId: 2, name: 'node-2', status, text: '', sinceMs: BACK }] });
    expect(settleBriefing(shown, work('spawning'), BACK)).toBe(shown);
    expect(settleBriefing(shown, work('running'), BACK).caughtUp).toBe(true);
    const queued = { ...rollup([]), working: [{ key: 'run/9', kind: 'circuit_run' as const, meshId: 1, meshName: 'api', runId: 9, name: 'Review', status: 'pending', text: '', sinceMs: BACK }] };
    expect(settleBriefing(shown, queued, BACK).caughtUp, 'a queued Circuit Run holds nothing up').toBe(true);
  });

  it('is over half an hour after catching up, unless it was opened again', () => {
    const done = caughtUp(briefing, BACK);
    expect(isOver(done, BACK + AWAY_MS - 1)).toBe(false);
    expect(isOver(done, BACK + AWAY_MS)).toBe(true);
    expect(isOver({ ...done, open: true }, BACK + AWAY_MS)).toBe(false);
  });

  it('waits for a rollup from after the return', () => {
    expect(settleBriefing(briefing, rollup([finish(2, LEFT)], LEFT), BACK)).toBe(briefing);
  });
});

describe('watching for input', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BACK);
    localStorage.clear();
    resetRelayStoreForTests();
    useUIStore.setState({ shellMode: 'workspace', viewMode: 'single' });
    useAgentNodeStore.setState({ activeNodeId: 2 });
    resetPresenceForTests({ lastInputAt: BACK - MINUTE, briefing: null });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('briefs after the click that ends an absence, once that click has landed', () => {
    const stop = watchPresence();
    vi.advanceTimersByTime(40 * MINUTE);
    window.dispatchEvent(new Event('pointerdown'));
    expect(useRelayPresence.getState().briefing).toBeNull();
    vi.advanceTimersByTime(300);
    expect(useRelayPresence.getState().briefing).toMatchObject({ from: BACK, open: true });
    expect(savedPresence().briefing?.from).toBe(BACK);
    stop();
    vi.advanceTimersByTime(40 * MINUTE);
    window.dispatchEvent(new Event('pointerdown'));
    vi.advanceTimersByTime(300);
    expect(useRelayPresence.getState().briefing?.backAt).toBe(BACK + 40 * MINUTE + 300);
  });

  it('takes window focus for a return, but not focus that the app moves', () => {
    const stop = watchPresence();
    const box = document.body.appendChild(document.createElement('textarea'));
    vi.advanceTimersByTime(25 * MINUTE);
    box.focus();
    vi.advanceTimersByTime(10 * MINUTE);
    box.blur();
    box.focus();
    vi.advanceTimersByTime(300);
    expect(useRelayPresence.getState().briefing).toBeNull();
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(300);
    expect(useRelayPresence.getState().briefing?.from).toBe(BACK);
    box.remove();
    stop();
  });

  it('counts using a node as having looked, but not the click that came back to it', () => {
    resetPresenceForTests({ lastInputAt: LEFT, briefing: null });
    recordInput(2);
    expect(useRelayPresence.getState().briefing?.seen).toEqual({});
    useRelayStore.setState({ rollup: rollup([finish(2, BACK - 60 * MINUTE)]) });
    vi.advanceTimersByTime(10_000);
    recordInput(2);
    expect(useRelayPresence.getState().briefing).toMatchObject({ seen: { 2: BACK + 10_000 }, caughtUp: true });
  });

  it('does not fold the briefing while a message is being written', () => {
    useUIStore.setState({ shellMode: 'relay' });
    resetPresenceForTests({ lastInputAt: LEFT, briefing: null });
    recordInput();
    useRelayStore.setState({ draft: '@api/node-2 yes' });
    for (let step = 0; step < 10; step += 1) { vi.advanceTimersByTime(MINUTE); recordInput(); }
    expect(useRelayPresence.getState().briefing?.caughtUp).toBe(false);
  });

  it('ignores saved state it cannot read', () => {
    localStorage.setItem('buildmesh.relay.presence.v1', '{"lastInputAt":"x","briefing":{"from":1}}');
    expect(savedPresence()).toEqual({ lastInputAt: null, briefing: null });
  });
});
