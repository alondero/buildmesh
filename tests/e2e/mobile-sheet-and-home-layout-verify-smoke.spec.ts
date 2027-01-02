import { expect, test, type Locator, type Page } from '@playwright/test';
import type { LaunchTarget } from '../../src/types/generated/LaunchTarget';
import type { SpawnConfiguration } from '../../src/types/generated/SpawnConfiguration';
import {
  mesh, openCreatePr, openNewNodeSheet, openNodeDetails, openPhone, openStartReview, questionNode, readyNode, settled, wire,
  type Replies, type Theme,
} from './utils/phone';

const TALL = { width: 390, height: 844 };
const SHORT = { width: 360, height: 480 };
const LOW = { width: 390, height: 450 };
const SUBPIXEL = 0.5;

test.use({ viewport: TALL, hasTouch: true, isMobile: true });

const providers = wire('providers');
const saved = providers.find((row: { configuration?: object }) => row.configuration);
const manyConfigurations = Array.from({ length: 20 }, (_, index) => ({
  ...saved, id: `launch/${index}`, configuration: { ...saved.configuration, id: `launch/${index}`, name: `Saved agent ${index + 1}` },
}));
const [pull] = wire('pulls_feed').items;
const mergeable = { ...pull, head_ref: wire('git_branch').branch, mergeable: true, mergeable_state: 'clean' };
const step = { node_id: 'verdict', role: 'Review', attempt: 2, status: 'unverified' };
const circuitRun = {
  node_id: readyNode.id, run_id: 7, blueprint_name: 'Review Blueprint', state: 'running', revision: 12, step,
  review: { round: 2, max_rounds: 3, verdict: null, summary: null },
  needs_you: [
    { kind: 'unverified', actions: ['completed', 'recheck'] },
    { kind: 'approval', actions: [] },
  ].map(need => ({
    ...need, step, detail: null, starts_next_review: false, ends_review: false, review_again: false, agent_node_id: null,
  })),
};
const lastRound = { ...circuitRun, needs_you: circuitRun.needs_you.map(need => ({ ...need, ends_review: true })) };
const reviews = {
  [`/api/nodes/${readyNode.id}/reviews`]: {
    json: [{ circuit_id: null, name: 'Built-in Review Blueprint' }, { circuit_id: 9, name: 'Team review' }],
  },
};

const edges = (target: Locator) => target.evaluate(element => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return { left, right, top, bottom };
});

const scrollerOf = (sheet: Locator) => sheet.evaluateHandle(panel =>
  [panel, ...panel.querySelectorAll('*')].find(element =>
    element.tagName !== 'TEXTAREA' && ['auto', 'scroll'].includes(getComputedStyle(element).overflowY))!);

const actionRow = (sheet: Locator) => sheet.locator('.sheet-actions');

function gapsBetween(boxes: { top: number; bottom: number }[]) {
  return boxes.slice(1).map((box, index) => Math.round(box.top - boxes[index].bottom));
}

async function expectLabelsApart(sheet: Locator) {
  const labels = await sheet.locator('label').evaluateAll(all => all.map(label => {
    const text = document.createRange();
    text.selectNodeContents(label.firstChild!);
    return Math.round(label.lastElementChild!.getBoundingClientRect().top - text.getBoundingClientRect().bottom);
  }));
  expect(labels, 'the gap between a label and its control').toEqual(labels.map(() => 6));
}

const openMenu = async (page: Page) => {
  await page.getByTestId(`mesh-spawn-${mesh.id}-menu`).click();
  return page.getByRole('dialog', { name: 'Choose a launch configuration' });
};

const openCircuitDecision = (button: string | RegExp) => async (page: Page) => {
  await openNodeDetails(page);
  await page.getByTestId('circuit-run-panel').getByRole('button', { name: button }).click();
  return page.getByRole('dialog');
};

