import { test, expect, type Locator, type Page, type WebSocketRoute } from '@playwright/test';
import { settled, wire } from './utils/phone';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const [node] = wire('nodes');
const pullsFeed = wire('pulls_feed');
const [pull] = pullsFeed.items;
const ONE_LINE_TOAST_MAX_PX = 50;
const TOAST_MARGIN = 16;
const FOCUS_RING_REACH = 4;
const TOUCH_SLOP = 20;
const LONG_START_ERROR = [
  'The launch command could not be started:',
  '/home/developer/projects/buildmesh/worktrees/long-worktree-name/bin/claude',
  'exited before its terminal was ready.',
  ...Array(6).fill('Check that the command is installed for the user that runs the desktop app.'),
].join(' ');

type Reply = { status?: number; json: unknown } | 'unreachable' | 'unanswered';
type Server = { replies: Record<string, Reply>; events: WebSocketRoute | null };
let server: Server;

test.beforeEach(async ({ page }) => {
  server = {
    events: null,
    replies: {
      '/api/ws-ticket': { json: wire('ws_ticket') },
      '/api/meshes': { json: wire('meshes') },
      '/api/nodes': { json: Array.from({ length: 20 }, (_, index) => ({ ...node, id: node.id + index, name: `Agent ${index + 1}` })) },
      '/api/providers': { json: wire('providers') },
      '/api/usage': { json: wire('usage') },
      '/api/gh/auth': { json: wire('gh_auth') },
      '/api/nodes/create': { json: wire('create_node_outcome_start_failed') },
      [`/api/agents/${node.id}/git/branch`]: { json: { branch: pull.head_ref } },
      [`/api/agents/${node.id}/git/summary`]: { json: { total: 0, added: 0, modified: 0, deleted: 0 } },
      [`/api/meshes/${node.mesh_id}/pr/source`]: { json: { ...wire('pr_source'), head_branch: pull.head_ref } },
      [`/api/meshes/${node.mesh_id}/pr`]: { json: { ...wire('create_pr_result'), head_branch: pull.head_ref, url: pull.url } },
      [`/api/meshes/${node.mesh_id}/pulls`]: {
        json: { ...pullsFeed, items: [{ ...pull, mergeable: true, mergeable_state: 'clean' }] },
      },
    },
  };
  await page.routeWebSocket(/\/ws\/events/, socket => { server.events = socket; });
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.fulfill({ status: 204 });
    const reply = server.replies[pathname] ?? { json: [] };
    if (reply === 'unanswered') return undefined;
    return reply === 'unreachable' ? route.abort('connectionrefused') : route.fulfill(reply);
  });
  await page.goto('/mobile/index.html');
  await expect(page.getByTestId('node-list')).toBeVisible();
});

async function refetchNodes(page: Page) {
  await expect.poll(() => server.events, 'the list should open its events socket').not.toBeNull();
  const refetch = page.waitForRequest(request => new URL(request.url()).pathname === '/api/nodes');
  server.events!.send(JSON.stringify({ type: 'attention-cleared', session_id: node.id }));
  await refetch;
}

async function setTextSize(page: Page, percent: number) {
  await page.getByTestId('open-settings').click();
  await page.getByLabel('Text size').fill(String(percent));
  await expect(page.getByTestId('settings-text-size-value')).toHaveText(`${percent}%`);
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('node-list')).toBeVisible();
}

async function showStaleNotice(page: Page) {
  server.replies['/api/nodes'] = { status: 503, json: { error: 'disk I/O error' } };
  await refetchNodes(page);
  const notice = page.getByTestId('stale-notice');
  await expect(notice).toBeVisible();
  server.replies['/api/nodes'] = 'unanswered';
  return notice;
}

async function showCreateError(page: Page) {
  await page.getByTestId(`mesh-actions-${node.mesh_id}`).click();
  await page.getByTestId(`new-node-${node.mesh_id}`).click();
  await page.getByTestId('provider-terminal').click();
  return page.getByTestId('create-error');
}

