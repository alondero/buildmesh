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

export function splitLead(headline: string): [lead: string, rest: string] {
  const end = /^.{12,}?(?:[.!?]["')]?(?= [^\sa-z])|(?= · ))/.exec(headline)?.[0].length;
  return end === undefined ? [headline, ''] : [headline.slice(0, end), headline.slice(end)];
}

const RUN_MS = 10 * 60_000;

function sourceKey({ meshId, message }: RelayMessage): string {
  const node = message.kind === 'user' ? message.recipientNodeId ?? message.recipient
    : message.circuit ? message.circuit.nodeId ?? message.circuit.nodeName
      : message.nodeId ?? message.author;
  return JSON.stringify([message.kind === 'user' || message.kind === 'assistant' ? message.kind : 'node', meshId, node]);
}

export function continuedRows(entries: RelayMessage[]): Set<string> {
  const continued = new Set<string>();
  let head: RelayMessage | undefined;
  for (const entry of entries) {
    const urgent = entry.category === 'needs_you' || entry.category === 'blocked' || entry.category === 'failed'
      || entry.message.circuit?.state === 'failed';
    const age = head === undefined ? 0 : entry.message.at - head.message.at;
    if (head !== undefined && !urgent && sourceKey(head) === sourceKey(entry) && age < RUN_MS
      && new Date(head.message.at).toDateString() === new Date(entry.message.at).toDateString()) {
      continued.add(entry.message.id);
    } else {
      head = entry;
    }
  }
  return continued;
}

export function latestUpdates(messages: RelayMessage[]): Map<number, string> {
  const latest = new Map<number, string>();
  for (const { category, message } of messages) {
    if (message.nodeId !== undefined && (category === 'progress' || category === 'reply' || category === 'check_in')) {
      latest.set(message.nodeId, headlineOf(message.text));
    }
  }
  return latest;
}