const byName = (role: 'button' | 'textbox' | 'searchbox', name: string) => (sheet: Locator) => sheet.getByRole(role, { name });
const longMenu: Replies = { '/api/providers': { json: [...providers, ...manyConfigurations] } };

const sheets: {
  name: string; replies?: Replies; cancel?: string; open: (page: Page) => Promise<Locator>; focused: (sheet: Locator) => Locator;
}[] = [
  { name: 'New Agent Node', replies: longMenu, open: openNewNodeSheet, focused: byName('button', 'Cancel') },
  { name: 'the launch menu', replies: longMenu, open: openMenu, focused: byName('button', 'Cancel') },
  { name: 'Start review', replies: reviews, open: openStartReview, focused: byName('button', 'Cancel') },
  { name: 'Create Pull Request', open: openCreatePr, focused: byName('textbox', 'Base Ref') },
  {
    name: 'Saved prompts',
    replies: { '/api/prompts': { json: wire('saved_prompts') } },
    open: async page => {
      await page.getByRole('button', { name: 'Capture', exact: true }).click();
      await page.getByRole('button', { name: /prompt/i }).first().click();
      const sheet = page.getByRole('dialog', { name: 'Saved prompts' });
      await expect(sheet.getByTestId('prompt-item-prompt-review')).toBeVisible();
      return sheet;
    },
    focused: byName('searchbox', 'Search prompts'),
  },
  {
    name: 'Confirm squash merge',
    replies: { [`/api/meshes/${mesh.id}/pulls`]: { json: { ...wire('pulls_feed'), items: [mergeable] } } },
    open: async page => {
      await openNodeDetails(page);
      await page.getByRole('button', { name: 'Squash and merge' }).click();
      return page.getByRole('dialog', { name: 'Confirm squash merge' });
    },
    focused: byName('button', 'Cancel'),
  },
  {
    name: 'a Circuit Run approval', cancel: 'Back', replies: { '/api/circuit-runs': { json: [circuitRun] } },
    open: openCircuitDecision('Approve…'), focused: byName('button', 'Back'),
  },
  {
    name: 'a Circuit Run statement', cancel: 'Back', replies: { '/api/circuit-runs': { json: [circuitRun] } },
    open: openCircuitDecision(/completed|done/i), focused: sheet => sheet.getByRole('textbox'),
  },
];

for (const { name, replies, cancel = 'Cancel', open, focused } of sheets) {
  test(`${name} ends in an action row that starts with ${cancel}`, async ({ page }) => {
    await openPhone(page, { theme: 'dark', textScalePercent: 150, replies });
    const sheet = await open(page);
    await settled(sheet);
    await expect(focused(sheet), 'the control that has the focus when the sheet opens').toBeFocused();
    expect(await (await scrollerOf(sheet)).evaluate(element => element.scrollTop), 'the sheet should open at its top').toBe(0);
    await expectLabelsApart(sheet);

    for (const size of [TALL, SHORT]) {
      await page.setViewportSize(size);
      await settled(sheet);
      const controls = await sheet.evaluate(element => {
        const panel = element.getBoundingClientRect();
        return [...element.querySelectorAll<HTMLElement>('button, input, select, textarea')]
          .map(control => ({ label: control.textContent, box: control.getBoundingClientRect() }))
          .map(({ label, box }) => ({ label, left: box.left, right: panel.right - box.right, width: box.width, fromBottom: panel.bottom - box.bottom }));
      });
      const row = controls.filter(control => Math.abs(control.fromBottom - controls.at(-1)!.fromBottom) < 1);
      expect(row[0], `the first control of the last row at ${size.height}px`)
        .toEqual({ label: cancel, left: 20, right: expect.any(Number), width: row.at(-1)!.width, fromBottom: 20 });
      expect(row.at(-1)!.right, 'the row should fill the sheet').toBe(20);
      if (row.length > 1) expect(row[1].left - row[0].left - row[0].width).toBe(8);
      await expect(byName('button', cancel)(sheet)).toBeInViewport({ ratio: 1 });
    }

    const [first] = await sheet.locator('button:enabled, input:enabled, select:enabled, textarea:enabled').all();
    await first.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(sheet.locator(':focus'), 'Shift+Tab should stay in the sheet').toHaveCount(1);
    await page.keyboard.press('Tab');
    await expect(first).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  });
}

