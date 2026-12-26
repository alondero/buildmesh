import { test, expect, type Locator } from '@playwright/test';
import { paintedContrast } from './utils/painted-contrast';

test.use({ viewport: { width: 390, height: 900 }, hasTouch: true, isMobile: true, colorScheme: 'light' });

const createdAt = '2026-06-11T00:00:00Z';
const REQUEST = 'Run: npm run build -- --mode production';
const agent = (id: number, name: string, status: string) => ({
  id, mesh_id: 1, name, path: '/repo', branch: 'main', provider: 'codex', status,
  cli_session_id: null, created_at: createdAt,
});
const responses: Record<string, unknown> = {
  '/api/ws-ticket': { ticket: 'fixture' },
  '/api/meshes': [{ id: 1, name: 'buildmesh', path: '/repo', created_at: createdAt, scratchpad: '', sandbox: false }],
  '/api/nodes': [
    agent(1, 'write-tests', 'running'),
    agent(2, 'tidy-docs', 'ready'),
    agent(3, 'port-parser', 'suspended'),
    agent(4, 'bump-deps', 'error'),
    {
      ...agent(5, 'ship-build', 'awaiting_input'),
      lifecycle: {
        session_id: 5, provider: 'codex', kind: 'permission_requested', status: 'awaiting_input',
        message: 'agent is waiting for input', provider_event: 'PermissionRequest', provider_session_id: null,
        completion_reason: null, transcript_path: null, timestamp: createdAt, signal_health: 'ok',
        semantic_turn: { node_id: 5, kind: 'command_confirmation', description: REQUEST },
      },
    },
  ],
};

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket(/\/ws\/events/, () => {});
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const { pathname } = new URL(route.request().url());
    return pathname === '/api/session'
      ? route.fulfill({ status: 204 })
      : route.fulfill({ json: responses[pathname] ?? [] });
  });
  await page.goto('/mobile/index.html');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

async function expectReadable(text: Locator, wording: string) {
  await expect(text).toHaveText(wording);
  const ratio = await paintedContrast(text);
  expect.soft(ratio, `"${wording}" against the background behind it`).toBeGreaterThanOrEqual(4.5);
}

test('the home screen keeps status words and attention text readable', async ({ page }) => {
  const heading = page.getByRole('heading', { name: 'Waiting for input' });
  await expectReadable(page.getByTestId('node-status-1'), 'Running');
  await expectReadable(page.getByTestId('node-status-2'), 'Ready');
  await expectReadable(page.getByTestId('node-status-3'), 'Suspended');
  await expectReadable(page.getByTestId('node-status-4'), 'Error');
  await expectReadable(page.getByRole('heading', { name: 'Check these first' }), 'Check these first');
  await expectReadable(heading, 'Waiting for input');
  await expectReadable(page.getByTestId('attn-prompt-5'), REQUEST);
  await expect(heading).toBeInViewport();
});

test('an agent page keeps its status word readable', async ({ page }) => {
  await page.getByTestId('node-5').click();
  const status = page.locator('.status-label');
  await expectReadable(status, 'Needs permission');
  await expect(status).toBeInViewport();
});
