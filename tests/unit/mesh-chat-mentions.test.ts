import { describe, expect, it } from 'vitest';
import {
  buildMentionTargets, COMPANION_MENTION_TARGET, escapeLiteralMentions, filterMentionTargets, findMentionTrigger,
  insertMention, prependMention, resolveMessageTargets, type MentionTarget,
} from '../../src/components/Mesh/meshChatMentions';
import { makeAgentNode } from './helpers/makeAgentNode';

const nodeTarget = (id: number, name: string): MentionTarget => ({
  id: String(id), kind: 'node', nodeId: id, name, status: 'running',
});
const companion = COMPANION_MENTION_TARGET;
const api = nodeTarget(1, 'api');
const apiV2 = nodeTarget(2, 'api-v2');
const webWorker = nodeTarget(3, 'web worker');
const targets = [companion, api, apiV2, webWorker];

describe('buildMentionTargets', () => {
  it('lists Companion first, then non-terminal nodes', () => {
    const members = [
      makeAgentNode({ id: 1, mesh_id: 1, position: 0, name: 'api', provider: 'claude' }),
      makeAgentNode({ id: 2, mesh_id: 1, position: 1, name: 'shell', provider: 'terminal' }),
    ];
    const built = buildMentionTargets(members);
    expect(built[0]).toEqual(companion);
    expect(built).toHaveLength(2);
    expect(built[1]).toMatchObject({ kind: 'node', nodeId: 1, name: 'api' });
    expect(built.some(t => t.kind === 'node' && t.name === 'shell')).toBe(false);
  });
});

describe('findMentionTrigger', () => {
  it('detects @ at the start of the text', () => {
    expect(findMentionTrigger('@ap', 3)).toEqual({ start: 0, end: 3, query: 'ap' });
  });
  it('detects @ after whitespace', () => {
    expect(findMentionTrigger('hello @ap', 9)).toEqual({ start: 6, end: 9, query: 'ap' });
  });
  it('ignores email-like @ inside a word', () => {
    expect(findMentionTrigger('user@example.com', 16)).toBeNull();
  });
  it('ignores @ after a newline in the query', () => {
    expect(findMentionTrigger('@ap\nx', 5)).toBeNull();
  });
  it('returns an empty query right after typing @', () => {
    expect(findMentionTrigger('hey @', 5)).toEqual({ start: 4, end: 5, query: '' });
  });
  it('clamps caret outside the text', () => {
    expect(findMentionTrigger('@ap', 99)).toEqual({ start: 0, end: 3, query: 'ap' });
    expect(findMentionTrigger('@ap', -5)).toBeNull();
  });
  it('ignores @ when the caret is before it', () => {
    expect(findMentionTrigger('@ap hi', 0)).toBeNull();
  });
});

describe('filterMentionTargets', () => {
  it('returns all targets for an empty query', () => {
    expect(filterMentionTargets(targets, '')).toEqual(targets);
  });
  it('matches case-insensitively', () => {
    expect(filterMentionTargets(targets, 'API').map(t => t.name)).toContain('api');
  });
  it('ranks prefix above boundary above substring', () => {
    const ranked = filterMentionTargets([nodeTarget(4, 'fast-api'), api, nodeTarget(5, 'xapis')], 'api');
    expect(ranked.map(t => t.name)).toEqual(['api', 'fast-api', 'xapis']);
  });
  it('treats space as a segment boundary', () => {
    const ranked = filterMentionTargets(targets, 'worker');
    expect(ranked.map(t => t.name)).toEqual(['web worker']);
  });
  it('matches node names with spaces by substring across the space', () => {
    expect(filterMentionTargets(targets, 'web wo').map(t => t.name)).toEqual(['web worker']);
  });
  it('ranks a segment boundary above a mid-word substring even with an earlier mid-word hit', () => {
    const ranked = filterMentionTargets([nodeTarget(6, 'xapis'), nodeTarget(7, 'rapid-api')], 'api');
    expect(ranked.map(t => t.name)).toEqual(['rapid-api', 'xapis']);
  });
  it('yields zero matches for a trailing space, closing the menu', () => {
    expect(filterMentionTargets(targets, 'Companion ')).toEqual([]);
  });
});

describe('insertMention', () => {
  it('replaces the trigger range and appends a trailing space', () => {
    const result = insertMention('hey @ap', { start: 4, end: 7, query: 'ap' }, { name: 'api-v2' });
    expect(result.text).toBe('hey @api-v2 ');
    expect(result.caret).toBe(4 + 1 + 'api-v2'.length + 1);
  });
  it('does not double the space when the remainder already starts with one', () => {
    const result = insertMention('hey @ap there', { start: 4, end: 7, query: 'ap' }, { name: 'api-v2' });
    expect(result.text).toBe('hey @api-v2 there');
  });
  it('does not double the space when one already follows', () => {
    const result = insertMention('@ap rest', { start: 0, end: 3, query: 'ap' }, { name: 'api' });
    expect(result.text).toBe('@api rest');
    expect(result.caret).toBe(0 + 1 + 3 + 1);
  });
});