for (const { name, replies, open } of sheets) {
  test(`the scrolling part of ${name} ends above the action row`, async ({ page }) => {
    await openPhone(page, { theme: 'dark', textScalePercent: 150, replies });
    const sheet = await open(page);
    for (const size of [TALL, SHORT, LOW]) {
      await page.setViewportSize(size);
      await settled(sheet);
      const end = await (await scrollerOf(sheet)).evaluate(element => element.getBoundingClientRect().bottom);
      expect.soft(end, `the end of the scrolling part at ${size.width}x${size.height}`)
        .toBeLessThanOrEqual((await edges(actionRow(sheet))).top + SUBPIXEL);
    }
  });
}

const textAreas: { name: string; replies?: Replies; open: (page: Page) => Promise<Locator> }[] = [
  { name: 'Create Pull Request', open: openCreatePr },
  {
    name: 'a refused Circuit Run statement',
    replies: {
      '/api/circuit-runs': { json: [lastRound] },
      [`/api/circuit-runs/${circuitRun.run_id}/outcome`]: { status: 409, json: { error: 'The run has moved on' } },
    },
    open: async page => {
      const sheet = await openCircuitDecision('End the review')(page);
      await sheet.getByRole('button', { name: 'Confirm' }).click();
      await expect(sheet.getByRole('alert')).toBeVisible();
      return sheet;
    },
  },
];
for (const { name, replies, open } of textAreas) {
  test(`the action row never covers the text area of ${name}`, async ({ page }) => {
    await page.setViewportSize(LOW);
    await openPhone(page, { theme: 'dark', textScalePercent: 150, replies });
    const sheet = await open(page);
    await settled(sheet);
    const text = sheet.locator('textarea');
    await text.click();
    await page.keyboard.type(Array.from({ length: 12 }, (_, line) => `line ${line + 1}`).join('\n'));
    expect(await text.evaluate(element => element.scrollHeight - element.clientHeight), 'the text should be longer than its field').toBeGreaterThan(0);

    const scroller = await scrollerOf(sheet);
    const range = await scroller.evaluate(element => element.scrollHeight - element.clientHeight);
    expect(range, 'the sheet should scroll').toBeGreaterThan(0);
    for (const [place, top] of Object.entries({ start: 0, middle: range / 2, end: range })) {
      await scroller.evaluate((element, scrollTop) => { element.scrollTop = scrollTop; }, top);
      await settled(sheet);
      const { bottom } = await scroller.evaluate(element => element.getBoundingClientRect());
      const hits = await text.evaluate((element, end) => {
        const box = element.getBoundingClientRect();
        const [first, last] = [Math.max(0, box.top) + 2, Math.min(end, box.bottom) - 2];
        return first > last ? [] : [first, (first + last) / 2, last]
          .map(y => document.elementFromPoint(box.left + box.width / 2, y) === element);
      }, bottom);
      expect.soft(hits, `the top, middle and bottom of the visible text area at the ${place} of the scroll range`).toEqual([true, true, true]);
    }
  });
}

