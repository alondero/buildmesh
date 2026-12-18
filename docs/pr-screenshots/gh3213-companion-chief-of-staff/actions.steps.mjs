export default async function ({ page, mock }) {
  const responses = [];
  await page.evaluate(() => {
    window.__responses = [];
    window.__BUILDMESH_MOCK__.on('companion_respond_confirmation', args => { window.__responses.push(args); return null; });
  });
  await page.getByRole('button', { name: 'Open mesh chat for buildmesh' }).first().click();
  const log = page.getByRole('log').first();
  const proposal = log.getByTestId('chat-action-action/task-live/3');
  await proposal.waitFor({ state: 'visible', timeout: 10_000 });
  const states = await log.locator('[data-testid^="chat-action-"]').evaluateAll(cards => cards.map(card => card.dataset.state));
  const expected = ['partial', 'succeeded', 'cancelled', 'failed', 'awaiting'];
  if (JSON.stringify(states) !== JSON.stringify(expected)) throw new Error(`Card states ${JSON.stringify(states)}, expected ${JSON.stringify(expected)}`);
  await proposal.getByText('Retention snapshot test fails under load').waitFor({ state: 'visible', timeout: 5_000 });
  const confirm = proposal.getByRole('button', { name: 'Confirm: Create a GitHub issue in alondero/buildmesh' });
  await confirm.waitFor({ state: 'visible', timeout: 5_000 });
  if (await log.getByRole('button', { name: /^Confirm/ }).count() !== 1) throw new Error('Only the waiting proposal may offer Confirm');
  await log.getByRole('link', { name: 'Comment on issue #3213' }).waitFor({ state: 'visible', timeout: 5_000 });
  const overflow = await log.evaluate(element => element.scrollWidth - element.clientWidth);
  if (overflow > 0) throw new Error(`Chat overflows horizontally by ${overflow}px`);
  if (process.env.ACTION_CARD_DECIDE) {
    await confirm.click();
    await page.waitForFunction(() => window.__responses.length === 1, null, { timeout: 5_000 });
    responses.push(...await page.evaluate(() => window.__responses));
    const sent = responses[0];
    if (sent.taskId !== 'task-live' || sent.revision !== 5 || sent.approved !== true) throw new Error(`Unexpected decision ${JSON.stringify(sent)}`);
    await mock.emit('companion://step', { id: 'task-live', generation: 3, revision: 7, mesh_id: 1, status: 'running', steps: ['Running create github issue'], prompt: 'create an issue for the flaky retention test', confirmation: null, response: null, error: null, navigation: null });
    await mock.emit('mesh-room-message', { meshId: 1, dropped: [], message: {
      id: 'action/task-live/3', at: Date.now() - 10_000, author: 'Companion', kind: 'assistant', text: 'Done: Create a GitHub issue in alondero/buildmesh',
      action: { kind: 'create_issue', state: 'succeeded', taskId: 'task-live', summary: 'Create a GitHub issue in alondero/buildmesh',
        fields: [{ label: 'Title', value: 'Retention snapshot test fails under load' }],
        results: [{ label: 'Issue #3290: Retention snapshot test fails under load', url: 'https://github.com/alondero/buildmesh/issues/3290' }] },
    } });
    await log.getByRole('link', { name: 'Issue #3290: Retention snapshot test fails under load' }).waitFor({ state: 'visible', timeout: 5_000 });
    if (await log.getByRole('button', { name: /^Confirm/ }).count() !== 0) throw new Error('A settled card still offers Confirm');
  }
  await proposal.scrollIntoViewIfNeeded();
}
