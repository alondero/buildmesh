import type { AgentNode } from '../../types/generated/AgentNode';
import type { SessionStatus } from '../../types/generated/SessionStatus';

export type MentionTarget =
  | { id: 'assistant'; kind: 'assistant'; name: 'Companion' }
  | { id: string; kind: 'node'; nodeId: number; name: string; status: SessionStatus };

export interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

export interface ResolvedMessageTargets {
  tagged: MentionTarget[];
  recipients: MentionTarget[];
  body: string;
}

export const COMPANION_MENTION_TARGET: MentionTarget = { id: 'assistant', kind: 'assistant', name: 'Companion' };

export function buildMentionTargets(members: AgentNode[]): MentionTarget[] {
  return [COMPANION_MENTION_TARGET, ...members.filter(n => n.provider !== 'terminal').map(n => ({
    id: String(n.id), kind: 'node' as const, nodeId: n.id, name: n.name, status: n.status,
  }))];
}

export function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const end = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, end);
  const at = before.lastIndexOf('@');
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (query.includes('\n') || query.includes('\r')) return null;
  return { start: at, end, query };
}

export function filterMentionTargets(targets: MentionTarget[], query: string): MentionTarget[] {
  if (query === '') return targets;
  const q = query.toLowerCase();
  const matches = targets
    .map((target, order) => {
      const nameLower = target.name.toLowerCase();
      if (!nameLower.includes(q)) return null;
      let rank = 2;
      if (nameLower.startsWith(q)) rank = 0;
      else {
        let pos = nameLower.indexOf(q);
        while (pos !== -1) {
          if (pos > 0 && /[-_/ ]/.test(nameLower[pos - 1])) { rank = 1; break; }
          pos = nameLower.indexOf(q, pos + 1);
        }
      }
      return { target, order, rank };
    })
    .filter((m): m is { target: MentionTarget; order: number; rank: number } => m !== null);
  matches.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return matches.map(m => m.target);
}

export function insertMention(
  text: string,
  trigger: MentionTrigger,
  target: Pick<MentionTarget, 'name'>,
): { text: string; caret: number } {
  const insertion = `@${target.name}${text.slice(trigger.end).startsWith(' ') ? '' : ' '}`;
  const nextText = text.slice(0, trigger.start) + insertion + text.slice(trigger.end);
  return { text: nextText, caret: trigger.start + 1 + target.name.length + 1 };
}

interface MentionSpan {
  start: number;
  end: number;
  target: MentionTarget;
}

function isMentionStart(text: string, i: number): boolean {
  return i === 0 || /\s/.test(text[i - 1]);
}

function isEscapedAt(text: string, i: number): boolean {
  return i > 0 && text[i - 1] === '\\';
}

function isMentionBoundary(text: string, endIdx: number): boolean {
  return endIdx >= text.length || /[\s,:;.!?)}\]]/.test(text[endIdx]);
}

function scanMentionSpans(text: string, targets: MentionTarget[]): MentionSpan[] {
  const candidates = [...targets].sort((a, b) => b.name.length - a.name.length);
  const spans: MentionSpan[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '@' && isMentionStart(text, i) && !isEscapedAt(text, i)) {
      let matched = false;
      for (const c of candidates) {
        const end = i + 1 + c.name.length;
        if (text.slice(i + 1, end).toLowerCase() === c.name.toLowerCase() && isMentionBoundary(text, end)) {
          spans.push({ start: i, end, target: c });
          i = end;
          matched = true;
          break;
        }
      }
      if (matched) continue;
    }
    i += 1;
  }
  return spans;
}

function skipLeadingSpans(text: string, spans: MentionSpan[]): number {
  let pos = 0;
  while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  for (;;) {
    const span = spans.find(s => s.start === pos);
    if (!span) return pos;
    pos = span.end;
    if (/[,:;]/.test(text[pos] ?? '') && (pos + 1 >= text.length || /\s/.test(text[pos + 1]))) pos += 1;
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  }
}

export function escapeLiteralMentions(text: string, targets: MentionTarget[]): string {
  const spans = scanMentionSpans(text, targets);
  if (spans.length === 0) return text;
  let escaped = '';
  let cursor = 0;
  for (const span of spans) {
    escaped += `${text.slice(cursor, span.start)}\\${text.slice(span.start, span.end)}`;
    cursor = span.end;
  }
  return escaped + text.slice(cursor);
}

function unescapeMentions(text: string): string {
  return text.replace(/\\@/g, '@');
}

export function resolveMessageTargets(
  text: string,
  targets: MentionTarget[],
  fallback: MentionTarget = COMPANION_MENTION_TARGET,
): ResolvedMessageTargets {
  const spans = scanMentionSpans(text, targets);
  const tagged: MentionTarget[] = [];
  for (const span of spans) {
    if (!tagged.some(t => t.id === span.target.id)) tagged.push(span.target);
  }
  const recipients = tagged.length > 0 ? tagged : [fallback];
  const pos = skipLeadingSpans(text, spans);
  return { tagged, recipients, body: unescapeMentions(text.slice(pos).trim()) };
}

export function prependMention(
  draft: string,
  target: Pick<MentionTarget, 'id' | 'name'>,
  targets: MentionTarget[],
): string {
  if (resolveMessageTargets(draft, targets).tagged.some(t => t.id === target.id)) return draft;
  if (draft.trim().length === 0) return `@${target.name} `;
  const spans = scanMentionSpans(draft, targets);
  const pos = skipLeadingSpans(draft, spans);
  const remainder = draft.slice(pos);
  const prefix = draft.slice(0, pos);
  const sep = prefix.length > 0 && !/\s$/.test(prefix) ? ' ' : '';
  return `${prefix}${sep}@${target.name}${remainder.trim() ? ` ${remainder}` : ' '}`;
}
