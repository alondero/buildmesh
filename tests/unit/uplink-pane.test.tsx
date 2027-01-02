import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  getNodeUplink: vi.fn(), sendUplinkPrompt: vi.fn(), findUplinkFiles: vi.fn(), getUplinkCommands: vi.fn(), focusNode: vi.fn(),
  handoverToAgent: vi.fn(), writeToAgent: vi.fn(), clearAttentionNode: vi.fn(),
}));
vi.mock('../../src/lib/tauri/agentNode', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/lib/tauri/agentNode')>(),
  getNodeUplink: ipc.getNodeUplink, sendUplinkPrompt: ipc.sendUplinkPrompt, findUplinkFiles: ipc.findUplinkFiles,
  getUplinkCommands: ipc.getUplinkCommands,
}));
vi.mock('../../src/lib/tauri/agent', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/lib/tauri/agent')>(), handoverToAgent: ipc.handoverToAgent,
  writeToAgent: ipc.writeToAgent, clearAttentionNode: ipc.clearAttentionNode,
}));
vi.mock('../../src/lib/navigation', () => ({ focusNode: ipc.focusNode }));

import UplinkPane from '../../src/components/Uplink/UplinkPane';
import { dropTargetFor } from '../../src/lib/fileDropPaste';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useToastStore } from '../../src/stores/toastStore';
import { useUplinkStore } from '../../src/stores/uplinkStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { NodeUplink } from '../../src/types/generated/NodeUplink';

const node = (patch: Partial<AgentNode> = {}) => ({
  id: 5, mesh_id: 1, name: 'builder', path: '/a', branch: 'main', env: 'linux', provider: 'anthropic', status: 'ready',
  created_at: '', use_worktree: false, position: 0, ...patch,
}) as AgentNode;
const asks = (kind: 'permission_requested' | 'question_requested', message: string) => node({
  status: 'awaiting_input',
  lifecycle: {
    session_id: 5, provider: 'anthropic', kind, status: 'awaiting_input', message, provider_event: null, provider_session_id: null,
    completion_reason: null, transcript_path: null, timestamp: '2026-10-03T14:32:26Z', signal_health: 'ok', semantic_turn: null,
  } as AgentNode['lifecycle'],
});
const answer = (patch: Partial<NodeUplink> = {}): NodeUplink => ({
  node_id: 5, structured_chat: 'projected', status: 'ready', observed_at_ms: 0, status_since_ms: null, updated_at_ms: null,
  revision: 'r1', unchanged: false, since: null, has_earlier: false, unavailable: null, sync: 'following', read_only: null,
  entries: [
    { type: 'prompt', key: 'a', text: 'Fix the redirect' },
    { type: 'work', key: 'b', steps: [{ tool: 'Edit', kind: 'edit', target: 'a.ts', diff: '-old\n+new', detail: null }] },
    { type: 'reply', key: 'c', text: 'It is fixed.' },
  ], ...patch,
});

const write = ipc.writeToAgent;
const onTerminal = vi.fn();
function open(target = node()) {
  return render(<UplinkPane node={target} visible takeFocus focusRequest={0} onTerminal={onTerminal} />);
}
const message = () => screen.getByRole('textbox', { name: /^Message/ }) as HTMLTextAreaElement;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  ipc.getNodeUplink.mockResolvedValue(answer());
  ipc.sendUplinkPrompt.mockResolvedValue('taken');
  ipc.findUplinkFiles.mockResolvedValue(['src/a.ts', 'src/b.ts']);
  ipc.getUplinkCommands.mockResolvedValue({ reported: true, menu_keys: '/', commands: [
    { name: 'ship', insert: '/ship', description: 'Ship it', arguments: '<env>', aliases: [], kind: 'skill', origin: 'project' },
    { name: 'claude-api', insert: '/claude-api', description: 'Pick a model', arguments: null, aliases: [], kind: 'skill', origin: 'personal' },
    { name: 'compact', insert: '/compact', description: 'Shorten', arguments: null, aliases: [], kind: 'command', origin: 'built_in' },
  ] });
  useUplinkStore.setState({ views: {}, preferred: 'terminal', composers: {}, panels: {}, commands: {} });
  useAgentNodeStore.setState({ nodesById: { 5: node() }, nodeIds: [5], semanticTurns: {} });
  write.mockResolvedValue({ disposition: 'accepted', activity: { user_input: true, submitted: true } });
});

