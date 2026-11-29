import { expect, test } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

test('mesh rooms keep named reports, questions, direct messages and Companion tasks together', async ({ page }, testInfo) => {
  await page.addInitScript(buildInitScript({
    ...defaultFixtures, get_mesh_health: null,
    companion_get_active_task: null,
    get_node_glance: { transcript: null },
  }, {
    handover_to_agent: ({ targetNodeId, text, meshId }) => {
      if (meshId !== 1 || targetNodeId !== 2 || text !== 'Use the existing parser.') throw new Error('Wrong delivery');
    },
    companion_execute_prompt: ({ prompt, meshId, roomContext }) => {
      if (meshId !== 1 || !roomContext.includes('Use the existing parser.')) throw new Error('Wrong room context');
      const questionText = 'Which parser should I use?\n- Existing parser\n- New parser';
      if (!JSON.parse(roomContext).some((message: { text: string }) => message.text === questionText)) throw new Error('Missing formatted choices');
      return { id: 'room-task', revision: 1, generation: 1, mesh_id: meshId, prompt, status: 'completed',
        steps: [], confirmation: null, response: 'Parser work assigned.', navigation: null, error: null };
    },
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Open mesh chat for buildmesh', exact: true }).click();
  const log = page.getByRole('log', { name: 'buildmesh messages' });
  await expect(log.getByText('fix-terminal-blank', { exact: true })).toBeVisible();
  await expect(log.getByText('diff-panel-refactor', { exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: 'Mesh channels' }).getByRole('button', { name: 'playground' }).click();
  await expect(page.getByRole('log').getByText('scratch', { exact: true }).first()).toBeVisible();
  await page.evaluate(() => window.__BUILDMESH_MOCK__.emit('agent-lifecycle', {
    session_id: 2, status: 'awaiting_input', kind: 'question_requested', timestamp: new Date().toISOString(),
    message: 'Which parser should I use?', request: { choices: ['Existing parser', 'New parser'] },
  }));
  await expect(page.getByRole('log')).not.toContainText('Which parser');
  await page.getByRole('navigation', { name: 'Mesh channels' }).getByRole('button', { name: 'buildmesh' }).click();
  const question = log.getByRole('article').filter({ hasText: 'Which parser should I use?' });
  await expect(question).toContainText(/Which parser should I use\?\n- Existing parser\n- New parser/);
  await question.getByRole('button', { name: 'Reply to diff-panel-refactor' }).click();
  const input = page.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('Use the existing parser.');
  await input.press('Enter');
  await expect(log).toContainText('Use the existing parser.');
  await page.getByLabel('Message recipient').selectOption('assistant');
  await input.fill('Spawn a node to review that parser.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(log).toContainText('Parser work assigned.');
  await page.getByRole('dialog', { name: 'Mesh chat' }).screenshot({ path: testInfo.outputPath('mesh-chat.png') });
  await page.reload();
  await page.getByRole('button', { name: 'Open mesh chat for buildmesh', exact: true }).click();
  await expect(log).toContainText('Parser work assigned.');
  await expect(log).toContainText('Use the existing parser.');
  await page.getByRole('navigation', { name: 'Mesh channels' }).getByRole('button', { name: 'playground' }).click();
  await expect(page.getByRole('log')).not.toContainText('parser');
});

test('a delayed node rejection and a new transcript stay with their room', async ({ page }) => {
  await page.addInitScript(buildInitScript({
    ...defaultFixtures, get_mesh_health: null, companion_get_active_task: null, get_node_glance: { transcript: null },
  }, {
    handover_to_agent: async () => {
      await new Promise(resolve => setTimeout(resolve, 500));
      throw new Error('Node disconnected');
    },
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Open mesh chat for buildmesh', exact: true }).click();
  const channels = page.getByRole('navigation', { name: 'Mesh channels' });
  await page.getByLabel('Message recipient').selectOption('2');
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Keep this draft');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await channels.getByRole('button', { name: 'playground' }).click();
  await channels.getByRole('button', { name: 'buildmesh' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Node disconnected' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('Keep this draft');
  await page.evaluate(() => window.__BUILDMESH_MOCK__.on('get_node_glance', {
    observed_at_ms: Date.now(), transcript: { message_after_prompt: true, last_message: 'Parser patch is ready.' },
  }));
  await expect(page.getByRole('log')).toContainText('Parser patch is ready.', { timeout: 20000 });
});
