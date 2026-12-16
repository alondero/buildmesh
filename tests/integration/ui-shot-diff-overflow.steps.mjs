import { expect } from '@playwright/test';

const LONG_LINE = `const token = "${'a'.repeat(720)}";`;
const ESCAPED_LONG_LINE = LONG_LINE.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const DIFF_RESPONSE = {
  files: [
    {
      path: 'src/long.ts',
      status: 'modified',
      old_path: null,
      additions: 1,
      deletions: 0,
      binary: false,
      large: false,
      old_bytes: 0,
      new_bytes: LONG_LINE.length,
      hunks: [
        {
          old_start: 0,
          old_lines: 0,
          new_start: 1,
          new_lines: 1,
          old_highlighted: '',
          new_highlighted: '',
          lines: [
            { line_type: 'add', content: LONG_LINE, old_num: null, new_num: 1 },
          ],
          lines_highlighted: [
            `<span class="token string">${ESCAPED_LONG_LINE}</span>`,
          ],
        },
      ],
    },
  ],
};

function measureLongLine(page) {
  return page.evaluate((longLine) => {
    const dialog = document.querySelector('[role="dialog"]');
    const content = [...document.querySelectorAll('span')].find((el) => el.textContent === longLine);
    if (!dialog || !content) return { found: false };
    const dialogRect = dialog.getBoundingClientRect();
    const contentRect = content.getBoundingClientRect();
    return {
      found: true,
      dialogRight: dialogRect.right,
      contentRight: contentRect.right,
      contentWidth: contentRect.width,
      scrollWidth: content.scrollWidth,
      clientWidth: content.clientWidth,
      overflowX: getComputedStyle(content).overflowX,
      documentScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  }, LONG_LINE);
}

function scrollLongLine(page) {
  return page.evaluate((longLine) => {
    const content = [...document.querySelectorAll('span')].find((el) => el.textContent === longLine);
    if (!content) return -1;
    content.scrollLeft = 64;
    return content.scrollLeft;
  }, LONG_LINE);
}

async function expectContainedLongLine(page, mode) {
  const metrics = await measureLongLine(page);
  expect(metrics.found, `${mode}: long line rendered`).toBe(true);
  expect(metrics.documentScrollWidth, `${mode}: document remains within the 900px viewport`).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(metrics.contentRight, `${mode}: long-line content stays inside the diff dialog`).toBeLessThanOrEqual(metrics.dialogRight + 1);
  expect(metrics.scrollWidth, `${mode}: long-line overflow is captured inside the row`).toBeGreaterThan(metrics.clientWidth + 1);
  expect(await scrollLongLine(page), `${mode}: row overflow scrolls horizontally`).toBeGreaterThan(0);
}

export default async function ({ page, mock }) {
  await mock.on('diff_node_file_against_base', DIFF_RESPONSE);
  await page.locator('#mesh-item-name-1').click();
  await page.evaluate(async () => {
    const { useAgentNodeStore } = await import('../../src/stores/agentNodeStore.ts');
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    useAgentNodeStore.getState().setActiveNode(1);
    useUIStore.getState().openDiff({
      view: 'file',
      source: 'base',
      nodeId: 1,
      meshId: 1,
      rootPath: '/home/user/buildmesh',
      filePath: 'src/long.ts',
    });
  });

  const dialog = page.getByRole('dialog', { name: 'Changes since this agent branched from its base' });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await measureLongLine(page)).found, { timeout: 30_000 }).toBe(true);

  await expectContainedLongLine(page, 'unified');

  const toggle = page.getByTestId('diff-view-toggle');
  await toggle.click();
  await expect(toggle).toContainText('Split', { timeout: 30_000 });
  await expect.poll(async () => (await measureLongLine(page)).found, { timeout: 30_000 }).toBe(true);
  await expectContainedLongLine(page, 'split');

  await toggle.click();
  await expect(toggle).toContainText('Unified', { timeout: 30_000 });
  await expect.poll(async () => (await measureLongLine(page)).found, { timeout: 30_000 }).toBe(true);
  await expectContainedLongLine(page, 'unified after round trip');

  console.log('PASS: long unified and split diff lines stay inside the 900px dialog and scroll horizontally at the row boundary');
}