for (const { name, replies, open, focused } of sheets) {
  test(`the action row never covers the focused control of ${name}`, async ({ page }) => {
    await page.setViewportSize(SHORT);
    await openPhone(page, { theme: 'dark', textScalePercent: 150, replies });
    const sheet = await open(page);
    await settled(sheet);
    await expect(focused(sheet)).toBeFocused();
    do {
      const control = sheet.locator(':focus');
      if (!await control.evaluate(element => element.matches('textarea, .sheet-actions *'))) {
        const { top, bottom } = await edges(control);
        const ring = await control.evaluate(element => {
          const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(element);
          return outlineStyle === 'none' ? 0 : parseFloat(outlineWidth) + parseFloat(outlineOffset);
        });
        expect(top - ring, 'the focused control should start inside the sheet').toBeGreaterThanOrEqual((await edges(sheet)).top - SUBPIXEL);
        expect(bottom + ring, 'the focused control should end above the action row')
          .toBeLessThanOrEqual((await edges(actionRow(sheet))).top + SUBPIXEL);
      }
      await page.keyboard.press('Tab');
    } while (!await focused(sheet).evaluate(element => element === document.activeElement));
  });
}

test('a sheet without an action row keeps the space below its last control', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 360 });
  await openPhone(page, { theme: 'dark', textScalePercent: 150 });
  await page.getByTestId(`mesh-actions-${mesh.id}`).click();
  const sheet = page.getByRole('dialog', { name: `Actions for ${mesh.name}` });
  await settled(sheet);
  const scrolled = await (await scrollerOf(sheet)).evaluate(element => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  expect(scrolled, 'the sheet should scroll').toBeGreaterThan(0);
  await settled(sheet);
  const last = await edges(sheet.getByRole('button').last());
  expect((await edges(sheet)).bottom - last.bottom).toBeGreaterThanOrEqual(20);
});

const reviewStates: { name: string; replies: Replies; act?: (sheet: Locator) => Promise<unknown>; shows: string }[] = [
  { name: 'the choices load', replies: { [`/api/nodes/${readyNode.id}/reviews`]: 'unanswered' }, shows: 'Loading review choices…' },
  { name: 'the launch configurations load', replies: { ...reviews, '/api/providers': 'unanswered' }, shows: 'Loading launch configurations…' },
  { name: 'the launch configurations failed', replies: { ...reviews, '/api/providers': { status: 500, json: { error: 'busy' } } }, shows: 'Retry launch configurations' },
  { name: 'the built-in review is chosen', replies: reviews, shows: 'Review rounds' },
  { name: 'a saved Circuit is chosen', replies: reviews, act: sheet => sheet.getByLabel('Review Circuit').selectOption('9'), shows: 'The agent must be running.' },
];
for (const { name, replies, act, shows } of reviewStates) {
  test(`the parts of Start review are spaced equally while ${name}`, async ({ page }) => {
    await openPhone(page, { theme: 'dark', textScalePercent: 150, replies });
    const sheet = await openStartReview(page, { providersReported: !('/api/providers' in replies) });
    await act?.(sheet);
    await expect(sheet.getByText(shows)).toBeVisible();
    await settled(sheet);
    const parts = await Promise.all((await sheet.locator('h2, label, p').all()).map(edges));
    expect(gapsBetween(parts)).toEqual(parts.slice(1).map(() => 12));
    await expectLabelsApart(sheet);
    const buttons = await Promise.all(['Cancel', 'Start review'].map(button => edges(byName('button', button)(sheet))));
    expect(buttons[1].left - buttons[0].right, 'the gap between the two buttons').toBe(8);
  });
}

const target = {
  id: 'claude', harness_id: 'claude', harness_name: 'Claude Code', provider_name: 'Anthropic',
  models: ['claude-opus', 'claude-sonnet'].map(id => ({ id, name: `${id} with a long name`, surface: 'anthropic' as const, efforts: null })),
  efforts: ['low', 'high', 'max'], manual_model: false, supports_model: true, supports_model_effort_discovery: false,
  supports_extra_args: true, supports_agent: true, route_attached: false,
} satisfies LaunchTarget;
const configurations = ['Careful reviewer', 'Fast fixer for small changes'].map((name, index) => ({
  id: `launch/${index}`, name, spawn_option_id: target.id, harness_id: target.harness_id,
  model: 'claude-opus', effort: 'max', extra_args: '--verbose',
})) satisfies SpawnConfiguration[];
const launchSettings: Replies = {
  '/api/launch-configurations': { json: configurations },
  '/api/launch-targets': { json: [target] },
};

