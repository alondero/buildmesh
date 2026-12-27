import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

const EIGHTY_PERCENT_FILL = /[/,] 0\.8\)$/;

const COLOURS = {
  dark: {
    accentCyan: 'rgb(0, 212, 255)',
    accentBlue: 'rgb(14, 165, 233)',
    cardHover: 'rgb(33, 33, 42)',
    textMuted: 'rgb(134, 144, 160)',
  },
  light: {
    accentCyan: 'rgb(8, 145, 178)',
    accentBlue: 'rgb(2, 132, 199)',
    cardHover: 'rgb(235, 235, 237)',
    textMuted: 'rgb(91, 100, 113)',
  },
} as const;

type Theme = keyof typeof COLOURS;

const now = Date.now();
const summary = 'Create a GitHub issue in octo/api';

const waitingTask = {
  id: 'task-live', revision: 2, generation: 1, prompt: 'create an issue for the flaky retention test', mesh_id: 1, relay: false,
  status: 'confirming', steps: ['Running create github issue'], confirmation: summary, response: null, error: null, navigation: null,
};
const runningTask = { ...waitingTask, status: 'running', confirmation: null };

const actionCard = {
  id: 'action/task-live/1', at: now - 10_000, author: 'Companion', kind: 'assistant', text: `Needs your confirmation: ${summary}`,
  action: {
    kind: 'create_issue', state: 'proposed', taskId: 'task-live', summary,
    fields: [{ label: 'Title', value: 'Retention snapshot test fails under load' }], results: [],
  },
};

const fixtures = {
  ...defaultFixtures,
  get_mesh_health: null,
  get_node_glance: { transcript: null },
  mesh_room_list: [],
  mesh_room_post: { changed: false, dropped: [] },
  companion_get_active_task: waitingTask,
  relay_stream: { messages: [], latestSeq: 0 },
  relay_rollup: { generatedAt: now, needsYou: [], stalled: [], working: [], finished: [], active: [], idle: [], relayUnread: 0 },
  relay_unread: { relay: 0, meshes: [] },
  relay_mark_read: null,
};

async function openApp(page: Page, theme: Theme, overrides: Record<string, unknown> = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript({ ...fixtures, ...overrides }));
  await page.addInitScript(value => localStorage.setItem('buildmesh.theme', value), theme);
  await page.goto('/');
}

async function openChannel(page: Page) {
  await page.getByRole('button', { name: 'Open the Channel for buildmesh', exact: true }).click();
  return page.getByRole('region', { name: 'Mesh Channel' });
}

async function expectEnabledStates(page: Page, button: Locator, theme: Theme) {
  await page.mouse.move(0, 0);
  await expect(button).toBeEnabled();
  await expect(button).toHaveCSS('background-color', EIGHTY_PERCENT_FILL);
  await button.hover();
  await expect(button).toHaveCSS('background-color', COLOURS[theme].accentCyan);
  await page.mouse.down();
  await expect(button).toHaveCSS('background-color', COLOURS[theme].accentBlue);
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await expect(button).toHaveCSS('background-color', EIGHTY_PERCENT_FILL);
}

async function expectDisabledPair(button: Locator, theme: Theme) {
  await expect(button).toHaveCSS('background-color', COLOURS[theme].cardHover);
  await expect(button).toHaveCSS('color', COLOURS[theme].textMuted);
  await expect(button).toHaveCSS('opacity', '1');
}

async function expectDisabledStates(page: Page, button: Locator, theme: Theme) {
  await page.mouse.move(0, 0);
  await expect(button).toBeDisabled();
  await expectDisabledPair(button, theme);
  await button.hover();
  await expect.poll(() => button.evaluate(element => element.matches(':hover'))).toBe(true);
  await expectDisabledPair(button, theme);
}

for (const theme of ['dark', 'light'] as const) {
  test(`the Mesh Channel action card and Send show every action state in the ${theme} theme`, async ({ page }) => {
    await openApp(page, theme, { mesh_room_list: [actionCard] });
    const channel = await openChannel(page);
    await expectEnabledStates(page, channel.getByRole('button', { name: `Confirm: ${summary}` }), theme);

    const send = channel.getByRole('button', { name: 'Send', exact: true });
    await expectDisabledStates(page, send, theme);
    await channel.getByRole('textbox', { name: 'Message', exact: true }).fill('@fix-terminal-blank Rebase on main');
    await expectEnabledStates(page, send, theme);
  });

  test(`the Mesh Channel Confirm action button shows every action state in the ${theme} theme`, async ({ page }) => {
    await openApp(page, theme);
    const channel = await openChannel(page);
    await expectEnabledStates(page, channel.getByRole('button', { name: 'Confirm action', exact: true }), theme);
  });

  test(`the Relay composer actions show every action state in the ${theme} theme`, async ({ page }) => {
    await openApp(page, theme, { companion_get_active_task: runningTask });
    await page.getByTestId('shell-mode-toggle').click();
    const composer = page.getByTestId('relay-composer');
    await expect(composer.getByTestId('relay-companion-busy')).toBeVisible();

    const send = composer.getByRole('button', { name: 'Send', exact: true });
    await expectDisabledStates(page, send, theme);
    await composer.getByRole('textbox', { name: 'Message Relay' }).fill('And the docs?');
    await expectEnabledStates(page, send, theme);

    await send.click();
    await expectEnabledStates(page, composer.getByRole('button', { name: 'Cancel & send', exact: true }), theme);
  });
}
