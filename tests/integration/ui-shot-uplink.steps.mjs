import { expect } from '@playwright/test';

const now = Date.now();
const long = Array.from({ length: 14 }, (_, n) => [
  { type: 'prompt', key: `p${n}`, text: `Earlier question ${n + 1}` },
  { type: 'reply', key: `r${n}`, text: `Earlier answer ${n + 1}. The parser keeps the raw span beside each token.` },
]).flat();
const entries = [
  ...long,
  { type: 'prompt', key: 'a1', text: 'Fix the login redirect.\nIt drops the query string.' },
  { type: 'reply', key: 'a2', text: 'The redirect is built in `src/auth/redirect.ts`. I will look at how it joins the path and the query.' },
  { type: 'work', key: 'a3', steps: [
    { tool: 'Grep', kind: 'search', target: 'redirect(', diff: null, detail: null },
    { tool: 'Read', kind: 'read', target: 'src/auth/redirect.ts', diff: null, detail: null },
    { tool: 'Edit', kind: 'edit', target: 'src/auth/redirect.ts', diff: '-  return go(path)\n+  return go(path + query)', detail: null },
    { tool: 'Bash', kind: 'command', target: 'npm test -- redirect', diff: null, detail: 'timeout: 60' },
  ] },
  { type: 'reply', key: 'a4', text: 'The redirect keeps its query string now.\n\n- `go()` receives the path **and** the query\n- Two new tests cover an empty query and an encoded one\n\n| Test | Result |\n|---|---|\n| empty query | passes |\n| encoded query | passes |' },
];
const uplink = (patch = {}) => ({
  node_id: 1, structured_chat: 'projected', status: 'ready', observed_at_ms: now, status_since_ms: now - 125_000,
  updated_at_ms: now - 4_000, revision: 'r1', unchanged: false, since: null, entries, has_earlier: true,
  unavailable: null, sync: 'following', read_only: null, ...patch,
});

export default async function ({ page, mock }) {
  await mock.on('get_node_uplink', uplink());
  await mock.on('find_uplink_files', ['src/auth/redirect.ts', 'src/auth/redirect.test.ts', 'docs/auth.md']);
  await mock.on('send_uplink_prompt', 'queued');
  const command = (name, description, origin, patch = {}) => ({ name, insert: `/${name}`, description, arguments: null, aliases: [], kind: origin === 'built_in' ? 'command' : 'skill', origin, ...patch });
  await mock.on('get_uplink_commands', { reported: true, menu_keys: '/', commands: [
    command('ship', 'Build, tag and publish this repository', 'project', { arguments: '<env>' }),
    command('verify-ui', 'Check a visible change in the running app and keep a picture of it', 'project'),
    command('docs', 'Write or update a document', 'personal'),
    command('compact', 'Shorten the conversation and keep a summary', 'built_in'),
    command('init', 'Describe this repository for the agent', 'built_in'),
  ] });
  await page.locator('#mesh-item-name-1').click();
  const card = page.locator('[data-node-card-id="1"]');
  await expect(card.locator('.xterm')).toBeVisible();
  const toggle = card.getByTestId('node-view-toggle');
  await expect(toggle).toHaveAccessibleName('Open Uplink');
  const box = await toggle.boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(24);
  expect(box.height).toBeGreaterThanOrEqual(24);
  const terminal = await card.locator('.xterm').elementHandle();

  await toggle.click();
  const pane = card.getByTestId('uplink-pane');
  const message = pane.getByRole('textbox', { name: /^Message/ });
  await expect(message).toBeFocused();
  await expect(pane.getByText('passes').last()).toBeVisible();
  const log = pane.getByRole('log');
  const fromEnd = () => log.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(fromEnd).toBeLessThan(2);

  await pane.getByRole('button', { name: /^Edited 1 file, ran 1 command/ }).click();
  await pane.getByRole('button', { name: /Edited src\/auth\/redirect\.ts/ }).click();
  await expect(pane.getByText('+ return go(path + query)')).toBeVisible();
  await page.screenshot({ path: '.tmp/uplink-steps.png' });

  await log.evaluate(el => { el.scrollTop = 0; });
  await expect(pane.getByRole('button', { name: 'Load earlier' })).toBeVisible();
  await pane.getByRole('button', { name: 'Latest' }).click();
  await expect.poll(fromEnd).toBeLessThan(2);

  await message.fill('Check @red');
  await expect(pane.getByRole('listbox', { name: 'Files' })).toBeVisible();
  await page.screenshot({ path: '.tmp/uplink-files.png' });
  await message.press('Enter');
  await expect(message).toHaveValue('Check @src/auth/redirect.ts ');
  await message.press('Shift+Enter');
  await page.keyboard.type('and its tests');
  await message.press('Enter');
  await expect(message).toHaveValue('');
  await expect(pane.getByText('Queued. The agent takes it after its current step.')).toBeVisible();
  await pane.getByRole('button', { name: 'Hand over' }).click();
  await expect(page.getByRole('menu', { name: 'Hand over to' })).toBeVisible();
  await page.screenshot({ path: '.tmp/uplink-handover.png' });
  await page.keyboard.press('Escape');
  await expect(pane.getByRole('button', { name: 'Hand over' })).toBeFocused();

  await message.fill('/');
  const menu = pane.getByRole('listbox', { name: 'Commands and skills' });
  await expect(menu.getByText('This project')).toBeVisible();
  await page.screenshot({ path: '.tmp/uplink-commands.png' });
  await message.pressSequentially('shi');
  await message.press('Enter');
  await expect(message).toHaveValue('/ship ');
  await expect(pane.getByText('/ship <env>')).toBeVisible();
  await message.fill('/model');
  await message.press('Enter');
  const close = card.getByRole('button', { name: 'Close the terminal panel' });
  await expect(close).toBeVisible();
  await expect(card.locator('.xterm')).toBeVisible();
  await expect(card.locator('.xterm-helper-textarea')).toBeFocused();
  const [above, below] = [await pane.boundingBox(), await card.locator('.xterm').boundingBox()];
  expect(below.y).toBeGreaterThanOrEqual(above.y + above.height);
  expect(below.height).toBeGreaterThan(80);
  expect(await terminal.evaluate(el => el.isConnected)).toBe(true);
  await page.screenshot({ path: '.tmp/uplink-terminal-panel.png' });
  await close.click();
  await expect(close).toHaveCount(0);
  await expect(message).toBeFocused();

  await mock.on('get_node_uplink', uplink({ sync: 'behind', revision: 'r2' }));
  await expect(pane.getByRole('button', { name: 'Switch to Terminal' })).toBeVisible({ timeout: 8_000 });
  await page.screenshot({ path: '.tmp/uplink-out-of-sync.png' });
  await pane.getByRole('button', { name: 'Switch to Terminal' }).click();
  await expect(pane).toHaveCount(0);
  expect(await terminal.evaluate(el => el.isConnected)).toBe(true);
  await expect(card.locator('.xterm-helper-textarea')).toBeFocused();
  await toggle.click();
  await expect(pane).toBeVisible();
  console.log('PASS: the Uplink shows the conversation over a terminal that stays mounted, and hands back to it.');
}