async function createPullRequest(page: Page) {
  await page.getByRole('button', { name: /^Agent 1\b/ }).click();
  await page.locator('.appbar').getByRole('button', { name: 'Details', exact: true }).click();
  await page.getByRole('button', { name: 'Review changes' }).click();
  await page.getByTestId('open-create-pr').click();
  await page.getByTestId('pr-title').fill('Fix deadline');
  await page.getByTestId('pr-submit').click();
  await expect(page.getByTestId('create-pr-sheet')).toHaveCount(0);
  return page.getByTestId('pr-success-toast');
}

async function backToList(page: Page) {
  await page.getByTestId('changes-back').click();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.locator('.appbar').getByRole('button', { name: 'Details', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('node-list')).toBeVisible();
}

async function showPrToast(page: Page) {
  const toast = await createPullRequest(page);
  await backToList(page);
  return toast;
}

const toasts = [
  { name: 'stale notice', show: showStaleNotice },
  { name: 'create error', show: showCreateError },
  { name: 'PR-created toast', show: showPrToast },
];
const [staleNotice, createError, prToast] = toasts;

async function showTogether(page: Page, wanted: typeof toasts) {
  const shown: Locator[] = [];
  for (const { show } of [...wanted].reverse()) {
    const toast = await show(page);
    await expect(toast).toBeVisible();
    shown.unshift(toast);
  }
  return shown;
}

async function settledBox(target: Locator) {
  await settled(target);
  return (await target.boundingBox())!;
}

function paintedOver(target: Locator, selector: string) {
  return target.evaluate((element, owner) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    const steps = [0.02, 0.25, 0.5, 0.75, 0.98];
    return steps.every(x => steps.every(y =>
      document.elementFromPoint(left + width * x, top + height * y)?.closest(owner)));
  }, selector);
}

const mainNav = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });
const dismissOf = (toast: Locator) => toast.getByRole('button', { name: 'Dismiss', exact: true });
const openOf = (toast: Locator) => toast.getByRole('button', { name: 'Open', exact: true });
const selectorOf = async (toast: Locator) => `[data-testid="${await toast.getAttribute('data-testid')}"]`;

async function tapCentre(page: Page, target: Locator) {
  const { x, y, width, height } = await settledBox(target);
  await page.touchscreen.tap(x + width / 2, y + height / 2);
}

async function boxesApart(shown: Locator[]) {
  const boxes = (await Promise.all(shown.map(settledBox))).sort((a, b) => a.y - b.y);
  for (const [index, box] of boxes.slice(1).entries()) {
    expect(box.y, 'no two notices should overlap').toBeGreaterThanOrEqual(boxes[index].y + boxes[index].height);
  }
  return boxes;
}

function textStaysInside(toast: Locator) {
  return toast.evaluate(element => {
    const box = element.getBoundingClientRect();
    const contents = document.createRange();
    contents.selectNodeContents(element);
    const { left, right } = contents.getBoundingClientRect();
    return left >= box.left && right <= box.right;
  });
}

async function expectAllReadable(page: Page, shown: Locator[]) {
  const boxes = await boxesApart(shown);
  const nav = (await mainNav(page).boundingBox())!;
  for (const box of boxes) {
    expect(box.y, 'the notice should start on the screen').toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, 'the notice should end above the bottom navigation').toBeLessThanOrEqual(nav.y);
    expect(box.x).toBe(TOAST_MARGIN);
    expect(box.width).toBe(page.viewportSize()!.width - 2 * TOAST_MARGIN);
  }
  for (const toast of shown) {
    const self = await selectorOf(toast);
    expect(await paintedOver(toast, self), `nothing should cover ${self}`).toBe(true);
    expect(await textStaysInside(toast), `the text should stay inside ${self}`).toBe(true);
  }
}

function hasRoomForFocusRing(target: Locator) {
  return target.evaluate((element, reach) => {
    const ring = element.getBoundingClientRect();
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflow === 'visible') continue;
      const clip = parent.getBoundingClientRect();
      if (ring.left - reach < clip.left || ring.right + reach > clip.right
        || ring.top - reach < clip.top || ring.bottom + reach > clip.bottom) return false;
    }
    return true;
  }, FOCUS_RING_REACH);
}

