import { describe, expect, it } from 'vitest';
import { commandHint, commandMentionAt, isCloseMatch, matchingCommands, showsInTerminal } from '../../src/lib/uplink';
import type { HarnessCommand } from '../../src/types/generated/HarnessCommand';
import {
  diffLineKind, editedFiles, fileMentionAt, handoverText, insertAt, mergeUplink, pendingNote, rowKeys, stepLine, syncNotice, unsettledPrompts, withAnswer,
  uplinkRequest, workSummary, type HeldUplink, type PendingPrompt,
} from '../../src/lib/uplink';
import type { NodeUplink } from '../../src/types/generated/NodeUplink';
import type { UplinkEntry } from '../../src/types/generated/UplinkEntry';
import type { UplinkStep } from '../../src/types/generated/UplinkStep';

const say = (key: string, text = key): UplinkEntry => ({ type: 'reply', key, text });
const ask = (key: string, text = key): UplinkEntry => ({ type: 'prompt', key, text });
const step = (kind: UplinkStep['kind'], target: string | null = null, tool = 'Tool'): UplinkStep =>
  ({ tool, kind, target, diff: null, detail: null });
const answer = (patch: Partial<NodeUplink> = {}): NodeUplink => ({
  node_id: 1, structured_chat: 'projected', status: 'running', observed_at_ms: 0, status_since_ms: null, updated_at_ms: null,
  revision: 'r1', unchanged: false, since: null, entries: [], has_earlier: false, unavailable: null, sync: 'following',
  read_only: null, ...patch,
});
const held = (entries: UplinkEntry[], patch: Partial<NodeUplink> = {}): HeldUplink => mergeUplink(null, answer({ entries, ...patch }), 60);

describe('reading an Uplink incrementally', () => {
  it('asks for everything first, then from the third entry from the end', () => {
    expect(uplinkRequest(null, 60)).toEqual({ revision: null, since: null, turns: 60 });
    const five = held(['a', 'b', 'c', 'd', 'e'].map(key => say(key)));
    expect(uplinkRequest(five, 60)).toEqual({ revision: 'r1', since: 'c', turns: 60 });
    expect(uplinkRequest(five, 120)).toEqual({ revision: null, since: null, turns: 120 });
    expect(uplinkRequest(five, 60, true).revision).toBeNull();
    expect(uplinkRequest(held([say('a')]), 60).since).toBeNull();
  });

  it('keeps what it holds when nothing changed', () => {
    const before = held([say('a')], { has_earlier: true });
    const after = mergeUplink(before, answer({ unchanged: true, status: 'ready' }), 60);
    expect(after.entries).toBe(before.entries);
    expect(after.meta.status).toBe('ready');
    expect(after.meta.has_earlier).toBe(true);
  });

  it('replaces from the key it was given and reuses the entries that stayed the same', () => {
    const before = held([ask('a'), say('b'), say('c', 'half')], { has_earlier: true });
    const after = mergeUplink(before, answer({ since: 'b', entries: [say('b'), say('c', 'whole'), say('d')], revision: 'r2' }), 60);
    expect(after.entries.map(entry => entry.key)).toEqual(['a', 'b', 'c', 'd']);
    expect(after.entries[1]).toBe(before.entries[1]);
    expect(after.entries[2]).toMatchObject({ text: 'whole' });
    expect(after.meta.has_earlier).toBe(true);
  });

  it('replaces only from the latest copy of a key that repeats', () => {
    const before = held(['k', 'x1', 'x2', 'k', 'y', 'z'].map(key => say(key)));
    const after = mergeUplink(before, answer({ since: 'k', entries: ['k', 'y', 'z', 'w'].map(key => say(key)) }), 60);
    expect(after.entries.map(entry => entry.key)).toEqual(['k', 'x1', 'x2', 'k', 'y', 'z', 'w']);
    expect(rowKeys(after.entries)).toEqual(['k', 'x1', 'x2', 'k#1', 'y', 'z', 'w']);
  });

  it('reads everything again when the key it was given is not one it holds', () => {
    const after = mergeUplink(held([say('a')]), answer({ since: 'gone', entries: [say('z')] }), 60);
    expect(uplinkRequest(after, 60).revision).toBeNull();
  });

  it('keeps the conversation on screen when the transcript stops being readable', () => {
    const after = mergeUplink(held([say('a')]), answer({ sync: 'unreadable', unavailable: 'shape_changed', revision: '' }), 60);
    expect(after.entries.map(entry => entry.key)).toEqual(['a']);
    expect(syncNotice(after.meta.sync)).toMatch(/out of sync/);
    expect(syncNotice('following')).toBeNull();
  });

  it('keeps the conversation through one torn read', () => {
    const after = mergeUplink(held([say('a')]), answer({ unavailable: 'unreadable', revision: '' }), 60);
    expect(after.entries).toHaveLength(1);
    expect(syncNotice(after.meta.sync)).toBeNull();
  });

  it('empties when a new session has nothing in it', () => {
    expect(mergeUplink(held([say('a')]), answer({ unavailable: 'no_session', revision: '' }), 60).entries).toEqual([]);
  });
});

