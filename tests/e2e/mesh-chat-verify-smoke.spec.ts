import { expect, test, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

const roomFixtures = {
  ...defaultFixtures,
  list_agent_nodes: defaultFixtures.list_agent_nodes.map((node: { status: string }) =>
    node.status === 'idle' ? { ...node, status: 'running' } : node),
  get_mesh_health: null,
  get_node_glance: { transcript: null },
  companion_get_active_task: null,
};

interface RoomMockConfig {
  delayMs?: number;
  failNodeId?: number;
  failTarget?: string;
  failMessage?: string;
}

function roomMockScript() {
  const mock = (window as unknown as {
    __BUILDMESH_MOCK__: { on: (cmd: string, value: unknown) => void; emit: (event: string, payload: unknown) => void };
  }).__BUILDMESH_MOCK__;
  const KEY = 'buildmesh.e2e.room.v1';
  type Msg = { id: string; at: number; author: string; kind: string; text: string; [key: string]: unknown };
  type Rooms = Record<string, Msg[]>;
  const load = (): Rooms => {
    try {
      const parsed = JSON.parse(localStorage.getItem(KEY) ?? '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const save = (rooms: Rooms) => {
    try { localStorage.setItem(KEY, JSON.stringify(rooms)); } catch { return; }
  };
  const list = (meshId: number): Msg[] =>
    [...(load()[String(meshId)] ?? [])].sort((a, b) => a.at - b.at);
  const emitRoom = (meshId: number, message: Msg, dropped: string[]) =>
    mock.emit('mesh-room-message', { meshId, message, dropped });
  const post = (meshId: number, message: Msg, replace: boolean, dropIds: string[]) => {
    const rooms = load();
    const messages = rooms[String(meshId)] ?? [];
    const known = !replace && messages.some(m => m.id === message.id);
    const dropped: string[] = [];
    for (const id of dropIds ?? []) {
      const index = messages.findIndex(m => m.id === id);
      if (index === -1) continue;
      messages.splice(index, 1);
      dropped.push(id);
    }
    if (known) {
      const changed = dropped.length > 0;
      rooms[String(meshId)] = messages;
      save(rooms);
      if (changed) emitRoom(meshId, message, dropped);
      return { changed, dropped };
    }
    const existing = messages.findIndex(m => m.id === message.id);
    if (existing !== -1) messages.splice(existing, 1);
    messages.push(message);
    if (messages.length > 2000) {
      messages.sort((a, b) => b.at - a.at);
      messages.length = 2000;
    }
    rooms[String(meshId)] = messages;
    save(rooms);
    emitRoom(meshId, message, dropped);
    return { changed: true, dropped };
  };
  const send = async (args: {
    meshId: number;
    text: string;
    recipients: Array<{ kind: string; nodeId?: number }>;
  }) => {
    const config = (window as unknown as { __ROOM_TEST_CONFIG__?: RoomMockConfig }).__ROOM_TEST_CONFIG__ ?? {};
    if (config.delayMs) await new Promise(resolve => setTimeout(resolve, config.delayMs));
    const nodes = await (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
    }).__TAURI_INTERNALS__.invoke('list_agent_nodes') as Array<{ id: number; name: string; mesh_id: number }>;
    const body = String(args.text ?? '').trim();
    const failures: Array<{ target: string; nodeId?: number; message: string }> = [];
    let companionTask: Record<string, unknown> | undefined;
    const win = window as unknown as { __handovers?: unknown[]; __companionCalls?: number };
    const sentAt = Date.now();
    for (const recipient of args.recipients ?? []) {
      if (recipient.kind === 'assistant') {
        const count = (win.__companionCalls ?? 0) + 1;
        win.__companionCalls = count;
        const task = { id: 'room-task-' + count, revision: 1, generation: 1, mesh_id: args.meshId, prompt: body,
          status: 'completed', steps: [], confirmation: null, response: 'Parser work assigned.', navigation: null, error: null };
        companionTask = task;
        post(args.meshId, { id: 'prompt/' + task.id, at: Date.now(), author: 'You', kind: 'user', text: body, recipient: 'Companion' }, false, []);
        post(args.meshId, { id: 'companion/' + task.id + '/1', at: Date.now(), author: 'Companion', kind: 'assistant', text: 'Parser work assigned.' }, false, []);
        continue;
      }
      const nodeId = recipient.nodeId;
      if (nodeId === undefined) continue;
      if (config.failNodeId === nodeId) {
        failures.push({ target: config.failTarget ?? ('Node ' + nodeId), nodeId, message: config.failMessage ?? 'Node disconnected' });
        continue;
      }
      const node = nodes.find(n => n.id === nodeId && n.mesh_id === args.meshId);
      if (!node) {
        failures.push({ target: 'Node ' + nodeId, nodeId, message: 'The selected node is no longer in this mesh.' });
        continue;
      }
      win.__handovers ??= [];
      win.__handovers.push({ targetNodeId: nodeId, text: body, meshId: args.meshId });
      post(args.meshId, {
        id: 'user-' + Date.now() + '-' + Math.random().toString(36).slice(2),
        at: sentAt, author: 'You', kind: 'user', text: body, recipient: node.name, recipientNodeId: nodeId,
      }, false, []);
    }
    return companionTask ? { failures, companionTask } : { failures };
  };
  mock.on('mesh_room_list', ({ meshId }: { meshId: number }) => list(meshId));
  mock.on('mesh_room_post', ({ meshId, message, replace, dropIds }: { meshId: number; message: Msg; replace: boolean; dropIds: string[] }) =>
    post(meshId, message, replace, dropIds));
  mock.on('mesh_room_send', send);
}

async function installRoomMock(page: Page, config?: RoomMockConfig) {
  await page.addInitScript((value: RoomMockConfig) => {
    (window as unknown as { __ROOM_TEST_CONFIG__?: RoomMockConfig }).__ROOM_TEST_CONFIG__ = value;
  }, config ?? {});
  await page.addInitScript(roomMockScript);
}

async function raiseQuestion(page: Page) {
  const timestamp = new Date().toISOString();
  const lifecycle = {
    session_id: 2, status: 'awaiting_input', kind: 'question_requested', timestamp,
    message: 'Which parser should I use?', request: { choices: ['Existing parser', 'New parser'] },
  };
  const nodesWithQuestion = roomFixtures.list_agent_nodes.map((node: Record<string, unknown> & { id: number }) => (
    node.id === 2 ? { ...node, status: 'awaiting_input', lifecycle, status_changed_at: timestamp } : node
  ));
  const recorded = {
    id: `status/2/${timestamp}/awaiting_input`, at: Date.parse(timestamp), author: 'diff-panel-refactor', nodeId: 2, kind: 'node',
    event: 'question', status: 'awaiting_input', requestKey: `question_requested@${timestamp}`, choices: lifecycle.request.choices,
    text: [lifecycle.message, ...lifecycle.request.choices.map(choice => `- ${choice}`)].join('\n'),
  };
  await page.evaluate(async ({ nodes, lifecycle: event, message }) => {
    window.__BUILDMESH_MOCK__.on('list_agent_nodes', nodes);
    window.__BUILDMESH_MOCK__.emit('agent-lifecycle', event);
    await (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } })
      .__TAURI_INTERNALS__.invoke('mesh_room_post', { meshId: 1, message, replace: false, dropIds: [] });
  }, { nodes: nodesWithQuestion, lifecycle, message: recorded });
}

