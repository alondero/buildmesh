import { messageEvent, type RoomMessage } from '../stores/meshRoomStore';

export interface ChatDigest {
  since: number;
  merged: RoomMessage[];
  opened: RoomMessage[];
  questions: RoomMessage[];
  finished: RoomMessage[];
  failed: RoomMessage[];
  circuits: { completed: number; failed: number; cancelled: number };
  updates: number;
  empty: boolean;
}

const FINISHED = new Set(['completed', 'ready']);
const FAILED = new Set(['error', 'lost']);

function latestPerNode(messages: RoomMessage[]): RoomMessage[] {
  const latest = new Map<number | string, RoomMessage>();
  for (const message of messages) latest.set(message.nodeId ?? message.author, message);
  return [...latest.values()].sort((a, b) => b.at - a.at);
}

export function buildDigest(messages: RoomMessage[], since: number, until: number = Number.POSITIVE_INFINITY): ChatDigest {
  const merged = new Map<number, RoomMessage>();
  const opened = new Map<number, RoomMessage>();
  const settled = new Set<number>();
  const questions: RoomMessage[] = [];
  const finished: RoomMessage[] = [];
  const failed: RoomMessage[] = [];
  const circuits = { completed: 0, failed: 0, cancelled: 0 };
  let updates = 0;
  for (const message of messages) {
    const event = messageEvent(message);
    if (event === 'pr' && message.pr && message.pr.state !== 'open') settled.add(message.pr.number);
    if (message.at <= since || message.at > until) continue;
    if (event === 'pr' && message.pr) {
      if (message.pr.state === 'merged') merged.set(message.pr.number, message);
      else if (message.pr.state === 'open') opened.set(message.pr.number, message);
    } else if (event === 'question') {
      questions.push(message);
    } else if (event === 'status') {
      if (message.status && FINISHED.has(message.status)) finished.push(message);
      else if (message.status && FAILED.has(message.status)) failed.push(message);
    } else if (event === 'circuit' && message.circuit) {
      if (message.circuit.state === 'completed') circuits.completed += 1;
      else if (message.circuit.state === 'failed') circuits.failed += 1;
      else if (message.circuit.state === 'cancelled') circuits.cancelled += 1;
    } else if (message.kind === 'node' || message.kind === 'assistant') {
      updates += 1;
    }
  }
  const digest = {
    since,
    merged: [...merged.values()].sort((a, b) => b.at - a.at),
    opened: [...opened.values()].filter(m => !settled.has(m.pr!.number)).sort((a, b) => b.at - a.at),
    questions: latestPerNode(questions),
    finished: latestPerNode(finished),
    failed: latestPerNode(failed),
    circuits,
    updates,
  };
  const circuitRuns = circuits.completed + circuits.failed + circuits.cancelled;
  return {
    ...digest,
    empty: !digest.merged.length && !digest.opened.length && !digest.questions.length
      && !digest.finished.length && !digest.failed.length && !circuitRuns && !updates,
  };
}

export function describeSpan(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const days = Math.round(hours / 24);
  return `${days} days`;
}

export function startOfDay(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function shortAge(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
