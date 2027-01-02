import type { HarnessCommand } from '../types/generated/HarnessCommand';
import type { HarnessCommandOrigin } from '../types/generated/HarnessCommandOrigin';
import type { NodeUplink } from '../types/generated/NodeUplink';
import type { UplinkDelivery } from '../types/generated/UplinkDelivery';
import type { UplinkEntry } from '../types/generated/UplinkEntry';
import type { UplinkRequest } from '../types/generated/UplinkRequest';
import type { UplinkStep } from '../types/generated/UplinkStep';
import type { UplinkStepKind } from '../types/generated/UplinkStepKind';
import type { UplinkSync } from '../types/generated/UplinkSync';

export const UPLINK_TURNS = 60;
export const UPLINK_MAX_TURNS = 400;
const OPEN_TAIL = 3;
const MAX_ENTRIES = 1_500;

export interface HeldUplink {
  meta: Omit<NodeUplink, 'entries' | 'since' | 'unchanged'>;
  entries: UplinkEntry[];
  turns: number;
}

export type UplinkPromptEntry = Extract<UplinkEntry, { type: 'prompt' }>;

export function uplinkRequest(held: HeldUplink | null, turns: number, whole = false): UplinkRequest {
  if (!held || whole || held.turns !== turns || !held.meta.revision) return { revision: null, since: null, turns };
  const since = held.entries.length > OPEN_TAIL ? held.entries[held.entries.length - OPEN_TAIL].key : null;
  return { revision: held.meta.revision, since, turns };
}

function reuse(held: readonly UplinkEntry[], next: readonly UplinkEntry[]): UplinkEntry[] {
  const byKey = new Map(held.map(entry => [entry.key, entry]));
  return next.map(entry => {
    const before = byKey.get(entry.key);
    return before && JSON.stringify(before) === JSON.stringify(entry) ? before : entry;
  });
}

export function mergeUplink(held: HeldUplink | null, next: NodeUplink, turns: number): HeldUplink {
  const { entries, since, unchanged, ...meta } = next;
  const before = held?.entries ?? [];
  if (held && unchanged) return { meta: { ...meta, has_earlier: held.meta.has_earlier }, entries: before, turns };
  if (held && (next.unavailable === 'shape_changed' || next.unavailable === 'unreadable')) {
    return { meta: { ...meta, revision: '', has_earlier: held.meta.has_earlier }, entries: before, turns };
  }
  if (since === null) return { meta, entries: reuse(before, entries), turns };
  const at = before.map(entry => entry.key).lastIndexOf(since);
  if (at < 0) return { meta: { ...meta, revision: '' }, entries: reuse(before, entries), turns };
  const merged = [...before.slice(0, at), ...reuse(before.slice(at), entries)];
  const kept = merged.slice(-MAX_ENTRIES);
  return {
    meta: { ...meta, has_earlier: kept.length < merged.length || (held?.meta.has_earlier ?? meta.has_earlier) },
    entries: kept,
    turns,
  };
}

export interface PendingPrompt {
  key: string;
  text: string;
  state: 'sending' | UplinkDelivery;
  after: string | null;
  sentAt: number;
}

export function lastPromptKey(entries: readonly UplinkEntry[]): string | null {
  for (let at = entries.length - 1; at >= 0; at -= 1) if (entries[at].type === 'prompt') return entries[at].key;
  return null;
}

const SENT_LINGERS_MS = 30_000;
const UNCONFIRMED_LINGERS_MS = 600_000;

export function unsettledPrompts(
  pending: readonly PendingPrompt[], entries: readonly UplinkEntry[], working: boolean, now: number,
): PendingPrompt[] {
  const keys: (string | null)[] = entries.map(entry => entry.key);
  let matched = -1;
  return pending.filter(prompt => {
    if (prompt.state === 'sending') return true;
    const after = Math.max(matched, keys.lastIndexOf(prompt.after));
    const recorded = entries.findIndex((entry, index) => index > after && entry.type === 'prompt');
    if (recorded >= 0) {
      matched = recorded;
      return false;
    }
    return working || now - prompt.sentAt < (prompt.state === 'unconfirmed' ? UNCONFIRMED_LINGERS_MS : SENT_LINGERS_MS);
  });
}