test('Mesh Channel fills the canvas and keeps messages with the selected mesh across reloads', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript(roomFixtures));
  await installRoomMock(page);
  await page.goto('/');
  const workspace = page.getByTestId('terminal-workspace');
  const grid = workspace.getByTestId('grid-scroll-viewport');
  const chat = workspace.getByRole('region', { name: 'Mesh Channel' });
  const viewSelector = page.getByTestId('view-selector');
  const sidebarMesh = (id: number) => page.locator('#mesh-item-name-' + id);
  await expect(grid).toBeVisible();
  await viewSelector.click();
  await page.getByTestId('view-selector-mode-chat').click();
  await expect(chat.getByRole('button', { name: 'Choose mesh' })).toBeVisible();
  await page.getByTestId('scope-picker-mesh-1').click();
  await expect(viewSelector).toHaveAttribute('aria-label', 'Channel · buildmesh');
  await expect(sidebarMesh(1)).toHaveAttribute('aria-current', 'true');
  await expect(grid).toHaveCount(0);
  expect(await chat.boundingBox()).toEqual(await workspace.boundingBox());
  const log = page.getByRole('log', { name: 'buildmesh messages' });
  await expect(log.getByText('fix-terminal-blank', { exact: true })).toBeVisible();
  await expect(log.getByText('diff-panel-refactor', { exact: true })).toBeVisible();
  await sidebarMesh(2).click();
  await expect(viewSelector).toHaveAttribute('aria-label', 'Channel · playground');
  await expect(page.getByRole('log').getByText('scratch', { exact: true }).first()).toBeVisible();
  await raiseQuestion(page);
  await expect(page.getByRole('log')).not.toContainText('Which parser');
  await sidebarMesh(1).click();
  const question = log.getByRole('article').filter({ hasText: 'Which parser should I use?' });
  await expect(question).toContainText('Which parser should I use?');
  await expect(question.getByRole('group', { name: 'Answers for diff-panel-refactor' }).getByRole('button'))
    .toHaveText(['Existing parser', 'New parser']);
  const input = page.getByRole('textbox', { name: 'Message', exact: true });

  await question.getByRole('button', { name: 'Reply to diff-panel-refactor' }).click();
  await expect(input).toHaveValue('@diff-panel-refactor ');
  await input.fill('@diff-panel-refactor Use the existing parser.');
  await expect(input).toHaveValue('@diff-panel-refactor Use the existing parser.');
  await input.press('Enter');
  await expect(log).toContainText('Use the existing parser.');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __handovers: { targetNodeId: number; text: string }[] }).__handovers))
    .toEqual([{ targetNodeId: 2, text: 'Use the existing parser.', meshId: 1 }]);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __companionCalls?: number }).__companionCalls ?? 0)).toBe(0);

  await input.fill('@');
  const menu = page.getByTestId('mesh-chat-mention-menu');
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('Companion');
  await expect(menu).toContainText('fix-terminal-blank');
  await expect(menu).toContainText('diff-panel-refactor');
  const menuBox = await menu.boundingBox();
  const formBox = await chat.locator('form').boundingBox();
  expect(menuBox).not.toBeNull();
  expect(formBox).not.toBeNull();
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(formBox!.y + 2);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(input).toHaveValue('@fix-terminal-blank ');
  await expect(menu).toHaveCount(0);
  await input.fill('');

  await input.fill('@fix-terminal-blank @diff-panel-refactor sync both');
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __handovers: { targetNodeId: number; text: string }[] }).__handovers.slice(-2)))
    .toEqual([
      { targetNodeId: 1, text: 'sync both', meshId: 1 },
      { targetNodeId: 2, text: 'sync both', meshId: 1 },
    ]);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __companionCalls?: number }).__companionCalls ?? 0)).toBe(0);

  await input.fill('@Companion look at the fleet');
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __companionCalls?: number }).__companionCalls ?? 0)).toBe(1);

  await input.fill('Spawn a node to review that parser.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __companionCalls?: number }).__companionCalls ?? 0)).toBe(2);
  await expect(log).toContainText('Parser work assigned.');
  await chat.screenshot({ path: testInfo.outputPath('mesh-chat.png') });
  await sidebarMesh(2).click();
  await page.reload();
  await expect(viewSelector).toHaveAttribute('aria-label', 'Channel · playground');
  await expect(page.getByRole('log', { name: 'playground messages' })).not.toContainText('parser');
  await sidebarMesh(1).click();
  await expect(log).toContainText('Parser work assigned.');
  await expect(log).toContainText('Use the existing parser.');
  await viewSelector.click();
  await page.getByTestId('view-selector-mode-mesh').click();
  await expect(viewSelector).toHaveAttribute('aria-label', 'Mesh Grid · buildmesh');
  await expect(grid).toBeVisible();
  await expect(chat).toHaveCount(0);
});