function putRowUnder(list: Locator, y: number) {
  return list.evaluate(async (element, target) => {
    const centres = [...element.querySelectorAll('.node-row')].map(row => {
      const { top, height } = row.getBoundingClientRect();
      return top + height / 2;
    });
    element.scrollTop += centres.find(centre => centre >= target)! - target;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, y);
}

type Span = { y: number; height: number };

async function swipeIntoView(page: Page, finger: Locator, wanted: () => Promise<Span>) {
  const cdp = await page.context().newCDPSession(page);
  const ceiling = TOAST_MARGIN - FOCUS_RING_REACH;
  const floor = (await mainNav(page).boundingBox())!.y - ceiling;
  for (let swipe = 0; swipe < 20; swipe += 1) {
    const { y, height } = await wanted();
    if (y >= ceiling && y + height <= floor) return true;
    const held = (await finger.boundingBox())!;
    const distance = y < ceiling ? ceiling - y : floor - y - height;
    const x = held.x + held.width / 3;
    const from = (Math.max(ceiling, held.y) + Math.min(floor, held.y + held.height)) / 2;
    const to = from + Math.sign(distance) * Math.min(150, Math.abs(distance) + TOUCH_SLOP);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: from }] });
    for (let step = 1; step <= 10; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: from + (to - from) * step / 10 }] });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await finger.evaluate(async element => {
      let [top, still] = [element.getBoundingClientRect().top, 0];
      while (still < 5) {
        await new Promise(requestAnimationFrame);
        const next = element.getBoundingClientRect().top;
        still = next === top ? still + 1 : 0;
        top = next;
      }
    });
  }
  return false;
}

async function expectToastAboveNav(page: Page, toast: Locator) {
  const box = await settledBox(toast);
  const nav = (await page.getByRole('navigation', { name: 'Main navigation' }).boundingBox())!;
  expect(box.y + box.height, 'the toast should end above the bottom navigation').toBeLessThanOrEqual(nav.y);
  expect(await paintedOver(toast, '.toast'), 'nothing should cover the toast').toBe(true);
}

