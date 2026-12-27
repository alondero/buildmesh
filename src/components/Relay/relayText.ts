import type { RelayMessage } from '../../types/generated/RelayMessage';

export function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function tableRow(line: string): string {
  const [name, ...values] = line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.replace(/\\\|/g, '|').trim()).filter(Boolean);
  return values.length === 0 ? name ?? '' : `${name}: ${values.join(', ')}`;
}

export function headlineOf(text: string): string {
  let headline = '';
  let blockStarts = false;
  let inTable = false;
  const lines = text.split('\n');
  for (const [index, source] of lines.entries()) {
    const rule = lines[index + 1] ?? '';
    if (source.includes('|') && rule.includes('|') && TABLE_RULE.test(rule) && lines[index + 2]?.includes('|')) {
      inTable = true;
      continue;
    }
    inTable &&= source.includes('|');
    const line = plainLine(inTable && !TABLE_RULE.test(source) ? tableRow(source) : source);
    const heading = /^\s*#{1,6}\s/.test(source);
    if (line === '' || /^[-=|:\s]+$/.test(line)) {
      blockStarts = true;
      continue;
    }
    const newBlock = blockStarts || heading || inTable || /^\s*(?:[-*+]|\d+[.)])\s/.test(source);
    if (headline !== '') headline += newBlock && !/[.!?:;,…]$/.test(headline) ? ' · ' : ' ';
    headline += line;
    blockStarts = heading;
  }
  return headline;
}

const ABBREVIATION = /(?:^|[\s("'])(?:e\.g|i\.e|cf|vs|approx|Dr|Mr|Mrs|Ms)\.$/i;
const NUMBERED = /(?:^|[\s("'])(?:Fig|No|Nos|Sec|Vol)\.$/i;
const MID_SENTENCE = /(?:\betc\.|\.\.\.)$/i;
const LIST_NUMBER = /^\d+\.$/;

export function splitLead(headline: string): [lead: string, rest: string] {
  for (const match of headline.matchAll(/[.!?]["')]*(?= \S)|(?= · )/g)) {
    const end = match.index + match[0].length;
    const lead = headline.slice(0, end);
    const rest = headline.slice(end);
    if (ABBREVIATION.test(lead) || LIST_NUMBER.test(lead) || (NUMBERED.test(lead) && /^ \d/.test(rest))
      || (MID_SENTENCE.test(lead) && /^ [a-z]/.test(rest))) continue;
    return [lead, rest];
  }
  return [headline, ''];
}

const RUN_MS = 10 * 60_000;

function sourceKey({ meshId, message }: RelayMessage): string {
  const node = message.kind === 'user' ? message.recipientNodeId ?? message.recipient
    : message.circuit ? message.circuit.nodeId ?? message.circuit.nodeName
      : message.nodeId ?? message.author;
  return JSON.stringify([message.kind === 'user' || message.kind === 'assistant' ? message.kind : 'node', meshId, node]);
}

export interface RowSource {
  startsRun: boolean;
  named: boolean;
}

export function rowSources(entries: RelayMessage[]): Map<string, RowSource> {
  const sources = new Map<string, RowSource>();
  let previous: RelayMessage | undefined;
  let namedAt = 0;
  for (const entry of entries) {
    const { category, message } = entry;
    const urgent = category === 'needs_you' || category === 'blocked' || category === 'failed' || message.circuit?.state === 'failed';
    const startsRun = previous === undefined || sourceKey(previous) !== sourceKey(entry)
      || new Date(previous.message.at).toDateString() !== new Date(message.at).toDateString();
    const named = startsRun || urgent || message.at - namedAt >= RUN_MS;
    if (named) namedAt = message.at;
    sources.set(message.id, { startsRun, named });
    previous = entry;
  }
  return sources;
}

const isUpdate = ({ category }: RelayMessage) => category === 'progress' || category === 'reply' || category === 'check_in';

export function latestUpdates(messages: RelayMessage[]): Map<number, string> {
  const latest = new Map<number, string>();
  for (const entry of messages) {
    if (entry.message.nodeId !== undefined && isUpdate(entry)) latest.set(entry.message.nodeId, headlineOf(entry.message.text));
  }
  return latest;
}

export function updatesSince(messages: RelayMessage[], from: number): Map<number, RelayMessage[]> {
  const updates = new Map<number, RelayMessage[]>();
  for (const entry of messages) {
    const { nodeId, at } = entry.message;
    if (nodeId === undefined || at <= from || !isUpdate(entry)) continue;
    const known = updates.get(nodeId);
    if (known) known.push(entry); else updates.set(nodeId, [entry]);
  }
  return updates;
}