const openLaunchSettings = async (page: Page) => {
  const sheet = await openNewNodeSheet(page);
  await sheet.getByRole('button', { name: 'Manage Launch Configurations' }).click();
  await expect(sheet.getByRole('button', { name: 'Edit Careful reviewer' })).toBeVisible();
  return sheet;
};
const openDeleteDialog = async (page: Page, sheet: Locator) => {
  await sheet.getByRole('button', { name: 'Delete' }).click();
  return page.getByRole('dialog', { name: 'Delete Launch Configuration?' });
};

function textsOf(view: Locator) {
  return view.evaluate(root => [...root.querySelectorAll<HTMLElement>('*')]
    .filter(element => element.checkVisibility() && !element.closest('option, [aria-hidden]')
      && (element.matches('input, select') || [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent!.trim())))
    .map(element => {
      const box = element.getBoundingClientRect();
      const parent = element.parentElement!.getBoundingClientRect();
      return {
        text: element.getAttribute('aria-label') ?? element.closest('label')?.firstChild?.textContent ?? element.textContent,
        size: parseFloat(getComputedStyle(element).fontSize),
        fits: element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1
          || getComputedStyle(element).display === 'inline',
        inside: box.left >= Math.max(0, parent.left - 1) && box.right <= Math.min(innerWidth, parent.right + 1),
      };
    }));
}

test('the embedded launch settings follow the phone text size', async ({ page }) => {
  const views: Record<number, Record<string, Awaited<ReturnType<typeof textsOf>>>> = { 100: {}, 150: {} };
  for (const textScalePercent of [100, 150]) {
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      await openPhone(page, { theme: 'dark', textScalePercent, replies: launchSettings });
      const sheet = await openLaunchSettings(page);
      const read = async (view: string, root: Locator) => {
        await settled(root);
        const texts = await textsOf(root);
        expect.soft(texts.filter(text => !text.fits || !text.inside), `cut off in ${view} at ${width}px and ${textScalePercent}%`).toEqual([]);
        expect.soft(await (await scrollerOf(sheet)).evaluate(element => element.scrollWidth - element.clientWidth), `${view} should not scroll sideways`).toBe(0);
        views[textScalePercent][`${view} at ${width}px`] = texts;
      };
      await read('the list', sheet);
      await sheet.getByRole('button', { name: 'Edit Careful reviewer' }).click();
      await read('the form', sheet);
      await sheet.getByRole('button', { name: 'Model', exact: true }).click();
      await read('the model list', sheet);
      await page.keyboard.press('Escape');
      await read('the delete dialog', await openDeleteDialog(page, sheet));
    }
  }
  for (const [view, texts] of Object.entries(views[100])) {
    expect.soft(views[150][view].map(({ text, size }) => ({ text, size })), view)
      .toEqual(texts.map(({ text, size }) => ({ text, size: size * 1.5 })));
  }
});

test('Escape in the delete dialog keeps the launch settings and their unsaved changes', async ({ page }) => {
  await openPhone(page, { theme: 'dark', replies: launchSettings });
  const sheet = await openLaunchSettings(page);
  await sheet.getByRole('button', { name: 'Edit Careful reviewer' }).click();
  const name = sheet.getByRole('textbox', { name: 'Name' });
  await name.fill('Renamed reviewer');
  const dialog = await openDeleteDialog(page, sheet);
  await expect(byName('button', 'Cancel')(dialog)).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(sheet, 'the sheet below the dialog').toBeVisible();
  await expect(name).toHaveValue('Renamed reviewer');
  await expect(byName('button', 'Delete')(sheet), 'the button that opened the dialog').toBeFocused();

  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});