describe('prompts on their way', () => {
  const sent = (key: string, after: string | null, patch: Partial<PendingPrompt> = {}): PendingPrompt =>
    ({ key, text: key, state: 'taken', after, sentAt: 0, ...patch });

  it('settle one at a time as the transcript records them', () => {
    const both = [sent('x', 'a'), sent('y', 'a')];
    expect(unsettledPrompts(both, [ask('a')], true, 1)).toHaveLength(2);
    expect(unsettledPrompts(both, [ask('a'), say('b'), ask('c')], true, 1).map(p => p.key)).toEqual(['y']);
    expect(unsettledPrompts(both, [ask('a'), ask('c'), ask('d')], true, 1)).toEqual([]);
  });

  it('are not settled by the record of the message before them', () => {
    const all = [sent('x', 'a'), sent('y', 'a', { state: 'queued' }), sent('z', 'c')];
    expect(unsettledPrompts(all, [ask('a'), ask('c')], true, 1).map(p => p.key)).toEqual(['y', 'z']);
    expect(unsettledPrompts(all, [ask('a'), ask('c'), ask('d')], true, 1).map(p => p.key)).toEqual(['z']);
  });

  it('say when a message may still be in the terminal', () => {
    const unconfirmed = sent('x', 'a', { state: 'unconfirmed' });
    expect(pendingNote([sent('y', 'a', { state: 'queued' }), unconfirmed])).toMatch(/^Not confirmed/);
    expect(pendingNote([sent('y', 'a')])).toBeNull();
    expect(unsettledPrompts([unconfirmed], [ask('a')], false, 60_000)).toHaveLength(1);
  });

  it('are not settled by older prompts that were loaded afterwards', () => {
    expect(unsettledPrompts([sent('x', 'a')], [ask('older'), ask('a')], true, 1)).toHaveLength(1);
  });

  it('stop waiting for a record the harness never writes once the agent is quiet', () => {
    expect(unsettledPrompts([sent('/clear', 'a')], [ask('a')], false, 29_000)).toHaveLength(1);
    expect(unsettledPrompts([sent('/clear', 'a')], [ask('a')], false, 31_000)).toHaveLength(0);
    expect(unsettledPrompts([sent('/clear', 'a')], [ask('a')], true, 31_000)).toHaveLength(1);
    expect(unsettledPrompts([sent('x', null, { state: 'sending' })], [ask('a')], false, 99_000)).toHaveLength(1);
  });
});

describe('a suggested answer', () => {
  it('replaces another suggested answer and joins what the person typed', () => {
    expect(withAnswer('', 'Yes', ['Yes', 'No'])).toBe('Yes');
    expect(withAnswer('Yes', 'No', ['Yes', 'No'])).toBe('No');
    expect(withAnswer('Only on Mondays.\n', 'Yes', ['Yes', 'No'])).toBe('Only on Mondays.\nYes');
  });
});

describe('wording', () => {
  it('sums up a run of steps the same way for every harness', () => {
    expect(workSummary([step('edit', 'a.ts'), step('edit', 'a.ts'), step('command', 'npm test'), step('read', 'b.ts'), step('read', 'c.ts'), step('other')]))
      .toBe('Edited 1 file, ran 1 command, read 2 files, used 1 other tool');
    expect(stepLine(step('command', 'npm test'), true)).toBe('Running npm test');
    expect(stepLine(step('command', 'npm test'))).toBe('Ran npm test');
    expect(stepLine(step('other', 'x', 'mcp__db'))).toBe('Used mcp__db · x');
    expect(stepLine(step('plan'))).toBe('Planned');
  });

  it('packs a handover from the last task, the last report and the changed files', () => {
    const entries: UplinkEntry[] = [
      ask('a', 'Old task'), say('b', 'Old report'), ask('c', 'Fix the redirect'),
      { type: 'work', key: 'd', steps: [step('edit', 'a.ts'), step('read', 'b.ts'), step('edit', 'a.ts')] }, say('e', 'Half done'),
    ];
    expect(editedFiles(entries)).toEqual(['a.ts']);
    expect(handoverText('builder', entries)).toBe(
      'Take over this work from builder.\n\nThe task:\nFix the redirect\n\nWhere it got to:\nHalf done\n\nFiles it changed:\n- a.ts');
    expect(handoverText('builder', [])).toBeNull();
  });
});

