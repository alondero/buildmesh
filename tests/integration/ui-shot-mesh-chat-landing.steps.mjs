import assert from 'node:assert/strict';

function scenario() {
  const now = Date.now();
  const minute = 60_000;
  const hour = 60 * minute;
  const iso = at => new Date(at).toISOString();
  const nodeDefaults = {
    env: 'windows', provider: 'anthropic', cli_session_id: null, worktree_name: null, use_worktree: true, source_issue: null,
    source_pr: null, head_repo_owner: null, head_repo_clone_url: null, source_pr_pinned_sha: null, is_pinned: false,
    signal_health: null, worktree_path: null, created_at: '1970-01-01T00:00:00Z', mesh_id: 1, path: '/home/user/buildmesh', branch: 'origin/main',
  };
  const question = {
    session_id: 2, provider: 'anthropic', kind: 'question_requested', status: 'awaiting_input', provider_event: null,
    provider_session_id: null, completion_reason: null, transcript_path: null, timestamp: iso(now - 22 * minute), signal_health: 'ok',
    semantic_turn: null, message: 'The diff parser has two call sites. Which one should own hunk splitting?',
    request: { choices: ['Keep it in `src/diff/parser.rs`', 'Move it to the renderer', 'Split it into a shared module'] },
  };
  const nodes = [
    { ...nodeDefaults, id: 1, name: 'fix-terminal-blank', status: 'running', position: 0 },
    { ...nodeDefaults, id: 2, name: 'diff-panel-refactor', status: 'awaiting_input', position: 1, lifecycle: question },
    { ...nodeDefaults, id: 4, name: 'probe-scroll-audit', status: 'running', position: 2 },
    { ...nodeDefaults, id: 5, name: 'release-notes-1.9', status: 'completed', position: 3 },
    { ...nodeDefaults, id: 6, name: 'flaky-pty-test', status: 'error', position: 4 },
    { ...nodeDefaults, id: 7, name: 'wsl-path-cleanup', status: 'idle', position: 5 },
    { ...nodeDefaults, id: 3, mesh_id: 2, name: 'scratch', path: '/home/user/playground', status: 'idle', position: 0 },
  ];
  const repo = 'https://github.com/alondero/buildmesh';
  const openPrs = {
    1: { number: 3214, title: 'fix(terminal): repaint after a WebGL context loss', draft: false },
    4: { number: 3217, title: 'test(probe): pin the 240px scroll surface', draft: true },
  };
  const merged = [
    { number: 3213, title: 'docs(release): notes for 1.9.0', author: 'alondero', ago: 35 * minute, today: true },
    { number: 3211, title: 'fix(wsl): convert paths through to_host_path in the file tree', author: 'alondero', ago: 80 * minute, today: true },
    { number: 3209, title: 'test(frontend): stop the spawn-configuration effort test stacking timed waits', author: 'alondero', ago: 2 * hour, today: true },
    { number: 3208, title: 'chore(rust): restore strict clippy baseline', author: 'alondero', ago: 2.6 * hour, today: true },
    { number: 3190, title: 'feat(circuits): queue reorder', author: 'alondero', ago: 30 * hour },
  ];
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const pull = pr => ({
    number: pr.number, title: pr.title, body: '', url: `${repo}/pull/${pr.number}`, state: 'closed', draft: false,
    head_ref: `claude/pr-${pr.number}`, head_repo_owner: 'alondero', head_repo_clone_url: '', head_sha: '', author: pr.author,
    mergeable: null, mergeable_state: 'unknown', checks_state: null, review_decision: null,
    ...(pr.ago === undefined ? {} : { merged_at: iso(pr.today ? Math.max(startOfToday + 1, now - pr.ago) : now - pr.ago) }),
  });
  const run = (id, state, ago) => ({
    run: { id, circuit_id: 101, mesh_id: 1, source_agent_node_id: null, attention_dismissed_at: null, trigger_identity: `issue:${id}`,
      state, context_json: '{}', created_at: iso(now - ago - 10 * minute), updated_at: iso(now - ago) },
    steps: [],
  });
  const circuit = { id: 101, mesh_id: 1, name: 'Issue to pull request', description: '', enabled: true, is_preset: false,
    graph_json: '{"nodes":[],"edges":[]}', created_at: iso(now - 90 * 24 * hour), updated_at: iso(now - 90 * 24 * hour) };
  const transcripts = {
    1: 'The blank terminal is a lost WebGL context, not a PTY problem. I now repaint on `webglcontextrestored` in `src/components/Terminal/TerminalManager.ts` and added a regression test.\n\n- Root cause: see #3141\n- Evidence: ![before and after](https://raw.githubusercontent.com/alondero/buildmesh/main/docs/assets/terminal-repaint.png)\n\nNext I am checking the same path on WSL.',
    4: 'Audited every Probe tab at 240px. Two tabs double-scroll: **Token Use** and **Machine Load**. Details in `docs/development/probe-ui-checklist.md`.',
  };
  const history = [
    { id: 'status/1/seed-a/running', at: now - 5 * hour, author: 'fix-terminal-blank', nodeId: 1, kind: 'node', event: 'status', status: 'running', text: 'Running' },
    { id: 'seed-user-1', at: now - 4.6 * hour, author: 'You', kind: 'user', recipient: 'fix-terminal-blank', recipientNodeId: 1, text: 'Check whether the blank terminal is the WebGL context being dropped before you touch the PTY.' },
    { id: 'transcript/1/seed-b', at: now - 4.5 * hour, author: 'fix-terminal-blank', nodeId: 1, kind: 'node', event: 'transcript', text: 'On it. I can reproduce the blank terminal by forcing `WEBGL_lose_context`.' },
    { id: 'transcript/1/seed-b2', at: now - 4.48 * hour, author: 'fix-terminal-blank', nodeId: 1, kind: 'node', event: 'transcript', text: 'Confirmed: the PTY keeps streaming while the canvas stays blank.' },
    { id: 'prompt/seed-task', at: now - 4 * hour, author: 'You', kind: 'user', recipient: 'Companion', text: 'How are the six agents getting on?' },
    { id: 'companion/seed-task/1', at: now - 4 * hour + 20_000, author: 'Companion', kind: 'assistant',
      text: 'Four of six are making progress and nothing is waiting on you.\n\n- [fix-terminal-blank](buildmesh://node/1) has reproduced the bug\n- [release-notes-1.9](buildmesh://node/5) is drafting and expects a pull request within the hour\n- [flaky-pty-test](buildmesh://node/6) has failed twice on the same assertion; I would file an issue for it' },
    { id: 'pr/5/3213', at: now - 3.4 * hour, author: 'release-notes-1.9', nodeId: 5, kind: 'node', event: 'pr',
      pr: { number: 3213, url: `${repo}/pull/3213`, title: 'docs(release): notes for 1.9.0', state: 'open' }, text: 'Pull request #3213 is open: docs(release): notes for 1.9.0' },
    { id: 'pr/7/3211', at: now - 3.3 * hour, author: 'wsl-path-cleanup', nodeId: 7, kind: 'node', event: 'pr',
      pr: { number: 3211, url: `${repo}/pull/3211`, title: 'fix(wsl): convert paths through to_host_path in the file tree', state: 'open' }, text: 'Pull request #3211 is open' },
    { id: 'status/5/seed-c/completed', at: now - 50 * minute, author: 'release-notes-1.9', nodeId: 5, kind: 'node', event: 'status', status: 'completed', text: 'PR opened' },
    { id: 'status/6/seed-d/error', at: now - 40 * minute, author: 'flaky-pty-test', nodeId: 6, kind: 'node', event: 'status', status: 'error', text: 'Error' },
  ];
  localStorage.setItem('buildmesh.mesh-chat.v1.1', JSON.stringify(history));
  localStorage.setItem('buildmesh.mesh-chat.read.v1', JSON.stringify({ 1: now - 3 * hour }));
  const mock = window.__BUILDMESH_MOCK__;
  window.__handovers = [];
  window.__companionPrompts = [];
  mock.on('list_agent_nodes', () => nodes);
  mock.on('get_mesh_health', null);
  mock.on('companion_get_active_task', null);
  mock.on('get_github_url_for_mesh', ({ meshId }) => meshId === 1 ? repo : null);
  mock.on('get_open_pr_for_node', ({ nodeId }) => ({
    remote_state: 'github',
    pr: openPrs[nodeId] ? { ...openPrs[nodeId], url: `${repo}/pull/${openPrs[nodeId].number}`, head_ref: `claude/node-${nodeId}`, head_sha: '', head_repo_owner: '', head_repo_clone_url: '' } : null,
  }));
  mock.on('get_node_glance', ({ nodeId }) => ({
    node_id: nodeId, status: 'running', observed_at_ms: now - 6 * minute, status_since_ms: null, session_started_at_ms: null, created_at_ms: 0,
    transcript_unavailable: null,
    transcript: transcripts[nodeId] ? { last_prompt: 'go', last_message: transcripts[nodeId], message_after_prompt: true, activity: [], tool_calls_since_prompt: 3, updated_at_ms: now - 6 * minute } : null,
  }));
  mock.on('get_repo_pulls', ({ meshId, state }) => ({
    items: meshId === 1 && state === 'closed' ? [...merged.map(pull), pull({ number: 3150, title: 'spike: abandoned approach', author: 'someone-else' })] : [],
    completeness: { complete: true, reason: null }, next_cursor: null,
  }));
  mock.on('list_circuits_with_runs', ({ meshId }) => meshId === 1 ? [{ circuit, runs: [
    run(2001, 'completed', 30 * minute), run(2002, 'completed', 70 * minute), run(2003, 'failed', 95 * minute),
    run(2004, 'completed', 2.2 * hour), run(2005, 'running', 5 * minute),
  ] }] : []);
  const rooms = new Map();
  const listRoom = meshId => [...(rooms.get(meshId) ?? [])].sort((a, b) => a.at - b.at);
  const emitRoom = (meshId, message, dropped) => mock.emit('mesh-room-message', { meshId, message, dropped });
  const postRoom = (meshId, message, replace, dropIds) => {
    const messages = rooms.get(meshId) ?? [];
    const known = !replace && messages.some(m => m.id === message.id);
    const dropped = [];
    for (const id of dropIds ?? []) {
      const index = messages.findIndex(m => m.id === id);
      if (index === -1) continue;
      messages.splice(index, 1);
      dropped.push(id);
    }
    if (known) {
      const changed = dropped.length > 0;
      rooms.set(meshId, messages);
      if (changed) emitRoom(meshId, message, dropped);
      return { changed, dropped };
    }
    const existing = messages.findIndex(m => m.id === message.id);
    if (existing !== -1) messages.splice(existing, 1);
    messages.push(message);
    if (messages.length > 300) {
      messages.sort((a, b) => b.at - a.at);
      messages.length = 300;
    }
    rooms.set(meshId, messages);
    emitRoom(meshId, message, dropped);
    return { changed: true, dropped };
  };
  let userSeq = 0;
  let taskSeq = 0;
  const sendRoom = ({ meshId, text, recipients }) => {
    const body = String(text ?? '').trim();
    const failures = [];
    let companionTask;
    for (const recipient of recipients ?? []) {
      if (recipient.kind === 'assistant') {
        window.__companionPrompts.push(body);
        const task = { id: `task-${++taskSeq}`, revision: 1, generation: 1, mesh_id: meshId, prompt: body, status: 'completed', steps: [],
          confirmation: null, navigation: null, error: null,
          response: 'Two nodes need you:\n\n1. [diff-panel-refactor](buildmesh://node/2) is asking where hunk splitting should live\n2. [flaky-pty-test](buildmesh://node/6) failed again; I recommend filing an issue rather than retrying' };
        companionTask = task;
        postRoom(meshId, { id: `prompt/${task.id}`, at: Date.now(), author: 'You', kind: 'user', text: body, recipient: 'Companion' }, false, []);
        postRoom(meshId, { id: `companion/${task.id}/1`, at: Date.now(), author: 'Companion', kind: 'assistant', text: task.response }, false, []);
        continue;
      }
      const node = nodes.find(n => n.id === recipient.nodeId && n.mesh_id === meshId);
      if (!node) { failures.push({ target: `Node ${recipient.nodeId}`, nodeId: recipient.nodeId, message: 'The selected node is no longer in this mesh.' }); continue; }
      window.__handovers.push({ targetNodeId: node.id, text: body, meshId });
      postRoom(meshId, { id: `user-${Date.now()}-${++userSeq}`, at: Date.now(), author: 'You', kind: 'user', text: body, recipient: node.name, recipientNodeId: node.id }, false, []);
    }
    return companionTask ? { failures, companionTask } : { failures };
  };
  mock.on('mesh_room_list', ({ meshId }) => listRoom(meshId));
  mock.on('mesh_room_post', ({ meshId, message, replace, dropIds }) => postRoom(meshId, message, replace, dropIds));
  mock.on('mesh_room_send', sendRoom);
}