test('Start review focuses Cancel and closes on Escape on every opening', async ({ page }) => {
  await openPhone(page, { theme: 'dark', replies: reviews });
  const sheet = await openStartReview(page);
  for (const opening of ['first', 'second']) {
    if (opening === 'second') await page.getByRole('button', { name: 'Start review…' }).click();
    await expect(sheet.getByLabel('Review Circuit')).toBeVisible();
    await expect(sheet.getByLabel('Reviewer launch configuration')).toBeEnabled();
    await settled(sheet);
    await expect(byName('button', 'Cancel')(sheet), `the focus after the choices load on the ${opening} opening`).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet, `the sheet after Escape on the ${opening} opening`).toHaveCount(0);
  }
});

for (const textScalePercent of [100, 150]) {
  test(`a long default launch name stays inside its pull request card at ${textScalePercent}%`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    const longNames = providers.map((row: { id: string }) =>
      row.id === mesh.default_provider ? { ...row, label: 'Company gateway via Claude Code' } : row);
    await openPhone(page, { theme: 'dark', textScalePercent, replies: { '/api/providers': { json: longNames } } });
    await page.getByTestId(`mesh-actions-${mesh.id}`).click();
    await page.getByTestId('mesh-sheet-pulls').click();
    const card = page.getByRole('article').filter({ has: page.getByTestId(`pr-spawn-${pull.number}`) });
    const label = card.getByText('Company gateway via Claude Code');
    await expect(label).toBeVisible();
    await settled(card);

    const content = await edges(card.locator('p').first());
    const toggle = await edges(card.getByTestId(`pr-spawn-${pull.number}-menu`));
    expect.soft(toggle.right, 'the button should end inside the card').toBeLessThanOrEqual(content.right + SUBPIXEL);
    expect.soft(Math.min(toggle.right - toggle.left, toggle.bottom - toggle.top), 'the menu half of the button').toBeGreaterThanOrEqual(44);
    expect.soft(await label.evaluate(element => ({
      cut: element.scrollWidth > element.clientWidth, textOverflow: getComputedStyle(element).textOverflow,
    })), 'the label').toEqual({ cut: true, textOverflow: 'ellipsis' });
    expect.soft(await page.locator('.list-scroll').evaluate(element => element.scrollWidth - element.clientWidth), 'the list should not scroll sideways').toBe(0);
  });
}

