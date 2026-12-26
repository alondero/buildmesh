import { expect, test, type Locator, type Page } from '@playwright/test';
import { mesh, openCreatePr, openPhone, questionNode, readyNode, settled, worktreeNode, type Theme } from './utils/phone';

const WIDTHS = [390, 360];
const TARGET = 44;
const CHOICES = [
  'Yes',
  'Keep the current limit and log a warning after the last attempt',
  'packages/upload-queue/src/retry/exponential-backoff-configuration.ts',
];

test.use({ viewport: { width: WIDTHS[0], height: 800 }, hasTouch: true, isMobile: true });

async function atEachWidth(page: Page, check: () => Promise<void>) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    await settled(page.locator('html'));
    await check();
    await expectNothingPastTheSides(page, width);
  }
}

async function expectTouchTarget(target: Locator, name: string) {
  await target.scrollIntoViewIfNeeded();
  await settled(target);
  const { width, height, tappable } = await target.evaluate(element => {
    const box = element.getBoundingClientRect();
    const points = [[0.5, 0.5], [0.5, 0], [0.5, 1], [0, 0.5], [1, 0.5]].map(([x, y]) => [
      box.left + 1 + x * (box.width - 2),
      box.top + 1 + y * (box.height - 2),
    ]);
    return {
      width: box.width,
      height: box.height,
      tappable: points.every(([x, y]) => element.contains(document.elementFromPoint(x, y))),
    };
  });
  const at = `${name} at ${target.page().viewportSize()!.width}px`;
  expect.soft(width, `${at} should be wide enough`).toBeGreaterThanOrEqual(TARGET);
  expect.soft(height, `${at} should be high enough`).toBeGreaterThanOrEqual(TARGET);
  expect.soft(tappable, `${at} should take taps up to its edges`).toBe(true);
}

async function expectNothingPastTheSides(page: Page, width: number) {
  const { scrolling, cutOff } = await page.evaluate(screenWidth => ({
    scrolling: [document.documentElement, ...document.querySelectorAll('.list-scroll, .sheet')]
      .filter(element => element.scrollWidth > element.clientWidth)
      .map(element => `${element.className} ${element.scrollWidth}`),
    cutOff: [...document.querySelectorAll('button, input, select, textarea, a')]
      .filter(element => {
        const { left, right } = element.getBoundingClientRect();
        return left < 0 || right > screenWidth;
      })
      .map(element => element.getAttribute('aria-label') ?? element.textContent),
  }), width);
  expect.soft(scrolling, `nothing should scroll sideways at ${width}px`).toEqual([]);
  expect.soft(cutOff, `every control should be on screen at ${width}px`).toEqual([]);
}

async function pressKey(target: Locator, key: string) {
  await target.focus();
  await target.press(key);
}

function firstLineMiddle(text: Locator) {
  return text.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { top, height } = range.getClientRects()[0];
    return top + height / 2;
  });
}

function textIsCentred(target: Locator) {
  return target.evaluate(element => {
    const box = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    return Math.abs(text.left + text.width / 2 - box.left - box.width / 2) <= 1
      && Math.abs(text.top + text.height / 2 - box.top - box.height / 2) <= 1;
  });
}

