import assert from 'node:assert/strict';

function scenario() {
  const now = Date.now();
  const minute = 60_000;
  const meshDefaults = {
    layout: 'grid', created_at: '1970-01-01T00:00:00Z', build_command: null, run_command: null, model: null, effort: null,
    use_worktree: true, worktree_mode: 'perNode', default_provider: null, base_ref: 'origin/main', scratchpad: '', sandbox: false,
    pre_spawn_pool_size: 0, root_build_command: null, root_run_command: null, circuit_run_capacity: 2, worktree_directory: null,
    custom_commands: [],
  };
  const nodeDefaults = {
    env: 'windows', provider: 'anthropic', cli_session_id: null, worktree_name: null, use_worktree: true, source_issue: null,
    source_pr: null, head_repo_owner: null, head_repo_clone_url: null, source_pr_pinned_sha: null, is_pinned: false,
    signal_health: null, worktree_path: null, created_at: '1970-01-01T00:00:00Z', branch: 'origin/main',
  };
  const colors = ['#6366f1', '#10b981', '#f59e0b', '#ec4899', '#06b6d4'];
  const names = ['api', 'web', 'billing', 'search', 'ingest', 'auth', 'mobile', 'docs-site', 'design-system', 'data-pipeline', 'notifications',
    'payments', 'admin', 'cli', 'sdk-js', 'sdk-python', 'infra', 'analytics'];
  const meshes = Array.from({ length: 50 }, (_, index) => ({
    ...meshDefaults, id: index + 1, position: index, color: colors[index % colors.length],
    name: names[index] ?? `service-${String(index + 1).padStart(2, '0')}`, path: `/home/user/${names[index] ?? `service-${index + 1}`}`,
  }));
  const work = ['fix-login', 'nav-refactor', 'invoice-rounding', 'index-rebuild', 'retry-backoff', 'token-rotation', 'offline-sync', 'broken-links',
    'button-tokens', 'dedupe-stage', 'digest-email', 'webhook-retry', 'audit-log', 'completions', 'esm-build', 'typing-stubs', 'runner-image', 'funnel-query'];
  const statusOf = index => index < 3 ? 'awaiting_input' : 'running';
  const nodes = work.map((name, index) => ({
    ...nodeDefaults, id: 100 + index, mesh_id: index + 1, name, path: meshes[index].path, status: statusOf(index), position: 0,
  }));
  const label = index => ({ meshId: index + 1, meshName: meshes[index].name, nodeId: 100 + index, nodeName: work[index] });
  const needsYou = [
    { key: 'needs-you/100', ...label(0), signal: 'question', sinceMs: now - 22 * minute,
      text: 'The session cookie is set in two places. Which one should own expiry?',
      choices: ['Keep it in the gateway', 'Move it to the auth service'] },
    { key: 'needs-you/101', ...label(1), signal: 'permission', sinceMs: now - 9 * minute, text: 'Allow `npm install` in web?', choices: ['Allow', 'Deny'] },
    { key: 'needs-you/102', ...label(2), signal: 'input', sinceMs: now - 3 * minute, text: 'Waiting for your reply' },
  ];
  const stalled = [
    { key: 'stalled/103', ...label(3), signal: 'quiet', sinceMs: now - 31 * minute, text: 'Running with no turn, transcript or status change for 31 min' },
    { key: 'stalled/104', ...label(4), signal: 'error_loop', sinceMs: now - 6 * minute, text: '3 errors in a row' },
  ];
  const active = work.map((name, index) => ({
    meshId: index + 1, name: meshes[index].name, unread: index % 5 === 1 ? 4 : 0,
    nodes: [{ nodeId: 100 + index, name, status: statusOf(index) }],
  }));
  const idle = meshes.slice(18).map(mesh => ({ meshId: mesh.id, name: mesh.name, nodes: [], unread: 0 }));
  const tasks = ['Rebuilding the search index in batches', 'Adding jitter to the retry backoff', 'Rotating the signing keys'];
  const working = [
    { key: 'run/52', kind: 'circuit_run', meshId: 10, meshName: meshes[9].name, runId: 52, name: 'Implementation', status: 'running',
      text: 'Dedupe late events in the join stage, at step agent review', sinceMs: now - 47 * minute },
    ...work.slice(3).map((name, offset) => ({
      key: `node/${103 + offset}`, kind: 'node', meshId: offset + 4, meshName: meshes[offset + 3].name, nodeId: 103 + offset, name,
      status: 'running', text: tasks[offset] ?? '', sinceMs: now - (4 + offset * 3) * minute,
    })),
  ];
  const rollup = { generatedAt: now, needsYou, stalled, working, active, idle, relayUnread: 0 };

  const promoted = (seq, category, meshIndex, message, extra = {}) => ({
    seq, category, meshId: meshIndex + 1, sourceMessageId: message.id, ...extra,
    message: { ...message, id: `m/${meshIndex + 1}/${message.id}` },
  });
  const stream = [
    promoted(1, 'pr_merged', 5, { id: 'pr-merged/812', at: now - 95 * minute, author: 'token-rotation', nodeId: 105, kind: 'node', event: 'pr',
      text: 'Pull request #812 merged', pr: { number: 812, url: 'https://github.com/octo/auth/pull/812', title: 'feat(auth): rotate signing keys', state: 'merged' } }),
    promoted(2, 'needs_you', 7, { id: 'status/107/a/awaiting_input', at: now - 80 * minute, author: 'broken-links', nodeId: 107, kind: 'node', event: 'question',
      status: 'awaiting_input', text: 'Should I delete the redirect table or keep it?', choices: ['Delete it', 'Keep it'] }, { resolvedAt: now - 70 * minute }),
    promoted(3, 'circuit_outcome', 9, { id: 'circuit/41/completed', at: now - 60 * minute, author: 'Circuits', kind: 'system', event: 'circuit',
      text: 'Circuit run #41 cancelled: Implementation — Token button variants',
      circuit: { runId: 41, name: 'Implementation', state: 'cancelled', subject: 'Token button variants', lastStep: 'agent_review', durationMs: 38 * minute } }),
    promoted(4, 'failed', 12, { id: 'status/112/b/error', at: now - 45 * minute, author: 'audit-log', nodeId: 112, kind: 'node', event: 'status',
      status: 'error', text: 'Error' }),
    { seq: 5, category: 'directive', meshId: 14, message: { id: 'relay-directive/1', at: now - 30 * minute, author: 'You', kind: 'user',
      text: 'Rebase on main, then re-run the completion tests.', recipient: 'completions', recipientNodeId: 113 } },
    promoted(6, 'reply', 13, { id: 'transcript/113/c', at: now - 26 * minute, author: 'completions', nodeId: 113, kind: 'node', event: 'transcript',
      text: 'Rebased on `main`. The completion tests pass: 48 of 48.' }),
    promoted(7, 'needs_you', 0, { id: 'status/100/d/awaiting_input', at: now - 22 * minute, author: 'fix-login', nodeId: 100, kind: 'node', event: 'question',
      status: 'awaiting_input', text: needsYou[0].text, choices: needsYou[0].choices }),
    { seq: 8, category: 'companion', message: { id: 'prompt/task-7', at: now - 12 * minute, author: 'You', kind: 'user', recipient: 'Companion',
      text: 'Tell the two SDK nodes to pin the API version to 2026-11.' } },
    { seq: 9, category: 'action', message: { id: 'action/task-7/0', at: now - 11 * minute, author: 'Companion', kind: 'assistant',
      text: 'Send a message to 2 nodes',
      action: { kind: 'message_nodes', state: 'partial', taskId: 'task-7', summary: 'Send a message to 2 nodes',
        fields: [{ label: 'Recipients', value: 'sdk-js / esm-build, sdk-python / typing-stubs' }, { label: 'Message', value: 'Pin the API version to 2026-11.' }],
        results: [{ label: 'sdk-js / esm-build', nodeId: 114 }, { label: 'sdk-python / old-stubs', error: 'Skipped: this node no longer exists' }] } } },
    promoted(10, 'needs_you', 1, { id: 'status/101/e/awaiting_input', at: now - 9 * minute, author: 'nav-refactor', nodeId: 101, kind: 'node', event: 'question',
      status: 'awaiting_input', text: needsYou[1].text, choices: needsYou[1].choices }),
  ];

  const mock = window.__BUILDMESH_MOCK__;
  window.__relayCalls = [];
  const call = name => { window.__relayCalls.push(name); };
  window.__relaySends = [];
  mock.on('list_meshes', meshes);
  mock.on('list_agent_nodes', nodes);
  mock.on('get_mesh_health', null);
  mock.on('companion_get_active_task', null);
  mock.on('relay_stream', ({ after }) => { call('relay_stream'); return { messages: stream.filter(entry => entry.seq > (after ?? 0)), latestSeq: stream.at(-1).seq }; });
  mock.on('relay_rollup', () => { call('relay_rollup'); return rollup; });
  mock.on('relay_unread', () => { call('relay_unread'); return { relay: 0, meshes: active.filter(m => m.unread > 0).map(m => ({ meshId: m.meshId, unread: m.unread, readAt: now - 60 * minute })) }; });
  mock.on('relay_mark_read', null);
  mock.on('mesh_room_list', () => { call('mesh_room_list'); return []; });
  mock.on('relay_digest', ({ meshId }) => {
    call('relay_digest');
    return { meshId, sinceMs: now - 24 * 60 * minute, untilMs: now, turns: 6, updates: 2, opened: [], questions: [], finished: [], failed: [],
      merged: [{ node: 'nav-refactor', nodeId: 101, text: '#231 Split the nav into routes', url: 'https://github.com/octo/web/pull/231', at: now - 5 * 60 * minute }],
      circuitsCompleted: 1, circuitsFailed: 0, circuitsCancelled: 0 };
  });
  mock.on('companion_execute_prompt', () => { call('companion_execute_prompt'); return null; });
  mock.on('relay_send', ({ text, targets }) => {
    call('relay_send');
    window.__relaySends.push({ text, targets });
    const sent = { seq: stream.at(-1).seq + 1, category: 'directive', meshId: targets[0].meshId,
      message: { id: `relay-directive/${Date.now()}`, at: Date.now(), author: 'You', kind: 'user', text, recipient: 'fix-login', recipientNodeId: 100 } };
    stream.push(sent);
    mock.emit('relay-message', { message: sent });
    return { failures: [] };
  });
}