for (const width of [360, 390]) {
  test(`the launch settings have a small logo and separate delete buttons at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openPhone(page, { theme: 'dark', replies: launchSettings });
    const sheet = await openLaunchSettings(page);
    await settled(sheet);
    const heading = sheet.getByRole('heading', { name: target.harness_name });
    const logo = await edges(heading.locator('xpath=preceding-sibling::*'));
    expect.soft([logo.right - logo.left, logo.bottom - logo.top], 'the size of the harness logo').toEqual([16, 16]);
    expect.soft(await heading.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return text.getClientRects().length;
    }), 'the lines of the harness name').toBe(1);

    await sheet.getByRole('button', { name: 'Edit Careful reviewer' }).click();
    const dialog = await openDeleteDialog(page, sheet);
    await settled(dialog);
    const [cancel, remove] = await Promise.all(['Cancel', 'Delete'].map(name => edges(byName('button', name)(dialog))));
    expect.soft(remove.left - cancel.right, 'the gap between Cancel and Delete').toBe(8);
    expect.soft(remove.top, 'the two buttons should share a row').toBe(cancel.top);
  });
}

test('the headings of both launch lists look the same', async ({ page }) => {
  await openPhone(page, { theme: 'dark' });
  const looks = [];
  for (const open of [openMenu, openNewNodeSheet]) {
    const sheet = await open(page);
    await settled(sheet);
    const group = sheet.getByRole('region', { name: 'claude' });
    const [heading, row] = await Promise.all([group.getByRole('heading'), group.getByRole('button')].map(edges));
    looks.push(await group.getByRole('heading').evaluate((element, toRow) => {
      const { color, fontSize, fontWeight, letterSpacing, textTransform } = getComputedStyle(element);
      return { color, fontSize, fontWeight, letterSpacing, textTransform, toRow };
    }, row.top - heading.bottom));
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  }
  expect(looks[1]).toEqual(looks[0]);
});

for (const [name, open] of [['the launch menu', openMenu], ['New Agent Node', openNewNodeSheet]] as const) {
  test(`the rows and the groups of ${name} are 8px apart`, async ({ page }) => {
    await openPhone(page, { theme: 'dark', replies: longMenu });
    const sheet = await open(page);
    await settled(sheet);
    const groups = await Promise.all((await sheet.getByRole('region').all()).map(async group => ({
      box: await edges(group), rows: await Promise.all((await group.getByRole('button').all()).map(edges)),
    })));
    expect(groups.length).toBeGreaterThan(1);
    expect(Math.max(...groups.map(({ rows }) => rows.length))).toBeGreaterThan(1);
    for (const [index, { rows }] of groups.entries()) {
      expect(gapsBetween(rows)).toEqual(rows.slice(1).map(() => 8));
      if (index > 0) expect(gapsBetween([groups[index - 1].rows.at(-1)!, groups[index].box])).toEqual([8]);
    }
  });
}

for (const theme of ['dark', 'light'] as Theme[]) {
  test(`everything on the Agents home shares its side edges in the ${theme} theme`, async ({ page }) => {
    const question = questionNode(['Yes', 'No']);
    const problem = { ...readyNode, id: 24, name: 'broken-build', status: 'error' };
    const quiet = { ...mesh, id: mesh.id + 1, name: 'quiet-service' };
    await openPhone(page, {
      theme,
      replies: {
        '/api/meshes': { json: [mesh, quiet] },
        '/api/nodes': { json: [readyNode, question, problem] },
        '/api/usage': { json: wire('usage') },
      },
    });
    const list = page.getByTestId('node-list');
    await expect(list.getByText('No other agents in this mesh')).toBeVisible();
    const boxes: Record<string, Locator> = {
      'the filters': page.getByTestId('summary-strip'),
      'the search field': page.getByRole('searchbox'),
      'the attention card': page.getByTestId(`attn-card-${question.id}`),
      'the problem card': list.locator('.problem-item'),
      'a mesh row': page.getByTestId(`node-${readyNode.id}`),
    };
    await settled(list);
    const sides: Record<string, number[]> = {};
    for (const [name, box] of Object.entries(boxes)) {
      const { left, right } = await edges(box);
      sides[name] = [left, right];
    }
    expect(sides).toEqual(Object.fromEntries(Object.keys(boxes).map(name => [name, [8, 382]])));

    const starts = await list.locator('.section-heading, .mesh-note').evaluateAll(all => all.map(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const swatch = element.querySelector('.section-swatch');
      return { text: element.textContent, left: Math.round((swatch ?? range).getBoundingClientRect().left) };
    }));
    expect(starts).toHaveLength(5);
    expect(starts).toEqual(starts.map(({ text }) => ({ text, left: 8 })));

    await page.setViewportSize({ width: 800, height: 844 });
    await settled(list);
    const row = await edges(boxes['a mesh row']);
    const destinations = await Promise.all((await page.locator('.mobile-nav button').all()).map(edges));
    expect([row.left, row.right], 'the wide list and the navigation should share their side edges')
      .toEqual([destinations[0].left, destinations.at(-1)!.right]);
    await page.setViewportSize({ width: 390, height: 844 });

    const radius = (target: Locator) => target.evaluate(element => getComputedStyle(element).borderTopLeftRadius);
    expect(await radius((await openMenu(page)).and(page.locator('.sheet'))), 'the sheet radius').toBe('12px');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Usage', exact: true }).click();
    expect(await radius(page.getByRole('region', { name: 'Claude subscription usage' })), 'the usage card radius').toBe('10px');
  });
}