export const PENDING_LABEL: Record<PendingPrompt['state'], string> = {
  sending: 'Sending…', taken: 'Sent', queued: 'Queued', unconfirmed: 'Not confirmed',
};

export function pendingNote(pending: readonly PendingPrompt[]): string | null {
  if (pending.some(prompt => prompt.state === 'unconfirmed')) return UNCONFIRMED_NOTE;
  return pending.some(prompt => prompt.state === 'queued') ? QUEUED_NOTE : null;
}

export function diffLineKind(line: string): 'added' | 'removed' | undefined {
  if (line.startsWith('+++ ') || line.startsWith('--- ')) return undefined;
  return line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : undefined;
}

export function rowKeys(entries: readonly UplinkEntry[]): string[] {
  const seen = new Map<string, number>();
  return entries.map(({ key }) => {
    const repeat = seen.get(key) ?? 0;
    seen.set(key, repeat + 1);
    return repeat === 0 ? key : `${key}#${repeat}`;
  });
}

const DOING: Record<UplinkStepKind, string> = {
  command: 'Running', edit: 'Editing', read: 'Reading', search: 'Searching', web: 'Fetching',
  plan: 'Planning', agent: 'Delegating', other: 'Using',
};
const DONE: Record<UplinkStepKind, string> = {
  command: 'Ran', edit: 'Edited', read: 'Read', search: 'Searched', web: 'Fetched',
  plan: 'Planned', agent: 'Delegated', other: 'Used',
};

export function stepVerb(step: UplinkStep, doing = false): string {
  return (doing ? DOING : DONE)[step.kind];
}

export function stepTarget(step: UplinkStep): string | null {
  if (step.kind === 'other') return step.target ? `${step.tool} · ${step.target}` : step.tool;
  return step.target;
}

export function stepLine(step: UplinkStep, doing = false): string {
  return [stepVerb(step, doing), stepTarget(step)].filter(Boolean).join(' ');
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export function workSummary(steps: readonly UplinkStep[]): string {
  const count = (kind: UplinkStepKind) => steps.filter(step => step.kind === kind).length;
  const files = (kind: UplinkStepKind) => new Set(steps.filter(step => step.kind === kind).map(step => step.target)).size;
  const parts = [
    files('edit') && `edited ${plural(files('edit'), 'file')}`,
    count('command') && `ran ${plural(count('command'), 'command')}`,
    files('read') && `read ${plural(files('read'), 'file')}`,
    count('search') && `searched ${plural(count('search'), 'time')}`,
    count('web') && `fetched ${plural(count('web'), 'page')}`,
    count('agent') && `started ${plural(count('agent'), 'agent')}`,
    count('plan') && 'updated the plan',
    count('other') && `used ${plural(count('other'), 'other tool')}`,
  ].filter(Boolean).join(', ');
  return parts.charAt(0).toUpperCase() + parts.slice(1);
}

export function editedFiles(entries: readonly UplinkEntry[]): string[] {
  const files = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== 'work') continue;
    for (const step of entry.steps) if (step.kind === 'edit' && step.target) files.add(step.target);
  }
  return [...files];
}

const HANDOVER_REPLY_CHARS = 4_000;

export function handoverText(from: string, entries: readonly UplinkEntry[]): string | null {
  const last = (type: 'prompt' | 'reply') => {
    for (let at = entries.length - 1; at >= 0; at -= 1) {
      const entry = entries[at];
      if (entry.type === type) return entry.text;
    }
    return null;
  };
  const task = last('prompt');
  const reply = last('reply');
  if (!task && !reply) return null;
  const files = editedFiles(entries);
  return [
    `Take over this work from ${from}.`,
    task && `The task:\n${task}`,
    reply && `Where it got to:\n${reply.length > HANDOVER_REPLY_CHARS ? `${reply.slice(0, HANDOVER_REPLY_CHARS)}…` : reply}`,
    files.length > 0 && `Files it changed:\n${files.map(file => `- ${file}`).join('\n')}`,
  ].filter(Boolean).join('\n\n');
}

export function syncNotice(sync: UplinkSync): string | null {
  if (sync === 'following') return null;
  return sync === 'behind'
    ? 'Uplink is out of sync with the terminal. The agent is still working there.'
    : 'Uplink is out of sync with the terminal. It could not read this session.';
}