describe('a diff line', () => {
  it('marks changed lines and leaves the file headers plain', () => {
    expect(['--- a/x', '+++ b/x', '@@ -1 +1 @@', '-old', '+new', ' same'].map(diffLineKind))
      .toEqual([undefined, undefined, undefined, 'removed', 'added', undefined]);
  });
});

describe('naming a file', () => {
  it('finds the @name at the caret and nothing else', () => {
    expect(fileMentionAt('see @src/a', 10)).toEqual({ start: 4, query: 'src/a' });
    expect(fileMentionAt('@', 1)).toEqual({ start: 0, query: '' });
    expect(fileMentionAt('me@example.com', 14)).toBeNull();
    expect(fileMentionAt('see @src/a now', 14)).toBeNull();
  });

  it('puts one space after what it inserts', () => {
    expect(insertAt('see @re', 4, 7, '@a.ts')).toEqual({ text: 'see @a.ts ', caret: 10 });
    expect(insertAt('see @re now', 4, 7, '@a.ts')).toEqual({ text: 'see @a.ts now', caret: 10 });
  });
});

const command = (name: string, patch: Partial<HarnessCommand> = {}): HarnessCommand => ({
  name, insert: `/${name}`, description: null, arguments: null, aliases: [], kind: 'skill', origin: 'project', ...patch,
});

describe('naming a command', () => {
  const at = (text: string) => commandMentionAt(text, text.length);

  it('opens on / or $ at the start of a word, and not inside a path or a price', () => {
    expect(at('/sh')).toEqual({ start: 0, query: 'sh', skillsOnly: false, opening: true });
    expect(at('use /')).toEqual({ start: 4, query: '', skillsOnly: true, opening: false });
    expect(at('$sh')).toEqual({ start: 0, query: 'sh', skillsOnly: true, opening: true });
    for (const text of ['/src/main', 'a/b', 'costs $5', '/ship it', 'https://x']) expect(at(text)).toBeNull();
  });

  it('offers the agent’s own commands only at the start, closest name first', () => {
    const all = [
      command('verify-ui'), command('compact', { kind: 'command', origin: 'built_in' }), command('ui'),
      command('x', { description: 'For the ui kit' }), command('docs', { aliases: ['uikit'] }),
    ];
    const names = (text: string) => matchingCommands(all, at(text)!).map(({ name }) => name);
    expect(names('/')).toEqual(['verify-ui', 'compact', 'ui', 'x', 'docs']);
    expect(names('use /')).toEqual(['verify-ui', 'ui', 'x', 'docs']);
    expect(names('/ui')).toEqual(['ui', 'docs', 'verify-ui']);
    expect(names('/kit')).toEqual(['docs', 'x']);
    expect(isCloseMatch(all[0], at('/ui')!)).toBe(true);
    expect(isCloseMatch(all[3], at('/kit')!)).toBe(false);
  });

  it('shows the terminal for a command the agent owns, and not for a known skill, a path or a sentence', () => {
    const all = [command('ship', { arguments: '<env>', aliases: ['release'] }), command('compact', { kind: 'command', origin: 'built_in' })];
    const shown = ['/compact', '/model', ' /model gpt'];
    const hidden = ['/ship prod', '/release', '/src/main is broken', '$ship', 'Run /model', 'Fix it'];
    expect(shown.filter(text => showsInTerminal(text, all))).toEqual(shown);
    expect(hidden.filter(text => showsInTerminal(text, all))).toEqual([]);
  });

  it('shows what a command takes until something is typed after it', () => {
    const all = [command('ship', { arguments: '<env>' })];
    expect(commandHint('/ship ', all)).toBe('/ship <env>');
    expect(commandHint('/ship p', all)).toBeNull();
    expect(commandHint('/other ', all)).toBeNull();
  });
});