describe('UplinkPane', () => {
  it('shows the conversation, with each run of steps folded until it is opened', async () => {
    open();
    expect(await screen.findByText('It is fixed.')).toBeTruthy();
    const work = screen.getByRole('button', { name: 'Edited 1 file' });
    expect(work.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(work);
    await userEvent.click(screen.getByTitle('Edited a.ts'));
    expect(screen.getByText(/\+\s?new/)).toBeTruthy();
  });

  it('sends several lines as one message, and shows it until the transcript records it', async () => {
    open();
    await screen.findByText('It is fixed.');
    await waitFor(() => expect(document.activeElement).toBe(message()));
    await userEvent.type(message(), 'One{Shift>}{Enter}{/Shift}Two{Enter}');
    expect(ipc.sendUplinkPrompt).toHaveBeenCalledWith(5, expect.stringMatching(/^uplink-/), 'One\nTwo');
    await waitFor(() => expect(message().value).toBe(''));
    expect(screen.getByText('Sent')).toBeTruthy();
  });

  it('drops the note about an earlier message once the transcript records it, while a newer one is still going', async () => {
    useUplinkStore.getState().updateComposer(5, { pending: [
      { key: 'old', text: 'Fix the redirect', state: 'unconfirmed', after: null, sentAt: Date.now() },
      { key: 'new', text: 'And the tests', state: 'sending', after: 'c', sentAt: Date.now() },
    ] });
    open();
    expect(await screen.findByText('It is fixed.')).toBeTruthy();
    expect(screen.getByText('Sending…')).toBeTruthy();
    expect(screen.queryByText('Not confirmed')).toBeNull();
    expect(screen.queryByText(/^Not confirmed\. Check the terminal/)).toBeNull();
  });

  it('keeps the message and its key when the send fails, so a retry cannot deliver it twice', async () => {
    ipc.sendUplinkPrompt.mockRejectedValueOnce(new Error('The agent is not running'));
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), 'Go on{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('The agent is not running');
    expect(message().value).toBe('Go on');
    await userEvent.type(message(), '{Enter}');
    await waitFor(() => expect(message().value).toBe(''));
    const [first, second] = ipc.sendUplinkPrompt.mock.calls;
    expect(second[1]).toBe(first[1]);
  });

  it('names a file from @ with the keyboard', async () => {
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), 'See @a');
    await screen.findByRole('listbox', { name: 'Files' });
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(message().value).toBe('See @src/b.ts ');
    expect(ipc.sendUplinkPrompt).not.toHaveBeenCalled();
  });

  it('offers the commands the agent reported and inserts the one picked with its arguments shown', async () => {
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), '/');
    const menu = await screen.findByRole('listbox', { name: 'Commands and skills' });
    await within(menu).findByText('This project');
    expect(within(menu).getAllByRole('option').map(option => option.textContent)).toEqual([
      '/ship<env>Ship it', '/claude-apiPick a model', '/compactShorten', 'All commandsOpens the agent’s own menu in its terminal',
    ]);
    await userEvent.type(message(), 'sh{Enter}');
    expect(message().value).toBe('/ship ');
    expect(ipc.sendUplinkPrompt).not.toHaveBeenCalled();
    expect(screen.getByText('/ship <env>')).toBeTruthy();
    await userEvent.type(message(), 'prod{Enter}');
    expect(ipc.sendUplinkPrompt).toHaveBeenCalledWith(5, expect.any(String), '/ship prod');
    expect(useUplinkStore.getState().panels[5]).toBeUndefined();
  });

  it('sends a command typed in full, and offers only skills inside a message', async () => {
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), 'Then use /');
    const menu = await screen.findByRole('listbox', { name: 'Commands and skills' });
    await waitFor(() => expect(within(menu).getAllByRole('option').map(option => option.textContent)).toEqual(['/ship<env>Ship it', '/claude-apiPick a model']));
    await userEvent.clear(message());
    await userEvent.type(message(), '/compact{Enter}');
    expect(ipc.sendUplinkPrompt).toHaveBeenCalledWith(5, expect.any(String), '/compact');
  });

  it('sends a command the menu does not know, even when a description mentions it, and shows the terminal until the conversation moves on', async () => {
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), '/model');
    await screen.findByRole('option', { name: /claude-api/ });
    await userEvent.type(message(), '{Enter}');
    expect(ipc.sendUplinkPrompt).toHaveBeenCalledWith(5, expect.any(String), '/model');
    await waitFor(() => expect(useUplinkStore.getState().panels[5]).toMatchObject({ command: '/model', after: 'a' }));
    expect(screen.queryByText('Sent')).toBeNull();
    await waitFor(() => expect(message().value).toBe(''));
    await userEvent.type(message(), 'Go on{Enter}');
    expect(screen.getByRole('alert').textContent).toContain('may be waiting for a choice');
    expect(ipc.sendUplinkPrompt).toHaveBeenCalledOnce();
    await userEvent.type(message(), '{Enter}');
    expect(ipc.sendUplinkPrompt).toHaveBeenLastCalledWith(5, expect.any(String), 'Go on');
    await waitFor(() => expect(useUplinkStore.getState().panels[5]).toBeUndefined());
  });

  const poll = async (view: ReturnType<typeof open>, entries: NodeUplink['entries'], revision: string, moment: string) => {
    ipc.getNodeUplink.mockResolvedValue(answer({ entries, revision }));
    view.rerender(<UplinkPane node={node({ cli_session_id: moment })} visible takeFocus focusRequest={0} onTerminal={onTerminal} />);
  };

  it('keeps the terminal while an earlier message is recorded, and puts it away at the one after', async () => {
    const first = answer().entries;
    useUplinkStore.getState().updateComposer(5, { pending: [{ key: 'old', text: 'Earlier', state: 'queued', after: 'a', sentAt: Date.now() }] });
    const view = open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), '/model{Enter}');
    await waitFor(() => expect(useUplinkStore.getState().panels[5]?.waiting).toBe(1));
    const second = [...first, { type: 'prompt' as const, key: 'd', text: 'Earlier' }];
    await poll(view, second, 'r2', 'x');
    await waitFor(() => expect(screen.getAllByText('Earlier')).toHaveLength(1));
    expect(useUplinkStore.getState().panels[5]).toBeDefined();
    await poll(view, [...second, { type: 'prompt', key: 'e', text: 'Newer' }], 'r3', 'y');
    await waitFor(() => expect(useUplinkStore.getState().panels[5]).toBeUndefined());
  });

  it('does not take the first reading for a new message', async () => {
    useUplinkStore.getState().showPanel(5, { command: '/model', after: undefined, waiting: 0, warned: false });
    open();
    await screen.findByText('It is fixed.');
    await waitFor(() => expect(useUplinkStore.getState().panels[5]?.after).toBe('a'));
  });

  it('brings the terminal back when text left in it blocks a message', async () => {
    ipc.sendUplinkPrompt.mockRejectedValueOnce(new Error('Nothing was sent: The node\'s input box may hold unsent text.'));
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), 'Go on{Enter}');
    await waitFor(() => expect(useUplinkStore.getState().panels[5]).toMatchObject({ command: null, warned: true }));
    await userEvent.type(message(), '{Enter}');
    await waitFor(() => expect(useUplinkStore.getState().panels[5]).toBeUndefined());
  });

  it('puts the caret after a picked command before anything else can be typed', async () => {
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), 'Please now');
    await userEvent.type(message(), '/shi', { initialSelectionStart: 7, initialSelectionEnd: 7 });
    await screen.findByRole('option', { name: /ship/ });
    await userEvent.keyboard('{Enter}');
    expect(message().value).toBe('Please /ship now');
    expect(message().selectionStart).toBe('Please /ship '.length);
    frame.mockRestore();
  });

  it('corrects a name typed with another harness’s mark instead of sending it', async () => {
    ipc.getUplinkCommands.mockResolvedValue({ reported: true, menu_keys: '/', commands: [
      { name: 'deploy', insert: '$deploy', description: null, arguments: null, aliases: [], kind: 'skill', origin: 'project' },
    ] });
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), '/deploy');
    await screen.findByRole('option', { name: '$deploy' });
    await userEvent.type(message(), '{Enter}');
    expect(message().value).toBe('$deploy ');
    await userEvent.type(message(), '{Enter}');
    expect(ipc.sendUplinkPrompt).toHaveBeenCalledWith(5, expect.any(String), '$deploy');
  });

  it('opens the agent’s own menu with its key and leaves the message empty', async () => {
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), '/');
    await userEvent.click(await screen.findByRole('option', { name: /All commands/ }));
    expect(write).toHaveBeenCalledWith(5, '/');
    expect(message().value).toBe('');
    expect(useUplinkStore.getState().panels[5]).toMatchObject({ command: null });
  });

  it('lets a message beginning with / go when the commands cannot be read', async () => {
    ipc.getUplinkCommands.mockRejectedValue(new Error('offline'));
    open();
    await screen.findByText('It is fixed.');
    await userEvent.type(message(), '/');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    await userEvent.type(message(), 'help{Enter}');
    expect(ipc.sendUplinkPrompt).toHaveBeenCalledWith(5, expect.any(String), '/help');
  });

  it('takes dropped files into the message instead of the terminal while it is open', async () => {
    const { unmount } = open();
    await screen.findByText('It is fixed.');
    act(() => { void dropTargetFor(5)?.paste('"/tmp/a shot.png"'); });
    await waitFor(() => expect(message().value).toContain('/tmp/a shot.png'));
    unmount();
    expect(dropTargetFor(5)).toBeUndefined();
  });

  it('answers a permission prompt with the keys the terminal takes', async () => {
    open(asks('permission_requested', 'Run npm install?'));
    const card = await screen.findByRole('status', { name: 'Needs permission' });
    expect(card.textContent).toContain('Run npm install?');
    await userEvent.click(within(card).getByRole('button', { name: 'Allow' }));
    expect(write).toHaveBeenLastCalledWith(5, 'y\r');
    await userEvent.click(within(card).getByRole('button', { name: 'Allow' }));
    await userEvent.click(within(card).getByRole('button', { name: 'Deny' }));
    expect(write).toHaveBeenCalledOnce();
    await userEvent.click(within(card).getByRole('button', { name: 'Answer in Terminal' }));
    expect(onTerminal).toHaveBeenCalledOnce();
  });

  it('lets a refused answer be tried again', async () => {
    write.mockResolvedValueOnce({ disposition: 'closed', activity: { user_input: false, submitted: false } });
    open(asks('permission_requested', 'Run npm install?'));
    const card = await screen.findByRole('status', { name: 'Needs permission' });
    await userEvent.click(within(card).getByRole('button', { name: 'Allow' }));
    expect((await within(card).findByRole('alert')).textContent).toContain('Nothing was sent');
    await userEvent.click(within(card).getByRole('button', { name: 'Allow' }));
    expect(write).toHaveBeenCalledTimes(2);
    expect(within(card).queryByRole('alert')).toBeNull();
  });

  it('denies with n', async () => {
    open(asks('permission_requested', 'Run npm install?'));
    const card = await screen.findByRole('status', { name: 'Needs permission' });
    await userEvent.click(within(card).getByRole('button', { name: 'Deny' }));
    expect(write).toHaveBeenLastCalledWith(5, 'n\r');
  });

  it('never presses permission keys for a question', async () => {
    open(asks('question_requested', 'Which database?'));
    const card = await screen.findByRole('status', { name: 'Has a question' });
    expect(within(card).queryByRole('button', { name: 'Allow' })).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('says when it is out of sync and leads to the terminal, without covering anything', async () => {
    ipc.getNodeUplink.mockResolvedValue(answer({ sync: 'shape_changed' }));
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Switch to Terminal' }));
    expect(onTerminal).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('It is fixed.')).toBeTruthy();
    expect(message().disabled).toBe(false);
  });

  it('gives a harness that owns its prompt a way to the terminal instead of a message box', async () => {
    ipc.getNodeUplink.mockResolvedValue(answer({ read_only: 'Freebuff takes messages in its terminal.' }));
    open();
    await screen.findByText('Freebuff takes messages in its terminal.');
    expect(screen.queryByRole('textbox')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Open Terminal' }));
    expect(onTerminal).toHaveBeenCalledOnce();
  });

  it('hands the task, the report and the files to another agent, and says so only when it arrived', async () => {
    useAgentNodeStore.setState({ nodesById: { 5: node(), 6: node({ id: 6, name: 'reviewer' }) }, nodeIds: [5, 6] });
    useToastStore.setState({ toasts: [] });
    ipc.handoverToAgent.mockRejectedValueOnce(new Error('reviewer has stopped')).mockResolvedValue(undefined);
    const said = () => useToastStore.getState().toasts.map(toast => toast.message);
    open();
    await screen.findByText('It is fixed.');
    for (const expected of [/Could not send.*reviewer has stopped/, /Sent this work to reviewer/]) {
      await userEvent.click(screen.getByRole('button', { name: 'Hand over' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: /reviewer/ }));
      await waitFor(() => expect(said().some(text => expected.test(text))).toBe(true));
    }
    expect(said()).toHaveLength(2);
    expect(ipc.handoverToAgent).toHaveBeenLastCalledWith(6, expect.stringMatching(/Fix the redirect[\s\S]*It is fixed\.[\s\S]*- a\.ts/));
  });

  it('opens the diff with its line comments from Changes', async () => {
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Changes' }));
    expect(ipc.focusNode).toHaveBeenCalledWith(5, { probeTab: 'review' });
  });
});
