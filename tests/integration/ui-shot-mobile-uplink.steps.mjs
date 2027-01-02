import { expect } from '@playwright/test';

export default async function ({ page }) {
  const now = Date.now();
  const mesh = { id: 3, name: 'shop', path: '/repo', created_at: '', scratchpad: '', sandbox: false };
  const row = { mesh_id: 3, path: '/repo', branch: 'main', env: 'linux', created_at: '', cli_session_id: 's1', process_running: true, position: 0, use_worktree: false };
  const node = { ...row, id: 7, name: 'fix-login', provider: 'claude', status: 'running' };
  const kimi = { ...row, id: 8, name: 'kimi-docs', provider: 'kimi', status: 'running' };
  const provider = (id, tier) => ({ id, harness_id: id, label: id, configuration: null, capabilities: { structured_chat: tier, supports_resume: true, supports_prefill: true, accepts_initial_prompt: true } });
  let sync = 'following';
  const sent = [];
  const keys = [];
  const entries = [
    ...Array.from({ length: 8 }, (_, n) => [{ type: 'prompt', key: `p${n}`, text: `Earlier question ${n + 1}` }, { type: 'reply', key: `r${n}`, text: `Earlier answer ${n + 1}.` }]).flat(),
    { type: 'prompt', key: 'a1', text: 'Fix the login redirect.\nIt drops the query string.' },
    { type: 'reply', key: 'a2', text: 'The redirect is built in `src/auth/redirect.ts`. I will look at how it joins the path and the query.\n\n- keep the path\n- keep the **query**\n\n```ts\nexport const go = (path: string, query: string) => navigate(`${path}?${query}`, { replace: true });\n```' },
    { type: 'work', key: 'a3', steps: [
      { tool: 'Read', kind: 'read', target: 'src/auth/redirect.ts', diff: null, detail: null },
      { tool: 'Edit', kind: 'edit', target: 'src/auth/redirect.ts', diff: '-  return go(path)\n+  return go(path + query)', detail: null },
      { tool: 'Bash', kind: 'command', target: 'npm test -- redirect', diff: null, detail: 'timeout: 60' },
    ] },
  ];
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const replies = {
      '/api/meshes': [mesh], '/api/nodes': [node, kimi], '/api/providers': [provider('claude', 'projected'), provider('kimi', 'none')],
      '/api/circuit-runs': [], '/api/nodes/7/uplink/files': ['src/auth/redirect.ts', 'src/auth/redirect.test.ts'],
      '/api/nodes/7/uplink/commands': { reported: true, menu_keys: '/', commands: [
        { name: 'ship', insert: '/ship', description: 'Build, tag and publish this repository', arguments: '<env>', aliases: [], kind: 'skill', origin: 'project' },
        { name: 'docs', insert: '/docs', description: 'Write or update a document', arguments: null, aliases: [], kind: 'skill', origin: 'personal' },
        { name: 'compact', insert: '/compact', description: 'Shorten the conversation', arguments: null, aliases: [], kind: 'command', origin: 'built_in' },
      ] },
    };
    if (path === '/api/session' || path === '/api/ws-ticket') return route.fulfill({ status: 204 });
    if (path === '/api/nodes/7/uplink') return route.fulfill({ json: {
      node_id: 7, structured_chat: 'projected', status: node.status, observed_at_ms: now, status_since_ms: now - 125_000, updated_at_ms: now,
      revision: 'r', unchanged: false, since: null, entries, has_earlier: true, unavailable: null, sync, read_only: null } });
    if (path === '/api/nodes/7/uplink/prompts') { sent.push(route.request().postDataJSON()); return route.fulfill({ json: { delivery: 'queued' } }); }
    if (path === '/api/nodes/7/input') { keys.push(route.request().postDataJSON().seq); return route.fulfill({ status: 204 }); }
    if (replies[path]) return route.fulfill({ json: replies[path] });
    if (/\/glance$/.test(path)) return route.fulfill({ json: { node_id: 8, observed_at_ms: now, session_started_at_ms: null, status: 'running', status_since_ms: now, transcript: null, transcript_unavailable: 'unsupported' } });
    if (/\/(git\/branch|pulls)$/.test(path)) return route.fulfill({ status: 204 });
    return route.fulfill({ status: 503, json: { error: 'Fixture endpoint unavailable' } });
  });
  await page.goto(`${new URL(page.url()).origin}/mobile/index.html`, { waitUntil: 'domcontentloaded' });

  await page.getByTestId('node-8').click();
  await expect(page.getByRole('button', { name: 'Open terminal' })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();

  await page.getByTestId('node-7').click();
  const log = page.getByRole('main');
  await expect(log.getByText('It drops the query string.')).toBeVisible();
  const fromEnd = () => log.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(fromEnd).toBeLessThan(2);
  for (const button of await page.getByRole('button').all()) {
    const box = await button.boundingBox();
    if (!box) continue;
    expect(Number(box.height.toFixed(2)), await button.textContent()).toBeGreaterThanOrEqual(44);
    expect(Number(box.width.toFixed(2)), await button.textContent()).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await log.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByText('Running npm test -- redirect').first().click();
  await page.getByText('Edited src/auth/redirect.ts').click();
  await expect(page.getByText('+ return go(path + query)')).toBeVisible();
  await page.screenshot({ path: '.tmp/mobile-uplink.png' });

  await log.evaluate(el => { el.scrollTop = 0; });
  await page.getByRole('button', { name: 'Latest' }).click();
  await expect.poll(fromEnd).toBeLessThan(2);

  const message = page.getByRole('textbox', { name: /^Message/ });
  await message.click();
  await message.pressSequentially('Check @red');
  await page.getByRole('button', { name: 'src/auth/redirect.ts', exact: true }).click();
  await expect(message).toHaveValue('Check @src/auth/redirect.ts ');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Queued', { exact: true })).toBeVisible();
  expect(sent[0].text).toBe('Check @src/auth/redirect.ts');
  await page.getByRole('button', { name: /^Stop/ }).click();
  await expect.poll(() => keys).toEqual(['\x1b']);

  await page.getByRole('button', { name: 'Commands and skills' }).click();
  await expect(page.getByText('This project')).toBeVisible();
  for (const button of await page.getByRole('list', { name: 'Commands and skills' }).getByRole('button').all()) {
    expect((await button.boundingBox()).height).toBeGreaterThanOrEqual(44);
  }
  await page.screenshot({ path: '.tmp/mobile-uplink-commands.png' });
  await page.getByRole('button', { name: /^\/ship/ }).click();
  await expect(message).toHaveValue('/ship ');
  await message.fill('/model');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const close = page.getByRole('button', { name: 'Close the terminal panel' });
  await expect(close).toBeVisible();
  await expect(page.locator('.uplink-terminal .xterm')).toBeVisible();
  await expect(page.getByTestId('quick-keys')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '.tmp/mobile-uplink-terminal.png' });
  await close.click();
  await expect(page.locator('.uplink-terminal')).toHaveCount(0);

  sync = 'behind';
  node.status = 'awaiting_input';
  node.lifecycle = { session_id: 7, provider: 'claude', kind: 'permission_requested', status: 'awaiting_input', message: 'Run npm install?', provider_event: null, provider_session_id: null, completion_reason: null, transcript_path: null, timestamp: new Date().toISOString(), signal_health: 'ok', semantic_turn: null };
  await expect(page.getByRole('button', { name: 'Switch to Terminal' })).toBeVisible({ timeout: 8_000 });
  await expect(page.getByRole('button', { name: 'Allow' })).toBeVisible({ timeout: 8_000 });
  await page.screenshot({ path: '.tmp/mobile-uplink-request.png' });
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect.poll(() => keys).toEqual(['\x1b', 'y\r']);
  await expect(page.getByRole('button', { name: 'Allow' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Deny' })).toBeDisabled();

  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(page.getByRole('textbox', { name: /^Message/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('textbox', { name: /^Message/ })).toBeVisible();
  await page.getByRole('button', { name: 'Details' }).click();
  await expect(page.getByRole('button', { name: 'Review changes' })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('textbox', { name: /^Message/ })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();

  sync = 'following';
  node.lifecycle = { ...node.lifecycle, kind: 'question_requested', message: 'Which database?', timestamp: new Date(Date.now() + 1_000).toISOString(), request: { choices: ['Postgres', 'SQLite'] } };
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Postgres' }).click();
  await expect(message).toHaveValue('Postgres');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(message).toHaveValue('');
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(message).toHaveCount(0);
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(message).toHaveValue('');
  expect(sent.map(prompt => prompt.text)).toEqual(['Check @src/auth/redirect.ts', '/model', 'Postgres']);
  console.log('PASS: a projected agent opens in the Uplink, a terminal-only agent does not, and Terminal is one tap away.');
}