for (const { name, show } of toasts) {
  for (const percent of [100, 150]) {
    test(`the ${name} stays above the bottom navigation at ${percent}% text`, async ({ page }) => {
      if (percent !== 100) await setTextSize(page, percent);
      await expectToastAboveNav(page, await show(page));
    });
  }

  test(`a sheet covers the ${name}`, async ({ page }) => {
    const toast = await show(page);
    await expect(toast).toBeVisible();
    await page.getByTestId(`mesh-actions-${node.mesh_id}`).click();
    await settledBox(page.getByRole('dialog'));
    expect(await paintedOver(toast, '.sheet-wrap'), 'the sheet should cover the toast').toBe(true);
  });

  test(`the ${name} is dismissed from a 44px target`, async ({ page }) => {
    const toast = await show(page);
    await settledBox(toast);
    const dismiss = toast.getByRole('button', { name: 'Dismiss', exact: true });
    const box = (await dismiss.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(await paintedOver(dismiss, 'button[aria-label="Dismiss"]'), 'the whole target should be tappable').toBe(true);
    await page.touchscreen.tap(box.x + 2, box.y + box.height - 2);
    await expect(toast).toHaveCount(0);
  });
}

for (const { name, show } of toasts) {
  test(`the ${name} alone rests 16px from the sides and the navigation`, async ({ page }) => {
    const toast = await show(page);
    await expectAllReadable(page, [toast]);
    const box = await settledBox(toast);
    expect(box.y + box.height).toBe((await mainNav(page).boundingBox())!.y - TOAST_MARGIN);
    for (const control of await toast.locator('a, button').all()) {
      expect(await hasRoomForFocusRing(control), 'the focus ring should not be cut off').toBe(true);
    }
  });
}

for (const together of [[staleNotice, createError], [staleNotice, prToast], [createError, prToast], toasts]) {
  const names = together.map(({ name }) => name).join(', ');
  for (const percent of [100, 150]) {
    test(`open together at ${percent}% text, each can be read and dismissed: ${names}`, async ({ page }) => {
      if (percent !== 100) await setTextSize(page, percent);
      const shown = await showTogether(page, together);
      await expectAllReadable(page, shown);
      while (shown.length) {
        const toast = shown.shift()!;
        await tapCentre(page, dismissOf(toast));
        await expect(toast).toHaveCount(0);
        for (const other of shown) await expect(other).toBeVisible();
        await expectAllReadable(page, shown);
      }
    });
  }
}

test('Open on the create error works beside the other notices, and only the PR toast stays open on the next screen', async ({ page }) => {
  const [stale, error, pr] = await showTogether(page, toasts);
  await expectAllReadable(page, [stale, error, pr]);
  await tapCentre(page, openOf(error));
  await expect(page.getByTestId('node-list')).toHaveCount(0);
  await expect(page.getByText('Created agent').first()).toBeVisible();
  await expect(stale).toHaveCount(0);
  await expect(error).toHaveCount(0);
  await expect(pr).toBeVisible();
});

test('a sheet covers every open notice', async ({ page }) => {
  const shown = await showTogether(page, toasts);
  await page.getByTestId(`mesh-actions-${node.mesh_id}`).click();
  await settledBox(page.getByRole('dialog'));
  for (const toast of shown) {
    expect(await paintedOver(toast, '.sheet-wrap'), 'the sheet should cover the notice').toBe(true);
  }
});

test('taps outside the notices and their focus rings reach the list, also where a dismissed notice was', async ({ page }) => {
  const shown = await showTogether(page, toasts);
  const boxes = await boxesApart(shown);
  const { width } = page.viewportSize()!;
  const outsideRing = FOCUS_RING_REACH + 2;
  const [highest, lowest] = [boxes[0], boxes[boxes.length - 1]];
  const points = [
    ...boxes.flatMap(box => [TOAST_MARGIN - outsideRing, width - TOAST_MARGIN + outsideRing]
      .map(x => ({ x, y: box.y + box.height / 2 }))),
    { x: width / 2, y: highest.y - outsideRing },
    { x: width / 2, y: lowest.y + lowest.height + outsideRing },
  ];
  const list = page.getByTestId('node-list');
  await list.evaluate(element => element.addEventListener('click', event => {
    event.stopPropagation();
    element.dataset.taps = String(Number(element.dataset.taps ?? 0) + 1);
  }, true));
  const expectListGetsTap = async (x: number, y: number, count: number) => {
    await putRowUnder(list, y);
    await page.touchscreen.tap(x, y);
    await expect(list, `the list should get the tap at ${x}, ${y}`).toHaveAttribute('data-taps', String(count));
  };
  for (const [index, { x, y }] of points.entries()) await expectListGetsTap(x, y, index + 1);
  for (const toast of shown) {
    await expect(toast).toBeVisible();
    await tapCentre(page, dismissOf(toast));
    await expect(toast).toHaveCount(0);
  }
  await expectListGetsTap(width / 2, lowest.y + lowest.height - 1, points.length + 1);
});

for (const percent of [100, 150]) {
  test(`notices taller than a small phone scroll into reach at ${percent}% text`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    if (percent !== 100) await setTextSize(page, percent);
    server.replies['/api/nodes/create'] = {
      json: { ...wire('create_node_outcome_start_failed'), start_error: LONG_START_ERROR },
    };
    const shown = await showTogether(page, toasts);
    const [stale, error, pr] = shown;
    const boxes = await boxesApart(shown);
    const floor = (await mainNav(page).boundingBox())!.y;
    expect(boxes.reduce((total, box) => total + box.height, 0), 'the notices should not fit').toBeGreaterThan(floor);

    for (const toast of shown) {
      expect(await textStaysInside(toast), 'the text should stay inside its notice').toBe(true);
      const edges = [(box: Span) => box.y, (box: Span) => box.y + box.height];
      for (const edge of edges) {
        const reached = await swipeIntoView(page, error, async () => ({ y: edge((await toast.boundingBox())!), height: 0 }));
        expect(reached, 'both ends of the notice should be reachable').toBe(true);
      }
      for (const control of await toast.locator('a, button').all()) {
        await control.focus();
        expect(await hasRoomForFocusRing(control), 'the focus ring should not be cut off').toBe(true);
      }
    }

    const reach = async (toast: Locator, control: Locator) => {
      expect(await swipeIntoView(page, error, async () => (await control.boundingBox())!), 'the button should be reachable').toBe(true);
      expect(await paintedOver(control, await selectorOf(toast)), 'nothing should cover the button').toBe(true);
    };
    for (const toast of [stale, pr]) {
      await reach(toast, dismissOf(toast));
      await tapCentre(page, dismissOf(toast));
      await expect(toast).toHaveCount(0);
      await expect(error).toBeVisible();
    }
    await reach(error, dismissOf(error));
    await reach(error, openOf(error));
    await tapCentre(page, openOf(error));
    await expect(page.getByTestId('node-list')).toHaveCount(0);
    await expect(page.getByText('Created agent').first()).toBeVisible();
  });
}

