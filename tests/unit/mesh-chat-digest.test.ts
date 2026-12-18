import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildDigest, describeSpan, shortAge, startOfDay } from '../../src/lib/meshChatDigest';
import type { RoomMessage } from '../../src/stores/meshRoomStore';

const HOUR = 60 * 60_000;
const pr = (number: number, state: 'open' | 'merged' | 'closed', at: number, nodeId?: number): RoomMessage => ({
  id: state === 'open' ? `pr/${nodeId}/${number}` : `pr-${state}/${number}`, at, author: `node-${nodeId}`, nodeId, kind: 'node',
  event: 'pr', pr: { number, url: `https://github.com/acme/demo/pull/${number}`, title: `PR ${number}`, state }, text: `PR ${number}`,
});
const status = (nodeId: number, value: string, at: number): RoomMessage => ({
  id: `status/${nodeId}/${at}/${value}`, at, author: `node-${nodeId}`, nodeId, kind: 'node',
  event: value === 'awaiting_input' ? 'question' : 'status', status: value, text: value,
});
const circuit = (runId: number, state: string, at: number): RoomMessage => ({
  id: `circuit/${runId}/${state}`, at, author: 'Circuits', kind: 'system', event: 'circuit',
  circuit: { runId, name: 'Issue loop', state }, text: `run ${runId}`,
});

describe('buildDigest', () => {
  it('reports only what happened after the visit it measures from', () => {
    const digest = buildDigest([
      pr(1, 'merged', 1 * HOUR), pr(2, 'merged', 5 * HOUR), pr(3, 'merged', 6 * HOUR),
      circuit(10, 'completed', 2 * HOUR), circuit(11, 'completed', 5 * HOUR), circuit(12, 'failed', 5.5 * HOUR), circuit(13, 'cancelled', 6 * HOUR),
    ], 4 * HOUR);
    expect(digest.merged.map(m => m.pr?.number)).toEqual([3, 2]);
    expect(digest.circuits).toEqual({ completed: 1, failed: 1, cancelled: 1 });
    expect(digest.empty).toBe(false);
  });

  it('leaves out what arrived after the window closed', () => {
    const reply: RoomMessage = { id: 'reply', at: 7 * HOUR, author: 'Companion', kind: 'assistant', text: 'All quiet.' };
    expect(buildDigest([reply], 4 * HOUR, 6 * HOUR).empty).toBe(true);
    expect(buildDigest([pr(1, 'merged', 5 * HOUR), reply], 4 * HOUR, 6 * HOUR)).toMatchObject({ updates: 0, empty: false });
    expect(buildDigest([reply], 4 * HOUR).updates).toBe(1);
  });

  it('does not list a pull request as open once it merged or closed', () => {
    const digest = buildDigest([
      pr(1, 'open', 5 * HOUR, 7), pr(1, 'merged', 6 * HOUR, 7),
      pr(2, 'open', 5 * HOUR, 8), pr(2, 'closed', 6 * HOUR, 8),
      pr(3, 'open', 5 * HOUR, 9),
    ], 4 * HOUR);
    expect(digest.opened.map(m => m.pr?.number)).toEqual([3]);
    expect(digest.merged.map(m => m.pr?.number)).toEqual([1]);
  });

  it('keeps one line per node: its latest question, finish or failure', () => {
    const digest = buildDigest([
      status(1, 'awaiting_input', 5 * HOUR), status(1, 'awaiting_input', 6 * HOUR),
      status(2, 'completed', 5 * HOUR), status(3, 'ready', 5 * HOUR),
      status(4, 'error', 5 * HOUR), status(4, 'lost', 6 * HOUR),
      status(5, 'running', 6 * HOUR),
    ], 4 * HOUR);
    expect(digest.questions.map(m => m.at)).toEqual([6 * HOUR]);
    expect(digest.finished.map(m => m.nodeId).sort()).toEqual([2, 3]);
    expect(digest.failed.map(m => [m.nodeId, m.status])).toEqual([[4, 'lost']]);
  });

  it('counts agent and Companion messages as updates, never the user\'s own', () => {
    const digest = buildDigest([
      { id: 'transcript/1/a', at: 5 * HOUR, author: 'n', nodeId: 1, kind: 'node', event: 'transcript', text: 'done' },
      { id: 'companion/t/1', at: 5 * HOUR, author: 'Companion', kind: 'assistant', text: 'summary' },
      { id: 'u', at: 5 * HOUR, author: 'You', kind: 'user', text: 'hello' },
    ], 4 * HOUR);
    expect(digest.updates).toBe(2);
  });

  it('is empty when routine status lines are all that happened', () => {
    expect(buildDigest([status(1, 'running', 5 * HOUR), status(1, 'idle', 6 * HOUR)], 4 * HOUR).empty).toBe(true);
  });

  it('reads messages saved before events were typed by their id', () => {
    const legacy: RoomMessage = { id: 'status/3/2026-01-01T00:00:00Z/awaiting_input', at: 5 * HOUR, author: 'n', nodeId: 3, kind: 'node', text: 'Which one?' };
    expect(buildDigest([legacy], 4 * HOUR).questions).toHaveLength(1);
  });
});

describe('digest wording', () => {
  it('describes a span in the largest sensible unit', () => {
    expect(describeSpan(20_000)).toBe('1 minute');
    expect(describeSpan(25 * 60_000)).toBe('25 minutes');
    expect(describeSpan(3 * HOUR)).toBe('3 hours');
    expect(describeSpan(1 * HOUR)).toBe('1 hour');
    expect(describeSpan(72 * HOUR)).toBe('3 days');
  });

  it('abbreviates an age for the roster', () => {
    const now = 100 * HOUR;
    expect(shortAge(now - 10_000, now)).toBe('now');
    expect(shortAge(now - 5 * 60_000, now)).toBe('5m');
    expect(shortAge(now - 3 * HOUR, now)).toBe('3h');
    expect(shortAge(now - 50 * HOUR, now)).toBe('2d');
    expect(shortAge(now + 5000, now)).toBe('now');
  });

  it('starts the day at local midnight', () => {
    const noon = new Date(2026, 11, 14, 12, 30).getTime();
    expect(new Date(startOfDay(noon)).getHours()).toBe(0);
    expect(startOfDay(noon)).toBe(new Date(2026, 11, 14).getTime());
  });
});

describe('the digest shared with Companion\'s room report', () => {
  const fixture = JSON.parse(readFileSync('src-tauri/src/services/fixtures/mesh_room_digest.json', 'utf8')) as {
    since: number; until: number; messages: RoomMessage[];
    expected: {
      merged: number[]; opened: number[]; questions: string[]; finished: string[]; failed: string[];
      circuits: { completed: number; failed: number; cancelled: number }; updates: number;
    };
  };

  it('counts the same pull requests, questions and Circuit Runs as the Rust report', () => {
    const digest = buildDigest(fixture.messages, fixture.since, fixture.until);

    expect(digest.merged.map(m => m.pr?.number)).toEqual(fixture.expected.merged);
    expect(digest.opened.map(m => m.pr?.number)).toEqual(fixture.expected.opened);
    expect(digest.questions.map(m => m.id)).toEqual(fixture.expected.questions);
    expect(digest.finished.map(m => m.id)).toEqual(fixture.expected.finished);
    expect(digest.failed.map(m => m.id)).toEqual(fixture.expected.failed);
    expect(digest.circuits).toEqual(fixture.expected.circuits);
    expect(digest.updates).toBe(fixture.expected.updates);
  });
});