async function setTheme(page, theme) {
  await page.evaluate(name => {
    if (name === 'light') document.documentElement.setAttribute('data-theme', 'light');
    else document.documentElement.removeAttribute('data-theme');
  }, theme);
}

export default async function ({ page }) {
  const shot = process.env.RELAY_SHOT ?? 'dark';
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(scenario);
  await page.reload({ waitUntil: 'domcontentloaded' });

  const relayToggle = page.getByRole('button', { name: 'Relay, 3 nodes need you' });
  await relayToggle.waitFor();
  assert.equal(await page.getByTestId('shell-mode-needs-you').innerText(), '3');
  assert.equal(await page.getByRole('region', { name: 'Relay', exact: true }).count(), 0, 'a first run starts in Workspace');

  await page.keyboard.press('Control+Alt+R');
  const desk = page.getByRole('region', { name: 'Relay', exact: true });
  await desk.waitFor();
  assert.equal(await relayToggle.getAttribute('aria-pressed'), 'true');
  if (shot === 'light') await setTheme(page, 'light');

  assert.equal(await page.getByTestId('relay-rollup').count(), 0, 'Relay has no Mesh list of its own');
  await page.locator('#mesh-item-name-1').waitFor();
  const attention = page.getByTestId('relay-attention');
  await attention.getByTestId('rollup-card-needs-you/100').getByText('api / fix-login').waitFor();
  assert.equal(await attention.getByRole('list', { name: 'Needs You' }).getByRole('listitem').count(), 3);
  assert.equal(await attention.getByRole('list', { name: 'Stalled or at risk' }).getByRole('listitem').count(), 2);
  const overview = page.getByTestId('relay-overview');
  assert.equal(await overview.getByRole('list', { name: 'Working now' }).locator(':scope > li').count(), 16);
  assert.match(await overview.getByTestId('relay-work-run/52').innerText(), /data-pipeline \/ Implementation[\s\S]*Dedupe late events in the join stage, at step agent review[\s\S]*for 47 min/);
  assert.equal(await overview.getByRole('list', { name: 'Features merged in the last 24 hours' }).locator(':scope > li').count(), 1);
  assert.equal(await overview.getByTestId('relay-overview-summary').innerText(), '16 working · 1 merged');

  const stream = page.getByRole('log', { name: 'Relay messages' });
  await stream.getByTestId('relay-row-m/1/status/100/d/awaiting_input').waitFor();
  assert.equal(await stream.locator(':scope > li').count(), 10);
  assert.equal(await stream.getByText(/no turn, transcript or status change/).count(), 0, 'a stalled node is not a stream row');
  const settled = stream.getByTestId('relay-row-m/8/status/107/a/awaiting_input');
  assert.equal(await settled.getAttribute('data-resolved'), 'true');
  assert.equal(await settled.getByRole('button', { name: 'Delete it' }).count(), 0, 'an answered question offers no live answers');
  await stream.getByTestId('chat-pr-merged-812').getByText('Merged', { exact: true }).waitFor();
  assert.match(await stream.getByTestId('relay-row-m/10/circuit/41/completed').innerText(),
    /Run #41 cancelled · Implementation · Token button variants · stopped at agent review · ran 38 min/);

  await page.getByRole('button', { name: 'Open inspector' }).click();
  await page.getByRole('region', { name: 'Probe panel' }).waitFor();
  await desk.waitFor();
  await page.getByRole('button', { name: 'Close inspector' }).click();
  await stream.getByTestId('chat-action-action/task-7/0').getByText('Failed: Skipped: this node no longer exists').waitFor();

  const calls = await page.evaluate(() => window.__relayCalls);
  assert.equal(calls.filter(name => name === 'mesh_room_list').length, 0, 'no Channel is fetched to show the fleet');
  assert.equal(calls.filter(name => name === 'relay_digest').length, 0, 'the overview builds no digest');
  assert.equal(calls.filter(name => name === 'relay_send' || name === 'companion_execute_prompt').length, 0, 'showing the fleet starts no Companion task');
  assert.ok(calls.filter(name => name === 'relay_rollup').length <= 3, `the rollup is a fixed handful of requests, not one per Mesh: ${JSON.stringify(calls)}`);

  if (shot === 'dark' || shot === 'light') {
    console.log(`PASS: Relay (${shot}) — Mesh sidebar, Needs You, Stalled, overview of 16 working items, Channel rows, Probe`);
    return;
  }

  const composer = page.getByRole('textbox', { name: 'Message Relay' });
  await attention.getByTestId('rollup-card-needs-you/100').getByRole('button', { name: 'Move it to the auth service' }).click();
  assert.equal(await composer.inputValue(), '@api/fix-login Move it to the auth service');
  assert.equal(await page.getByTestId('relay-composer-hint').innerText(), 'Sends directly to api / fix-login');
  assert.deepEqual(await page.evaluate(() => window.__relaySends), [], 'choosing an answer drafts it instead of sending');
  if (shot === 'draft') {
    console.log('PASS: Relay drafts an offered answer and names its destination');
    return;
  }

  await page.getByRole('button', { name: 'Send' }).click();
  await page.waitForFunction(() => window.__relaySends.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__relaySends),
    [{ text: 'Move it to the auth service', targets: [{ kind: 'node', meshId: 1, nodeId: 100 }] }]);
  await stream.locator('[data-category="directive"]').filter({ hasText: 'Move it to the auth service' }).waitFor();

  await page.getByRole('combobox', { name: 'Show one Mesh' }).selectOption({ label: 'auth' });
  assert.equal(await stream.locator(':scope > li').count(), 1, 'the stream narrows to one Mesh');
  await page.getByRole('combobox', { name: 'Show one Mesh' }).selectOption({ label: 'All Meshes' });

  await composer.fill('/channel @web');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByRole('region', { name: 'Mesh Channel' }).waitFor();
  assert.equal(await relayToggle.getAttribute('aria-pressed'), 'false');
  await page.getByTestId('back-to-relay').click();
  await desk.waitFor();
  assert.equal(await composer.inputValue(), '', 'the sent command is not left in the composer');
  console.log('PASS: Relay — draft and send to a node, narrow to one Mesh, dive into a Channel and back');
}