test('sending from Needs you or Pull requests keeps the sent message and reply in view', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript(roomFixtures));
  await installRoomMock(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Open the Channel for buildmesh', exact: true }).click();
  const chat = page.getByTestId('terminal-workspace').getByRole('region', { name: 'Mesh Channel' });
  const log = page.getByRole('log', { name: 'buildmesh messages' });
  const input = page.getByRole('textbox', { name: 'Message', exact: true });
  await raiseQuestion(page);
  await expect(log.getByText('Which parser should I use?')).toBeVisible();

  await chat.getByRole('tab', { name: /Needs you/ }).click();
  await expect(chat.getByRole('tab', { name: /Needs you/ })).toHaveAttribute('aria-selected', 'true');
  await log.getByRole('button', { name: 'Existing parser' }).click();
  await expect(input).toHaveValue('@diff-panel-refactor Existing parser');
  await input.press('Enter');
  await expect(chat.getByRole('tab', { name: 'diff-panel-refactor' })).toHaveAttribute('aria-selected', 'true');
  await expect(log.locator('article').filter({ hasText: 'to diff-panel-refactor' })).toContainText('Existing parser');
  await page.evaluate(() => window.__BUILDMESH_MOCK__.emit('mesh-room-message', {
    meshId: 1,
    dropped: [],
    message: { id: 'node-reply-1', at: Date.now(), author: 'diff-panel-refactor', nodeId: 2, kind: 'node', event: 'transcript', text: 'Node reply after answer' },
  }));
  await expect(log).toContainText('Node reply after answer');

  await chat.getByRole('tab', { name: 'Pull requests' }).click();
  await input.fill('Status check');
  await input.press('Enter');
  await expect(chat.getByRole('tab', { name: 'Companion' })).toHaveAttribute('aria-selected', 'true');
  await expect(log).toContainText('Status check');
  await expect(log).toContainText('Parser work assigned.');
});

