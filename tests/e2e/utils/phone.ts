import { readFileSync } from 'node:fs';
import { expect, type Locator, type Page } from '@playwright/test';

export type Theme = 'dark' | 'light';
export type Replies = Record<string, { status?: number; json: unknown } | 'unanswered'>;

export const wire = (name: string) => JSON.parse(readFileSync(
  new URL(`../../../android/app/src/test/resources/mobile-wire/${name}.json`, import.meta.url), 'utf8',
));

const created = '2026-06-11T00:00:00Z';
const [row] = wire('nodes');

export const mesh = { ...wire('meshes')[0], name: 'payments-service', default_provider: 'claude:minimax' };

export const readyNode = {
  ...row, id: 21, mesh_id: mesh.id, name: 'tidy-retries', status: 'ready', process_running: true, created_at: created,
};

export const worktreeNode = {
  ...readyNode, id: 22, name: 'split-upload-queue', use_worktree: true, worktree_name: 'swift-otter-4821',
  worktree_path: '/repo/.claude/worktrees/swift-otter-4821',
};

export const questionNode = (choices: string[]) => ({
  ...readyNode, id: 23, name: 'raise-retry-limit', status: 'awaiting_input',
  lifecycle: {
    session_id: 23, provider: 'claude', kind: 'question_requested', status: 'awaiting_input',
    message: 'Should uploads retry after a timeout?', provider_event: 'PreToolUse', provider_session_id: null,
    completion_reason: null, transcript_path: null, timestamp: created, signal_health: 'ok', semantic_turn: null,
    request: { choices },
  },
});

export async function openPhone(
  page: Page,
  { theme, textScalePercent = 100, replies = {} }: { theme: Theme; textScalePercent?: number; replies?: Replies },
) {
  const answers: Replies = {
    '/api/ws-ticket': { json: wire('ws_ticket') },
    '/api/meshes': { json: [mesh] },
    '/api/nodes': { json: [readyNode, worktreeNode] },
    '/api/providers': { json: wire('providers') },
    '/api/gh/auth': { json: wire('gh_auth') },
    [`/api/meshes/${mesh.id}/pulls`]: { json: wire('pulls_feed') },
    [`/api/meshes/${mesh.id}/pr/source`]: { json: { ...wire('pr_source'), head_branch: 'feature/retry-limits-for-background-uploads' } },
    ...replies,
  };
  await page.addInitScript(
    display => localStorage.setItem('buildmesh.mobile.display', JSON.stringify(display)),
    { theme, textScalePercent, reducedMotion: false },
  );
  await page.routeWebSocket(/\/ws\/events/, () => {});
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.fulfill({ status: 204 });
    if (pathname.endsWith('/glance')) return route.fulfill({ json: wire('node_glance_unsupported') });
    if (pathname.endsWith('/git/branch')) return route.fulfill({ json: wire('git_branch') });
    if (pathname.endsWith('/git/summary')) return route.fulfill({ json: { total: 0, added: 0, modified: 0, deleted: 0 } });
    const answer = answers[pathname] ?? { json: [] };
    return answer === 'unanswered' ? undefined : route.fulfill(answer);
  });
  await page.goto('/mobile/index.html');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(page.getByTestId('node-list')).toBeVisible();
}

export async function openNodeDetails(page: Page, id: number = readyNode.id) {
  await page.getByTestId(`node-${id}`).click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
}

export async function openCreatePr(page: Page) {
  await openNodeDetails(page);
  await page.getByRole('button', { name: 'Review changes' }).click();
  await page.getByTestId('open-create-pr').click();
  const sheet = page.getByRole('dialog', { name: 'Create Pull Request' });
  await expect(sheet.getByRole('textbox', { name: 'Base Ref' })).toHaveValue('main');
  return sheet;
}

export async function openNewNodeSheet(page: Page) {
  await page.getByTestId(`mesh-actions-${mesh.id}`).click();
  await page.getByTestId(`new-node-${mesh.id}`).click();
  const sheet = page.getByRole('dialog', { name: 'New Agent Node' });
  await expect(sheet.getByTestId('provider-terminal')).toBeVisible();
  return sheet;
}

export async function openStartReview(page: Page, { providersReported = true } = {}) {
  if (providersReported) await openNodeDetails(page);
  else await page.getByTestId(`node-${readyNode.id}`).click();
  await page.getByRole('button', { name: 'Start review…' }).click();
  return page.getByRole('dialog', { name: 'Start review' });
}

export async function settled(target: Locator) {
  await target.evaluate(async () => {
    await Promise.allSettled(document.getAnimations()
      .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
      .map(animation => animation.finished));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}