for (const theme of ['dark', 'light'] as Theme[]) {
  for (const textScalePercent of [100, 150]) {
    test.describe(`${theme} theme, ${textScalePercent}% text`, () => {
      const open = (page: Page, nodes: unknown[] = [readyNode, worktreeNode]) =>
        openPhone(page, { theme, textScalePercent, replies: { '/api/nodes': { json: nodes } } });

      test('both halves of New agent are 44px targets', async ({ page }) => {
        await open(page);
        const start = page.getByTestId(`mesh-spawn-${mesh.id}`);
        const menu = page.getByTestId(`mesh-spawn-${mesh.id}-menu`);
        await expect(start).toHaveText('New agent');
        await atEachWidth(page, async () => {
          await expectTouchTarget(start, 'New agent');
          await expectTouchTarget(menu, 'the launch menu button');
        });

        for (const activate of [() => start.tap(), () => pressKey(start, 'Enter')]) {
          await activate();
          await expect(page.getByRole('heading', { name: 'New idea' })).toBeVisible();
          await page.getByRole('button', { name: 'Agents', exact: true }).click();
        }
        const sheet = page.getByRole('dialog', { name: 'Choose a launch configuration' });
        for (const activate of [() => menu.tap(), () => pressKey(menu, 'Enter')]) {
          await activate();
          await expect(sheet).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(sheet).toHaveCount(0);
        }
      });

      test('the suggested answers on an attention card are 44px targets', async ({ page }) => {
        const node = questionNode(CHOICES);
        await open(page, [node]);
        const choices = page.getByTestId(`attn-choice-${node.id}`);
        await expect(choices).toHaveText(CHOICES);
        await atEachWidth(page, async () => {
          for (const [index, choice] of CHOICES.entries()) await expectTouchTarget(choices.nth(index), choice);
          expect.soft(await textIsCentred(choices.first()), 'a one-word answer should be centred').toBe(true);
        });

        const reply = page.getByRole('textbox', { name: 'Reply or give direction' });
        for (const [index, activate] of [
          () => choices.first().tap(),
          () => pressKey(choices.nth(1), 'Enter'),
        ].entries()) {
          await activate();
          await expect(reply).toHaveValue(CHOICES[index]);
          await page.getByRole('button', { name: 'Back', exact: true }).click();
        }
      });

      test('the Dictate chip is a 44px target', async ({ page }) => {
        await page.addInitScript(() => {
          class Recognition {
            onend: (() => void) | null = null;
            start() {}
            stop() { this.onend?.(); }
            abort() {}
          }
          Object.assign(window, { SpeechRecognition: Recognition });
        });
        await open(page);
        await page.getByRole('button', { name: 'Capture', exact: true }).click();
        const chip = page.getByTestId('dictate-prompt');
        await expect(chip).toHaveText('Dictate');
        await atEachWidth(page, () => expectTouchTarget(chip, 'Dictate'));

        await chip.tap();
        await expect(chip).toHaveAccessibleName('Stop dictating');
        await expectTouchTarget(chip, 'Stop');
        await pressKey(chip, 'Enter');
        await expect(chip).toHaveAccessibleName('Dictate prompt');
      });

      test('the Copy buttons of an agent page are 44px targets', async ({ page, context }) => {
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await open(page);
        const copied = () => page.evaluate(() => navigator.clipboard.readText());
        for (const { node, buttons } of [
          { node: worktreeNode, buttons: [['Copy branch name', worktreeNode.worktree_name], ['Copy worktree path', worktreeNode.worktree_path]] },
          { node: readyNode, buttons: [['Copy repository path', readyNode.path]] },
        ]) {
          await page.getByTestId(`node-${node.id}`).click();
          const copy = (name: string) => page.getByRole('button', { name, exact: true });
          await expect(copy(buttons[0][0])).toBeVisible();
          await atEachWidth(page, async () => {
            for (const [name] of buttons) await expectTouchTarget(copy(name), name);
          });
          if (node === worktreeNode) {
            const label = await firstLineMiddle(page.locator('dt', { hasText: 'Branch' }));
            const value = await firstLineMiddle(page.getByText(worktreeNode.worktree_name, { exact: true }));
            expect.soft(Math.abs(label - value), 'the Branch label should be level with its value').toBeLessThanOrEqual(3);
          }
          for (const [name, value] of buttons) {
            for (const activate of [() => copy(name).tap(), () => pressKey(copy(name), 'Enter')]) {
              await page.evaluate(() => navigator.clipboard.writeText(''));
              await activate();
              await expect.poll(copied, `${name} should copy its value`).toBe(value);
            }
          }
          await page.getByRole('button', { name: 'Back', exact: true }).click();
        }
      });

      test('the whole row of a settings switch toggles it', async ({ page }) => {
        await page.addInitScript(() => {
          Object.assign(window, { Notification: class { static permission = 'granted'; } });
        });
        await open(page);
        await page.getByTestId('open-settings').click();
        for (const [name, note] of [
          ['Reduce motion', /^Stops pulses/],
          ['Agent needs you', /^Show a browser notification/],
        ] as const) {
          const input = page.getByRole('switch', { name, exact: true });
          const row = page.locator('.settings-switch-row').filter({ has: page.getByRole('switch', { name, exact: true }) });
          await expect(input).not.toBeChecked();
          await atEachWidth(page, () => expectTouchTarget(row, `the ${name} row`));

          const { width, height } = (await row.boundingBox())!;
          const places = {
            title: row.getByText(name, { exact: true }),
            note: row.getByText(note),
            box: input,
          };
          let checked = false;
          const expectToggled = async (place: string) => {
            checked = !checked;
            await expect.soft(input, `${name}: ${place} should toggle it`).toBeChecked({ checked, timeout: 5000 });
            checked = await input.isChecked();
          };
          for (const [place, target] of Object.entries(places)) {
            await target.tap();
            await expectToggled(place);
          }
          for (const [place, position] of Object.entries({
            'gap beside the box': { x: width - 24 - 6, y: height / 2 },
            'top left corner': { x: 2, y: 2 },
            'top right corner': { x: width - 2, y: 2 },
            'bottom left corner': { x: 2, y: height - 2 },
            'bottom right corner': { x: width - 2, y: height - 2 },
          })) {
            await row.tap({ position });
            await expectToggled(place);
          }
          await pressKey(input, 'Space');
          await expectToggled('the space bar');
        }
        if (textScalePercent === 100) {
          await page.setViewportSize({ width: 844, height: 390 });
          for (const name of ['Reduce motion', 'Agent needs you']) {
            const row = page.locator('.settings-switch-row').filter({ has: page.getByRole('switch', { name, exact: true }) });
            await expectTouchTarget(row, `the ${name} row`);
          }
        }
      });

      test('the base branch field of the Create PR sheet is a 44px target', async ({ page }) => {
        await open(page);
        const sheet = await openCreatePr(page);
        const base = sheet.getByRole('textbox', { name: 'Base Ref' });
        const title = sheet.getByRole('textbox', { name: 'Title' });
        await atEachWidth(page, () => expectTouchTarget(base, 'the base branch field'));

        await title.focus();
        await base.tap();
        await expect(base).toBeFocused();
        await base.press('End');
        await page.keyboard.type('-2');
        await expect(base).toHaveValue('main-2');
        await title.focus();
        await page.keyboard.press('Shift+Tab');
        await expect(base).toBeFocused();
      });
    });
  }
}

test('a tap on the row of a disabled switch leaves it off', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { Notification: class { static permission = 'denied'; } });
  });
  await openPhone(page, { theme: 'dark' });
  await page.getByTestId('open-settings').click();
  const input = page.getByRole('switch', { name: 'Agent needs you', exact: true });
  const row = page.locator('.settings-switch-row').filter({ has: input });
  await expect(input).toBeDisabled();
  const { width, height } = (await row.boundingBox())!;
  for (const x of [2, width / 2, width - 12]) {
    await row.tap({ position: { x, y: height / 2 }, force: true });
    await expect(input).not.toBeChecked();
  }
});