describe('resolveMessageTargets', () => {
  it('defaults untagged messages to Companion', () => {
    const resolved = resolveMessageTargets('hello there', targets);
    expect(resolved.tagged).toEqual([]);
    expect(resolved.recipients).toEqual([companion]);
    expect(resolved.body).toBe('hello there');
  });
  it('routes a single node tag only to that node', () => {
    const resolved = resolveMessageTargets('@api fix the build', targets);
    expect(resolved.recipients).toEqual([api]);
    expect(resolved.body).toBe('fix the build');
  });
  it('routes @Companion explicitly to Companion', () => {
    const resolved = resolveMessageTargets('@Companion what is up', targets);
    expect(resolved.recipients).toEqual([companion]);
    expect(resolved.body).toBe('what is up');
  });
  it('fans out to multiple nodes without Companion', () => {
    const resolved = resolveMessageTargets('@api @web worker sync up', targets);
    expect(resolved.recipients).toEqual([api, webWorker]);
    expect(resolved.recipients.some(r => r.kind === 'assistant')).toBe(false);
    expect(resolved.body).toBe('sync up');
  });
  it('includes Companion when explicitly tagged alongside a node', () => {
    const resolved = resolveMessageTargets('@api @Companion review this', targets);
    expect(resolved.recipients).toEqual([api, companion]);
    expect(resolved.body).toBe('review this');
  });
  it('deduplicates repeated tags', () => {
    const resolved = resolveMessageTargets('@api @api hello', targets);
    expect(resolved.tagged).toEqual([api]);
  });
  it('prefers the longest name so @api-v2 does not match api', () => {
    const resolved = resolveMessageTargets('@api-v2 deploy it', targets);
    expect(resolved.recipients).toEqual([apiV2]);
    expect(resolved.body).toBe('deploy it');
  });
  it('does not match a continuation that extends past the name', () => {
    const resolved = resolveMessageTargets('@api-other deploy', targets);
    expect(resolved.tagged).toEqual([]);
    expect(resolved.body).toBe('@api-other deploy');
  });
  it('handles regex metacharacters in node names without throwing', () => {
    const meta = nodeTarget(9, 'a+b (test)');
    const resolved = resolveMessageTargets('@a+b (test) go', [meta]);
    expect(resolved.recipients).toEqual([meta]);
    expect(resolved.body).toBe('go');
  });
  it('strips a leading tag followed by a colon or comma', () => {
    expect(resolveMessageTargets('@api: fix it', targets).body).toBe('fix it');
    expect(resolveMessageTargets('@api, fix it', targets).body).toBe('fix it');
  });
  it('keeps mid-sentence mentions in the body', () => {
    const resolved = resolveMessageTargets('please tell @api to hurry', targets);
    expect(resolved.recipients).toEqual([api]);
    expect(resolved.body).toBe('please tell @api to hurry');
  });
  it('yields an empty body for a tag-only draft', () => {
    const resolved = resolveMessageTargets('@api', targets);
    expect(resolved.body).toBe('');
    expect(resolved.recipients).toEqual([api]);
  });
  it('treats an escaped literal mention as body text, not a recipient', () => {
    const answer = escapeLiteralMentions('Use @api-v2 here', targets);
    expect(answer).toBe('Use \\@api-v2 here');
    const draft = prependMention(answer, { id: '3', name: 'web worker' }, targets);
    const resolved = resolveMessageTargets(draft, targets);
    expect(resolved.recipients).toEqual([webWorker]);
    expect(resolved.body).toBe('Use @api-v2 here');
  });
  it('leaves @ text that matches no target untouched', () => {
    expect(escapeLiteralMentions('email me@example.com', targets)).toBe('email me@example.com');
  });
});

describe('prependMention', () => {
  it('tags an empty draft', () => {
    expect(prependMention('', { id: '1', name: 'api' }, targets)).toBe('@api ');
  });
  it('prepends the tag before existing text', () => {
    expect(prependMention('fix the build', { id: '1', name: 'api' }, targets)).toBe('@api fix the build');
  });
  it('appends after existing leading tags', () => {
    expect(prependMention('@api fix it', { id: '3', name: 'web worker' }, targets)).toBe('@api @web worker fix it');
  });
  it('inserts a separating space after a bare leading tag', () => {
    expect(prependMention('@api', { id: '3', name: 'web worker' }, targets)).toBe('@api @web worker ');
  });
  it('is idempotent when the target is already tagged', () => {
    expect(prependMention('@api fix it', { id: '1', name: 'api' }, targets)).toBe('@api fix it');
  });
});