test('clicking a node name in the Mesh Channel opens that node in Single view', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript(roomFixtures));
  await installRoomMock(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Open the Channel for buildmesh', exact: true }).click();
  const log = page.getByRole('log', { name: 'buildmesh messages' });
  const author = log.getByRole('button', { name: 'diff-panel-refactor', exact: true }).first();
  await expect(author).toBeVisible();

  await author.click();

  await expect(page.getByTestId('view-selector')).toHaveAttribute('aria-label', 'Single · diff-panel-refactor · buildmesh');
  await expect(page.locator('[data-node-card-id="2"]')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Mesh Channel' })).toHaveCount(0);
});

test('a delayed node rejection and a new transcript stay with their room', async ({ page }) => {
  await page.addInitScript(buildInitScript(roomFixtures));
  await installRoomMock(page, { delayMs: 500, failNodeId: 2, failTarget: 'diff-panel-refactor', failMessage: 'Node disconnected' });
  await page.goto('/');
  const openChat = page.getByRole('button', { name: 'Open the Channel for buildmesh', exact: true });
  await openChat.click();
  await expect(openChat).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('@diff-panel-refactor Keep this draft');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('#mesh-item-name-2').click();
  await page.locator('#mesh-item-name-1').click();
  await expect(page.getByRole('alert').filter({ hasText: 'Node disconnected' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('@diff-panel-refactor Keep this draft');
  await page.evaluate(async () => {
    const at = Date.now();
    await (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } })
      .__TAURI_INTERNALS__.invoke('mesh_room_post', { meshId: 1, replace: false, dropIds: [], message: {
        id: `transcript/2/${at}`, at, author: 'diff-panel-refactor', nodeId: 2, kind: 'node', event: 'transcript', text: 'Parser patch is ready.',
      } });
  });
  await expect(page.getByRole('log')).toContainText('Parser patch is ready.');
  await page.locator('#node-item-name-2').click();
  await expect(page.getByTestId('view-selector')).toHaveAttribute('aria-label', 'Mesh Grid · buildmesh');
  await expect(page.getByTestId('grid-scroll-viewport')).toBeVisible();
});

test('a project file diff opens over Chat and returns to the same conversation', async ({ page }) => {
  await page.addInitScript(buildInitScript({
    ...roomFixtures,
    get_git_status: { files: [{ path: 'parser.ts', status: 'modified', additions: 1, deletions: 0 }], total: 1, summary: { total: 1, added: 0, modified: 1, deleted: 0 } },
    diff_file_against_head: { files: [] },
    list_directory: { name: 'buildmesh', path: '/repo/buildmesh', is_dir: true, children: [] },
  }));
  await installRoomMock(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Open the Channel for buildmesh', exact: true }).click();
  const workspace = page.getByTestId('terminal-workspace');
  const input = workspace.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('Review the parser');

  await page.locator('#mesh-item-name-1').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Tools' }).hover();
  await page.getByRole('menuitem', { name: 'Project Files' }).click();
  const probe = page.getByRole('region', { name: 'Probe panel' });
  await probe.getByRole('button', { name: /parser\.ts/ }).click();
  const diff = workspace.getByRole('dialog', { name: 'Uncommitted changes vs HEAD' });
  await expect(diff).toBeVisible();
  await diff.getByRole('button', { name: 'Back to Chat' }).click();
  await expect(diff).toHaveCount(0);
  await expect(workspace.getByRole('log', { name: 'buildmesh messages' })).toBeVisible();
  await expect(input).toHaveValue('Review the parser');
});
