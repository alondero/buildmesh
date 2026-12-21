import type { RelayMessage } from '../../types/generated/RelayMessage';

export function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function headlineOf(text: string): string {
  let headline = '';
  let blockStarts = false;
  for (const source of text.split('\n')) {
    const line = plainLine(source);
    const heading = /^\s*#{1,6}\s/.test(source);
    if (line === '' || /^[-=|:\s]+$/.test(line)) {
      blockStarts = true;
      continue;
    }
    const newBlock = blockStarts || heading || /^\s*(?:[-*+]|\d+[.)])\s/.test(source);
    if (headline !== '') headline += newBlock && !/[.!?:;,…]$/.test(headline) ? ' · ' : ' ';
    headline += line;
    blockStarts = heading;
  }
  return headline;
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