const QUEUED_NOTE = 'Queued. The agent takes it after its current step.';
const UNCONFIRMED_NOTE = 'Not confirmed. Check the terminal: the message may still be waiting to be sent there.';

export interface FileMention { start: number; query: string }

export function fileMentionAt(text: string, caret: number): FileMention | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  return match ? { start: caret - match[1].length - 1, query: match[1] } : null;
}

export function withAnswer(draft: string, answer: string, choices: readonly string[]): string {
  const typed = draft.trim();
  return !typed || typed === answer || choices.includes(typed) ? answer : `${draft.trimEnd()}\n${answer}`;
}

export function insertAt(text: string, start: number, end: number, insert: string): { text: string; caret: number } {
  const after = text.slice(end);
  const gap = after === '' || !/^\s/.test(after) ? ' ' : '';
  const head = text.slice(0, start) + insert + gap;
  return { text: head + after, caret: head.length + (gap ? 0 : 1) };
}

export interface CommandMention { start: number; query: string; skillsOnly: boolean; opening: boolean }

export function commandMentionAt(text: string, caret: number): CommandMention | null {
  const match = /(?:^|\s)([/$])([^\s/$]*)$/.exec(text.slice(0, caret));
  if (!match || (match[1] === '$' && /^\d/.test(match[2]))) return null;
  const start = caret - match[2].length - 1;
  const opening = text.slice(0, start).trim() === '';
  return { start, query: match[2], skillsOnly: match[1] === '$' || !opening, opening };
}

export const ORIGIN_LABEL: Record<HarnessCommandOrigin, string> = {
  project: 'This project', personal: 'Yours', built_in: 'Built in',
};

function matchRank(command: HarnessCommand, query: string): number {
  const names = [command.name, ...command.aliases].map(name => name.toLowerCase());
  if (names.includes(query)) return 0;
  if (names.some(name => name.startsWith(query))) return 1;
  if (names.some(name => name.split(/[-_:.]/).some(word => word.startsWith(query)))) return 2;
  if (names.some(name => name.includes(query))) return 3;
  return query.length > 2 && command.description?.toLowerCase().includes(query) ? 4 : -1;
}

export function matchingCommands(commands: readonly HarnessCommand[], mention: CommandMention): HarnessCommand[] {
  const offered = mention.skillsOnly ? commands.filter(command => command.kind === 'skill') : commands;
  const query = mention.query.toLowerCase();
  if (!query) return [...offered];
  return offered.map(command => ({ command, rank: matchRank(command, query) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => a.rank - b.rank)
    .map(({ command }) => command);
}

export function isCloseMatch(command: HarnessCommand, mention: CommandMention): boolean {
  return matchRank(command, mention.query.toLowerCase()) <= 2;
}

function openingCommand(text: string, commands: readonly HarnessCommand[]): { word: string; command: HarnessCommand | null } | null {
  const word = /^\s*([/$][A-Za-z][\w:.-]*)(?=\s|$)/.exec(text)?.[1];
  if (!word) return null;
  const command = commands.find(({ insert, aliases }) => insert === word || aliases.some(alias => word === insert[0] + alias)) ?? null;
  return { word, command };
}

export function showsInTerminal(text: string, commands: readonly HarnessCommand[]): boolean {
  const opening = openingCommand(text, commands);
  if (!opening?.word.startsWith('/')) return false;
  return opening.command === null || opening.command.origin === 'built_in';
}

export function commandHint(text: string, commands: readonly HarnessCommand[]): string | null {
  const opening = openingCommand(text, commands);
  if (!opening?.command?.arguments || text.trim() !== opening.word || !/\s$/.test(text)) return null;
  return `${opening.word} ${opening.command.arguments}`;
}

export function promptsSince(entries: readonly UplinkEntry[], after: string | null): number {
  const at = after === null ? -1 : entries.findIndex(entry => entry.key === after);
  return entries.slice(at + 1).filter(entry => entry.type === 'prompt').length;
}

export const holdsUnsentText = (error: string) => error.includes('may hold unsent text');

export const PANEL_WARNING = 'The terminal may be waiting for a choice. Send again to send this anyway.';
