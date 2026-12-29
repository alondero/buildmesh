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
  const rollup = { generatedAt: now, needsYou, stalled, working, finished: [], active, idle, relayUnread: 0 };

  const promoted = (seq, category, meshIndex, message, extra = {}) => ({
    seq, category, meshId: meshIndex + 1, sourceMessageId: message.id, ...extra,
    message: { ...message, id: `m/${meshIndex + 1}/${message.id}` },
  });
  const said = (seq, meshIndex, minutesAgo, text) => promoted(seq, 'progress', meshIndex, {
    id: `transcript/${100 + meshIndex}/${seq}`, at: now - minutesAgo * minute, author: work[meshIndex], nodeId: 100 + meshIndex, kind: 'node', event: 'transcript', text });
  const mergedPr = (seq, meshIndex, minutesAgo, number, title, known = true) => promoted(seq, 'pr_merged', meshIndex, {
    id: `pr-merged/${number}`, at: now - minutesAgo * minute, event: 'pr', text: `Pull request #${number} merged`,
    ...(known ? { author: work[meshIndex], nodeId: 100 + meshIndex, kind: 'node' } : { author: 'octocat', kind: 'system' }),
    pr: { number, url: `https://github.com/octo/${names[meshIndex]}/pull/${number}`, title, state: 'merged' } });
  const onGitHub = (seq, category, minutesAgo, number, title, extra = {}) => {
    const item = { number, url: `https://github.com/octo/${names[11]}/${category.startsWith('issue') ? 'issues' : 'pull'}/${number}`, title };
    return { seq, category, meshId: 12, ...(category.startsWith('issue') ? { issue: { ...item, ...extra } } : {}),
      message: { id: `github/12/${category}/${number}`, at: now - minutesAgo * minute, author: 'octocat', kind: 'system', text: title,
        ...(category.startsWith('pr') ? { event: 'pr', pr: { ...item, state: category === 'pr_opened' ? 'open' : 'closed', ...extra } } : {}) } };
  };
  const stream = [
    onGitHub(17, 'issue_opened', 8, 381, 'Webhook retries never back off'),
    onGitHub(18, 'issue_closed', 7, 355, 'Support IE11 checkout', { stateReason: 'not_planned' }),
    onGitHub(19, 'pr_opened', 6, 382, 'fix(payments): back off between webhook retries'),
    onGitHub(20, 'pr_closed', 5, 340, 'chore: try the new formatter'),
    mergedPr(1, 5, 95, 812, 'feat(auth): rotate signing keys'),
    mergedPr(11, 11, 94, 377, 'fix(payments): retry a webhook that timed out', false),
    mergedPr(12, 13, 92, 64, 'feat(cli): complete flags in fish'),
    promoted(2, 'needs_you', 7, { id: 'status/107/a/awaiting_input', at: now - 80 * minute, author: 'broken-links', nodeId: 107, kind: 'node', event: 'question',
      status: 'awaiting_input', text: 'Should I delete the redirect table or keep it?', choices: ['Delete it', 'Keep it'] }, { resolvedAt: now - 70 * minute }),
    promoted(3, 'circuit_outcome', 8, { id: 'circuit/5007/cancelled', at: now - 62 * minute, author: 'Circuits', kind: 'system', event: 'circuit',
      text: 'Implementation was cancelled: Token button variants',
      circuit: { runId: 5007, name: 'Implementation', state: 'cancelled', subject: 'Token button variants', lastStep: 'agent_review', durationMs: 38 * minute, nodeId: 108, nodeName: 'button-tokens' } }),
    promoted(13, 'circuit_outcome', 5, { id: 'circuit/5008/completed', at: now - 60 * minute, author: 'Circuits', kind: 'system', event: 'circuit',
      text: 'Agent review finished: feat(auth): rotate signing keys',
      circuit: { runId: 5008, name: 'Agent review', state: 'completed', subject: 'feat(auth): rotate signing keys', durationMs: 24 * minute, nodeId: 900, nodeName: 'gh806-rotate-signing-keys' } }),
    promoted(4, 'failed', 12, { id: 'status/112/b/error', at: now - 45 * minute, author: 'audit-log', nodeId: 112, kind: 'node', event: 'status',
      status: 'error', text: 'The session ended with an error' }),
    said(14, 3, 34, 'Found the bottleneck: in a fresh process the first 200 KB write takes 6 to 12 seconds, and later writes take 2 ms.\n\n- It is per process, not per file\n- `index.lock` is not involved\n\nBatching the writes so each worker pays it once.'),
    { seq: 5, category: 'directive', meshId: 14, message: { id: 'relay-directive/1', at: now - 30 * minute, author: 'You', kind: 'user',
      text: 'Rebase on main, then re-run the completion tests.', recipient: 'completions', recipientNodeId: 113 } },
    promoted(6, 'reply', 13, { id: 'transcript/113/c', at: now - 26 * minute, author: 'completions', nodeId: 113, kind: 'node', event: 'transcript',
      text: 'Rebased on `main`. The completion tests pass: 48 of 48.' }),
    promoted(7, 'needs_you', 0, { id: 'status/100/d/awaiting_input', at: now - 22 * minute, author: 'fix-login', nodeId: 100, kind: 'node', event: 'question',
      status: 'awaiting_input', text: needsYou[0].text, choices: needsYou[0].choices }),
    said(15, 5, 17, "I've spotted the issue: the old key is dropped before its last token expires. Keeping both keys until then, and adding a test for the overlap."),
    { seq: 8, category: 'companion', message: { id: 'prompt/task-7', at: now - 12 * minute, author: 'You', kind: 'user', recipient: 'Companion',
      text: 'Tell the two SDK nodes to pin the API version to 2026-11.' } },
    { seq: 9, category: 'action', message: { id: 'action/task-7/0', at: now - 11 * minute, author: 'Companion', kind: 'assistant',
      text: 'Send a message to 2 nodes',
      action: { kind: 'message_nodes', state: 'partial', taskId: 'task-7', summary: 'Send a message to 2 nodes',
        fields: [{ label: 'Recipients', value: 'sdk-js / esm-build, sdk-python / typing-stubs' }, { label: 'Message', value: 'Pin the API version to 2026-11.' }],
        results: [{ label: 'sdk-js / esm-build', nodeId: 114 }, { label: 'sdk-python / old-stubs', error: 'Skipped: this node no longer exists' }] } } },
    promoted(10, 'needs_you', 1, { id: 'status/101/e/awaiting_input', at: now - 9 * minute, author: 'nav-refactor', nodeId: 101, kind: 'node', event: 'question',
      status: 'awaiting_input', text: needsYou[1].text, choices: needsYou[1].choices }),
    said(16, 6, 4, 'All checks are green: 152 unit tests, lint and both builds. One macOS title bar test still expected the old five-button group, so I am fixing it and the browser test that referenced the removed controls, then re-running before I open the pull request.'),
  ];

  if (window.__relayBriefing) {
    const finish = (index, minutesAgo, text, status = 'ready') => ({ key: `finished/${100 + index}`, meshId: index + 1, meshName: meshes[index].name, nodeId: 100 + index,
      name: work[index], status, text, sinceMs: now - minutesAgo * minute });
    rollup.finished = [
      { ...finish(6, 4, stream.at(-1).message.text), messageId: stream.at(-1).message.id },
      finish(7, 41, 'All 212 broken links are fixed. 14 pointed at pages that no longer exist, so I removed them.\n\nThe pull request is open.'),
      finish(8, 60, 'Button tokens are ready. Do you want the old names kept as aliases?'),
      finish(12, 45, 'The session ended with an error', 'error'),
      finish(16, 9 * 24 * 60, 'The runner image is ready. Waiting for the new registry before I switch it over.'),
      finish(17, 30 * 60, 'The funnel query is documented.'),
    ];
    const stopped = new Set(rollup.finished.map(entry => entry.nodeId));
    rollup.working = working.filter(entry => !stopped.has(entry.nodeId)).slice(0, 4);
    for (const node of nodes) if (stopped.has(node.id)) node.status = node.id === 112 ? 'error' : 'ready';
    localStorage.setItem('buildmesh.relay.presence.v1', JSON.stringify({ lastInputAt: now - 85 * minute, briefing: null }));
  }

  const mock = window.__BUILDMESH_MOCK__;
  window.__relayCalls = [];
  const call = name => { window.__relayCalls.push(name); };
  window.__relaySends = [];
  mock.on('list_meshes', meshes);
  mock.on('list_agent_nodes', nodes);
  mock.on('get_mesh_health', null);
  mock.on('companion_get_active_task', null);
  mock.on('relay_stream', ({ after }) => { call('relay_stream'); return { messages: stream.filter(entry => entry.seq > (after ?? 0)), latestSeq: Math.max(...stream.map(entry => entry.seq)) }; });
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
    const sent = { seq: Math.max(...stream.map(entry => entry.seq)) + 1, category: 'directive', meshId: targets[0].meshId,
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

async function sourceBoxes(stream) {
  const row = stream.getByTestId('relay-row-m/6/transcript/105/15');
  const [node, mesh] = await Promise.all(['token-rotation', 'auth'].map(name => row.getByRole('button', { name, exact: true }).boundingBox()));
  return { node, mesh };
}

export default async function ({ page }) {
  const shot = process.env.RELAY_SHOT ?? 'dark';
  await page.setViewportSize({ width: 1440, height: 900 });
  if (shot.startsWith('briefing')) await page.addInitScript(() => { window.__relayBriefing = true; });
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

  if (shot.startsWith('briefing')) {
    if (shot === 'briefing-light') await setTheme(page, 'light');
    const briefing = page.getByRole('region', { name: 'While you were away' });
    for (const name of ['3 finished', '1 stopped with an error', '4 still going']) await briefing.getByRole('region', { name }).waitFor();
    await briefing.getByRole('button', { name: '2 older nodes, nothing new' }).waitFor();
    const line = await page.getByTestId('relay-left').boundingBox();
    const box = await page.getByTestId('relay-stream').boundingBox();
    assert.ok(line.y >= box.y - 1 && line.y < box.y + 60, `the timeline opens where the person left: ${line.y} against ${box.y}`);
    assert.ok(box.height > 150, `the timeline stays usable under the briefing: ${box.height}`);
    assert.equal(await page.getByRole('log', { name: 'Relay messages' }).locator('[data-category]').count(), 20, 'no timeline row is collapsed');
    if (shot === 'briefing-narrow') await page.setViewportSize({ width: 900, height: 900 });
    assert.equal(await desk.evaluate(element => element.scrollWidth - element.clientWidth), 0, 'nothing scrolls sideways');
    console.log(`PASS: Relay (${shot}) - briefing after 85 minutes away`);
    return;
  }

  assert.equal(await page.getByTestId('relay-rollup').count(), 0, 'Relay has no Mesh list of its own');
  await page.locator('#mesh-item-name-1').waitFor();
  const attention = page.getByTestId('relay-attention');
  await attention.getByTestId('rollup-card-needs-you/100').getByRole('button', { name: 'fix-login', exact: true }).waitFor();
  assert.equal(await attention.getByRole('list', { name: 'Needs You' }).getByRole('listitem').count(), 3);
  assert.equal(await attention.getByRole('list', { name: 'Stalled or at risk' }).getByRole('listitem').count(), 2);
  const stream = page.getByRole('log', { name: 'Relay messages' });
  const rows = stream.locator('[data-category]');
  assert.equal(await rows.count(), 20);
  assert.equal(await page.getByText(/merged in the last 24 hours/).count(), 0, 'merges are listed once, in the timeline');
  assert.equal(await stream.getByText(/no turn, transcript or status change/).count(), 0, 'a stalled node is not a timeline row');
  assert.doesNotMatch(await desk.innerText(), /500[78]/, 'no run number is on screen');
  assert.equal(await stream.locator('[data-icon="waiting"]').count(), 2, 'only open questions carry the waiting glyph');
  const settled = stream.getByTestId('relay-row-m/8/status/107/a/awaiting_input');
  assert.equal(await settled.getAttribute('data-resolved'), 'true');
  assert.match(await stream.getByTestId('relay-row-m/9/circuit/5007/cancelled').innerText(),
    /Implementation was cancelled · Token button variants · stopped at agent review · ran 38 min/);
  assert.match(await stream.getByTestId('relay-row-m/6/transcript/105/15').innerText(), /I've spotted the issue/);
  const clipped = await stream.locator('[data-category] button > span').evaluateAll(names => names.filter(name => name.scrollWidth > name.clientWidth).map(name => name.textContent));
  assert.deepEqual(clipped, [], 'Mesh and node names are shown whole');
  assert.equal(await desk.evaluate(element => element.scrollHeight - element.clientHeight), 0, 'only the timeline scrolls, not the whole desk');
  const wide = await sourceBoxes(stream);
  assert.ok(wide.mesh.y >= wide.node.y + wide.node.height, 'the Mesh is below the node name when Relay is wide');
  const pinned = await desk.locator('div.overflow-y-auto').first().boundingBox();
  const timeline = await page.getByTestId('relay-stream').boundingBox();
  assert.ok(timeline.height > pinned.height * 1.5, `the timeline has most of the column: ${timeline.height} against ${pinned.height}`);

  const work = page.getByRole('button', { name: /16 working/ });
  assert.equal(await work.getAttribute('aria-expanded'), 'false');
  await work.click();
  const working = desk.getByRole('list', { name: 'Working now' });
  assert.equal(await working.locator(':scope > li').count(), 16);
  assert.match(await working.getByTestId('relay-work-node/105').innerText(), /I've spotted the issue/, 'a working node shows its last update');
  if (shot === 'working') {
    console.log('PASS: Relay lists 16 working items with their last update');
    return;
  }
  await work.click();

  await page.getByRole('button', { name: 'Open inspector' }).click();
  await page.getByRole('region', { name: 'Probe panel' }).waitFor();
  await desk.waitFor();
  await page.getByRole('button', { name: 'Close inspector' }).click();
  await stream.getByTestId('chat-action-action/task-7/0').getByText('Failed: Skipped: this node no longer exists').waitFor();

  const calls = await page.evaluate(() => window.__relayCalls);
  assert.equal(calls.filter(name => name === 'mesh_room_list').length, 0, 'no Channel is fetched to show the fleet');
  assert.equal(calls.filter(name => name === 'relay_digest').length, 0, 'Relay builds no digest');
  assert.equal(calls.filter(name => name === 'relay_send' || name === 'companion_execute_prompt').length, 0, 'showing the fleet starts no Companion task');
  assert.ok(calls.filter(name => name === 'relay_rollup').length <= 3, `the rollup is a fixed handful of requests, not one per Mesh: ${JSON.stringify(calls)}`);

  if (shot === 'narrow') {
    await page.setViewportSize({ width: 900, height: 900 });
    const overflow = await page.getByTestId('relay-stream').evaluate(element => element.scrollWidth - element.clientWidth);
    assert.ok(overflow <= 0, `the timeline does not scroll sideways: ${overflow}`);
    const narrow = await sourceBoxes(stream);
    assert.ok(narrow.mesh.x >= narrow.node.x + narrow.node.width && Math.abs(narrow.mesh.y - narrow.node.y) < 4, 'the Mesh is beside the node name when Relay is narrow');
  }
  const replyRow = stream.getByTestId('relay-row-m/6/transcript/105/15');
  const reply = replyRow.getByRole('button', { name: 'Reply to token-rotation' });
  await page.mouse.move(0, 0);
  assert.equal(await reply.evaluate(element => getComputedStyle(element).opacity), '0', 'Reply is not drawn at rest');
  await replyRow.hover();
  assert.equal(await reply.evaluate(element => getComputedStyle(element).opacity), '1', 'hovering a row shows its Reply');
  if (['dark', 'light', 'narrow'].includes(shot)) {
    await reply.click();
    const box = page.getByRole('textbox', { name: 'Message Relay' });
    assert.equal(await box.inputValue(), '@auth/token-rotation ');
    assert.ok(await box.evaluate(element => element === document.activeElement), 'Reply moves the focus to the message box');
    await replyRow.hover();
    console.log(`PASS: Relay (${shot}) - Needs You, Stalled, working count, one timeline of 20 events, Probe`);
    return;
  }

  const kind = name => page.getByTestId(`relay-kind-${name}`);
  await kind('merged').click();
  assert.equal(await rows.count(), 3);
  await kind('updates').click();
  assert.equal(await rows.count(), 7, 'event types add up');
  await kind('merged').click();
  await kind('updates').click();
  await kind('github').click();
  assert.equal(await rows.count(), 7, 'GitHub shows merges with the issues and pull requests opened and closed');
  assert.equal(await stream.getByTitle('Open issue #381 on GitHub').getAttribute('href'), 'https://github.com/octo/payments/issues/381');
  if (shot === 'github') {
    console.log('PASS: Relay narrows to GitHub activity');
    return;
  }
  await kind('github').click();
  await kind('merged').click();
  await kind('updates').click();
  if (shot === 'filtered') {
    console.log('PASS: Relay narrows to merges and updates');
    return;
  }
  await kind('all').click();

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
  assert.equal(await rows.count(), 3, 'the timeline narrows to one Mesh');
  await page.getByRole('combobox', { name: 'Show one Mesh' }).selectOption({ label: 'All Meshes' });

  await attention.getByTestId('rollup-card-stalled/103').getByRole('button', { name: 'index-rebuild', exact: true }).click();
  await page.getByTestId('back-to-relay').click();
  await desk.waitFor();

  await composer.fill('/channel @web');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByRole('region', { name: 'Mesh Channel' }).waitFor();
  assert.equal(await relayToggle.getAttribute('aria-pressed'), 'false');
  await page.getByTestId('back-to-relay').click();
  await desk.waitFor();
  assert.equal(await composer.inputValue(), '', 'the sent command is not left in the composer');

  await page.evaluate(() => {
    const at = Date.now();
    ['progress', 'needs_you', 'progress'].forEach((category, index) => window.__BUILDMESH_MOCK__.emit('relay-message', { message: {
      seq: 22 + index, category, meshId: 1,
      message: { id: `rail-${index}`, at: at + index, author: 'fix-login', nodeId: 100, kind: 'node', text: `Rail ${index}`,
        event: category === 'needs_you' ? 'question' : 'transcript' },
    } }));
  });
  await stream.getByTestId('relay-row-rail-2').waitFor();
  const rails = await stream.locator('[data-testid^="relay-row-rail-"] [data-testid="relay-rail"]').evaluateAll(found => found.map(rail => {
    const { top, bottom } = rail.getBoundingClientRect();
    return { top, bottom };
  }));
  assert.equal(rails.length, 3);
  for (const [index, rail] of rails.slice(1).entries()) {
    assert.ok(Math.abs(rail.top - rails[index].bottom) < 1, `the rail is unbroken through a question from the same node: ${JSON.stringify(rails)}`);
  }
  console.log('PASS: Relay — draft and send to a node, narrow to one Mesh, dive into a Channel and back');
}