test('the PR-created toast follows the screen it is shown on', async ({ page }) => {
  const toast = await createPullRequest(page);
  const withoutNav = await settledBox(toast);
  expect(withoutNav.y + withoutNav.height, 'a screen without navigation keeps the toast at its bottom edge').toBe(844 - 16);
  expect(withoutNav.height, 'a one-line toast should stay compact').toBeLessThanOrEqual(ONE_LINE_TOAST_MAX_PX);

  await page.getByTestId('changes-back').click();
  await page.getByRole('button', { name: 'Squash and merge' }).click();
  await settledBox(page.getByRole('dialog', { name: 'Confirm squash merge' }));
  expect(await paintedOver(toast, '.sheet-wrap'), 'the merge sheet should cover the toast').toBe(true);
  await page.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.locator('.appbar').getByRole('button', { name: 'Details', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('node-list')).toBeVisible();
  await expectToastAboveNav(page, toast);
  await page.getByRole('button', { name: 'Usage', exact: true }).click();
  await expect(page.getByText('Pro plan').first()).toBeVisible();
  await expectToastAboveNav(page, toast);

  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(page.getByTestId('node-list')).toBeVisible();
  server.replies['/api/nodes'] = 'unreachable';
  await refetchNodes(page);
  await expect(page.getByTestId('stale-notice')).toBeVisible();
  await expect(page.getByTestId('offline-overlay')).toHaveCount(0);
  await expectToastAboveNav(page, toast);
});

test('the pull indicator stays between the app bar and the list', async ({ page }) => {
  const list = page.getByTestId('node-list');
  const indicator = page.getByTestId('pull-indicator');
  const strip = page.getByTestId('summary-strip');
  const search = page.getByRole('searchbox', { name: 'Search agents' });
  const appBar = page.locator('.appbar');
  const atRest = await settledBox(strip);

  const expectIndicatorInItsOwnSpace = async () => {
    const box = await settledBox(indicator);
    const bar = (await appBar.boundingBox())!;
    expect(box.y, 'the indicator should start below the app bar').toBeGreaterThanOrEqual(bar.y + bar.height);
    for (const [name, content] of [['list', list], ['summary strip', strip], ['search field', search]] as const) {
      expect(box.y + box.height, `the indicator should end above the ${name}`).toBeLessThanOrEqual((await content.boundingBox())!.y);
    }
    return box;
  };

  const cdp = await page.context().newCDPSession(page);
  const start = { x: 195, y: 400 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
  const tops: number[] = [];
  for (let distance = 20; distance <= 190; distance += 10) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...start, y: start.y + distance }] });
    tops.push((await settledBox(strip)).y);
    if (await indicator.isVisible()) await expectIndicatorInItsOwnSpace();
  }
  await expect(indicator).toHaveText('Release to refresh');
  const steps = tops.slice(1).map((top, index) => top - tops[index]);
  expect(Math.max(...steps), 'the list should follow the finger without a jump').toBeLessThanOrEqual(5);
  expect(Math.min(...steps), 'the list should never move back during the pull').toBeGreaterThanOrEqual(0);

  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/nodes', async route => {
    await answered;
    await route.fallback();
  });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(indicator.getByLabel('Loading')).toBeVisible();
  const refreshing = await expectIndicatorInItsOwnSpace();

  await list.evaluate(element => { element.scrollTop = 200; });
  expect(await settledBox(indicator), 'the indicator should not scroll with the list').toEqual(refreshing);
  await list.evaluate(element => { element.scrollTop = 0; });

  answer();
  await expect(indicator).toHaveCount(0);
  expect(await settledBox(strip), 'the list should return to its place').toEqual(atRest);
});