export default async function ({ page }) {
  const shot = process.env.MESH_CHAT_SHOT ?? 'landing';
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('https://raw.githubusercontent.com/**', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="120"><rect width="420" height="120" fill="#131318"/><rect x="12" y="12" width="190" height="96" rx="4" fill="#0a0a0e" stroke="#ef4444"/><rect x="218" y="12" width="190" height="96" rx="4" fill="#0a0a0e" stroke="#22c55e"/><text x="24" y="34" fill="#94a3b8" font-family="monospace" font-size="11">before: blank</text><text x="230" y="34" fill="#94a3b8" font-family="monospace" font-size="11">after: repainted</text><text x="230" y="58" fill="#e2e8f0" font-family="monospace" font-size="11">$ npm run verify</text><text x="230" y="76" fill="#22c55e" font-family="monospace" font-size="11">ok 412 tests</text></svg>',
  }));
  await page.addInitScript(scenario);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Open mesh chat for buildmesh', exact: true }).click();
  const chat = page.getByRole('region', { name: 'Mesh Chat' });
  const log = page.getByRole('log', { name: 'buildmesh messages' });
  await log.waitFor();

  const glance = chat.getByRole('list', { name: 'Mesh at a glance' });
  await glance.getByText('working').waitFor();
  assert.match(await glance.innerText(), /2\s*working/);
  assert.match(await glance.innerText(), /1\s*needs you/);
  await glance.getByText('merged today').waitFor();
  const team = chat.getByRole('complementary', { name: 'Mesh team' });
  for (const name of ['fix-terminal-blank', 'diff-panel-refactor', 'probe-scroll-audit', 'release-notes-1.9', 'flaky-pty-test', 'wsl-path-cleanup']) {
    await team.getByRole('button', { name: `Conversation with ${name}`, exact: true }).waitFor();
  }
  const rosterOrder = await team.getByRole('button', { name: /^Conversation with / }).evaluateAll(buttons => buttons.map(b => b.getAttribute('aria-label')));
  assert.equal(rosterOrder[1], 'Conversation with diff-panel-refactor', 'the node waiting on the user leads the roster');
  await team.getByRole('link', { name: /PR #3214/ }).waitFor();

  const digest = chat.getByTestId('mesh-chat-digest');
  await digest.getByText(/While you were away · 3 hours/).waitFor();
  await digest.getByText('pull requests merged').waitFor();
  const digestText = await digest.innerText();
  assert.match(digestText, /4\s*pull requests merged/i);
  assert.ok(!digestText.includes('#3190'), 'a merge before the last visit is not news');
  assert.ok(!digestText.includes('#3150'), "another contributor's closed pull request is not this team's news");
  assert.match(digestText, /3 succeeded · 1 failed/);
  const mergedLink = digest.getByRole('link', { name: /#3213/ });
  assert.equal(await mergedLink.getAttribute('href'), 'https://github.com/alondero/buildmesh/pull/3213');

  const mergedCard = log.getByTestId('chat-pr-merged-3213');
  await mergedCard.getByText('Merged', { exact: true }).waitFor();
  await mergedCard.getByRole('button', { name: 'release-notes-1.9', exact: true }).waitFor();
  await log.getByRole('separator').filter({ hasText: 'New' }).waitFor();
  await log.getByRole('button', { name: /TerminalManager\.ts/ }).waitFor();
  assert.equal(await log.getByRole('link', { name: '#3141' }).getAttribute('href'), 'https://github.com/alondero/buildmesh/issues/3141');
  const image = log.getByRole('button', { name: 'Open image: before and after' }).getByRole('img');
  await image.waitFor();
  await page.waitForFunction(element => element.complete && element.naturalWidth > 0, await image.elementHandle());

  if (shot === 'landing') return;
  if (shot === 'top') {
    await log.evaluate(element => { element.scrollTop = 0; });
    return;
  }

  if (shot === 'recap') {
    await digest.getByRole('button', { name: 'Last 24 hours' }).click();
    await digest.getByText('Last 24 hours', { exact: true }).first().waitFor();
    assert.match(await digest.innerText(), /4\s*pull requests merged/i);
    return;
  }

  if (shot === 'member') {
    await team.getByRole('button', { name: 'Conversation with fix-terminal-blank', exact: true }).click();
    await chat.getByRole('tab', { name: 'fix-terminal-blank' }).waitFor();
    assert.equal(await log.getByText('release-notes-1.9', { exact: true }).count(), 0);
    const input = page.getByRole('textbox', { name: 'Message', exact: true });
    await input.fill('Ship it once the WSL check passes.');
    await input.press('Enter');
    await log.getByText('Ship it once the WSL check passes.').waitFor();
    assert.deepEqual(await page.evaluate(() => window.__handovers), [{ targetNodeId: 1, text: 'Ship it once the WSL check passes.', meshId: 1 }]);
    assert.deepEqual(await page.evaluate(() => window.__companionPrompts), []);
    return;
  }

  await glance.getByRole('button', { name: /needs you/ }).click();
  const card = log.getByTestId('chat-question-2');
  await card.getByText('needs an answer').waitFor();
  assert.equal(await log.getByRole('article').count(), 1, 'only nodes waiting now are listed');
  if (shot === 'needs-you') return;

  await card.getByRole('button', { name: 'Move it to the renderer' }).click();
  assert.deepEqual(await page.evaluate(() => window.__handovers), [], 'choosing an answer drafts it instead of sending');
  await chat.getByRole('button', { name: 'Send' }).click();
  await page.waitForFunction(() => window.__handovers.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__handovers), [{ targetNodeId: 2, text: 'Move it to the renderer', meshId: 1 }]);

  await chat.getByRole('tab', { name: 'Activity' }).click();
  await chat.getByRole('group', { name: 'Ask Companion' }).getByRole('button', { name: 'Who needs me?' }).click();
  await log.getByText('Two nodes need you:').waitFor();
  assert.equal((await page.evaluate(() => window.__companionPrompts)).length, 1);
  console.log('PASS: Mesh Chat landing — glance, roster, digest, merged cards, rich text, answer from chat, Companion quick ask');
}
