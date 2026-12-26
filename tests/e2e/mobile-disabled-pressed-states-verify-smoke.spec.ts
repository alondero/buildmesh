import { expect, test, type Locator, type Page } from '@playwright/test';
import { paintedContrast } from './utils/painted-contrast';
import { mesh, openCreatePr, openPhone, readyNode, settled, type Replies, type Theme } from './utils/phone';

test.use({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });

type Look = { fill: string; border: string; label: string; opacity: string };

async function lookOf(control: Locator): Promise<Look> {
  await settled(control);
  return control.evaluate(element => {
    const { backgroundColor, borderTopColor, color, opacity } = getComputedStyle(element);
    return { fill: backgroundColor, border: borderTopColor, label: color, opacity };
  });
}

function paint(page: Page, colours: Omit<Look, 'opacity'>): Promise<Look> {
  return page.evaluate(({ fill, border, label }) => {
    const sample = document.body.appendChild(document.createElement('i'));
    Object.assign(sample.style, { backgroundColor: fill, border: `1px solid ${border}`, color: label });
    const style = getComputedStyle(sample);
    const look = { fill: style.backgroundColor, border: style.borderTopColor, label: style.color, opacity: '1' };
    sample.remove();
    return look;
  }, colours);
}

const EMPTIED = { fill: 'transparent', border: 'var(--border)', label: 'var(--text-faint)' };
const FILLED = { fill: 'var(--surface-3)', border: 'var(--border)', label: 'var(--text-faint)' };

async function expectDisabled(control: Locator, enabled: Look, wanted: typeof EMPTIED, name: string) {
  await expect(control).toBeDisabled();
  const look = await lookOf(control);
  expect.soft(look, `the disabled ${name}`).toEqual(await paint(control.page(), wanted));
  expect.soft(look.label, `the label of the disabled ${name} should differ from the enabled one`).not.toBe(enabled.label);
  expect.soft(await paintedContrast(control), `the label of the disabled ${name}`).toBeGreaterThanOrEqual(4.5);
}

async function lookWhilePressed(page: Page, control: Locator) {
  await control.scrollIntoViewIfNeeded();
  await settled(control);
  const { x, y, width, height } = (await control.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  const look = await lookOf(control);
  await page.mouse.move(0, 0);
  await page.mouse.up();
  return look;
}

const verdict = { node_id: 'verdict', role: 'Review', attempt: 2, status: 'unverified' };
const checkpointRun = {
  node_id: readyNode.id, run_id: 7, blueprint_name: 'Review Blueprint', state: 'running', revision: 12, step: verdict,
  review: { round: 2, max_rounds: 3, verdict: null, summary: null },
  needs_you: [{
    kind: 'unverified', step: verdict, detail: null, actions: ['completed', 'recheck'],
    starts_next_review: false, ends_review: false, review_again: false, agent_node_id: null,
  }],
};

for (const theme of ['dark', 'light'] as Theme[]) {
  test.describe(`${theme} theme`, () => {
    const open = (page: Page, replies: Replies = {}) => openPhone(page, { theme, replies });

    test('a disabled ghost button loses its fill and does not react to a press', async ({ page }) => {
      await open(page);
      await page.getByTestId('open-settings').click();
      const button = page.getByTestId('settings-switch-desktop');
      const other = page.getByTestId('settings-forget');
      const enabled = await lookOf(other);
      await expectDisabled(button, enabled, EMPTIED, 'ghost button');
      const disabled = await lookOf(button);
      expect(await lookWhilePressed(page, button), 'a press should not change the disabled button').toEqual(disabled);

      await page.getByLabel('Switch desktop', { exact: true }).fill('https://192.168.1.20:2992/');
      await expect(button).toBeEnabled();
      expect(await lookOf(button)).toEqual(enabled);
      expect(enabled).toEqual(await paint(page, { fill: 'var(--surface-2)', border: 'var(--border)', label: 'var(--text-dim)' }));
      expect(await lookWhilePressed(page, button)).toEqual({ ...enabled, fill: (await paint(page, FILLED)).fill });
    });

    test('the Create PR sheet shows its fields and Cancel as disabled while it submits', async ({ page }) => {
      await open(page, { [`/api/meshes/${mesh.id}/pr`]: 'unanswered' });
      const sheet = await openCreatePr(page);
      const base = sheet.getByRole('textbox', { name: 'Base Ref' });
      const title = sheet.getByTestId('pr-title');
      const body = sheet.getByTestId('pr-body');
      const cancel = sheet.getByRole('button', { name: 'Cancel' });
      await title.fill('Retry uploads after a timeout');
      await sheet.getByTestId('pr-submit').focus();
      const enabled = await lookOf(title);
      expect(enabled).toEqual(await paint(page, { fill: 'var(--surface-2)', border: 'var(--border-strong)', label: 'var(--text)' }));
      expect(await lookOf(base)).toEqual(enabled);
      expect(await lookOf(body)).toEqual(enabled);
      const enabledCancel = await lookOf(cancel);

      await sheet.getByTestId('pr-submit').click();
      await expect(sheet.getByTestId('pr-submit')).toHaveText('Creating…');
      await expectDisabled(base, enabled, FILLED, 'base branch field');
      await expectDisabled(title, enabled, FILLED, 'title field');
      await expectDisabled(body, enabled, FILLED, 'body field');
      expect.soft(await paintedContrast(body, '::placeholder'), 'the placeholder of the disabled body field').toBeGreaterThanOrEqual(4.5);
      await expectDisabled(cancel, enabledCancel, EMPTIED, 'Cancel button');
    });

    test('the Capture fields read as disabled while an agent starts', async ({ page }) => {
      await open(page, { '/api/nodes/create': 'unanswered' });
      await page.getByRole('button', { name: 'Capture', exact: true }).click();
      const idea = page.getByRole('textbox', { name: 'Your idea' });
      const select = page.getByRole('combobox', { name: 'Work in' });
      await idea.fill('Retry uploads after a timeout');
      const start = page.getByRole('button', { name: 'Start working on this' });
      await start.focus();
      const enabled = await lookOf(select);
      const enabledIdea = await lookOf(idea);
      await start.click();
      await expect(page.getByRole('button', { name: 'Starting agent…' })).toBeVisible();
      await expectDisabled(select, enabled, FILLED, 'mesh select');
      await expectDisabled(idea, enabledIdea, FILLED, 'idea field');
    });

    test('the reply box reads as disabled while a reply is sent', async ({ page }) => {
      await open(page, { [`/api/nodes/${readyNode.id}/input`]: 'unanswered' });
      await page.getByTestId(`node-${readyNode.id}`).click();
      const reply = page.getByRole('textbox', { name: 'Reply or give direction' });
      await reply.fill('Add a test for the timeout');
      const send = page.getByRole('button', { name: 'Send reply' });
      await send.focus();
      const enabled = await lookOf(reply);
      await send.click();
      await expect(page.getByRole('button', { name: 'Sending…' })).toBeVisible();
      await expectDisabled(reply, enabled, FILLED, 'reply box');
    });

    test('the buttons of a Circuit Run that needs you stay readable while it is checked again', async ({ page }) => {
      await open(page, { '/api/circuit-runs': { json: [checkpointRun] }, '/api/circuit-runs/7/outcome': 'unanswered' });
      await page.getByTestId(`node-${readyNode.id}`).click();
      const need = page.getByTestId('circuit-need-unverified');
      const recheck = need.getByRole('button', { name: /check again/i });
      const enabled = await lookOf(recheck);
      await recheck.click();
      await expectDisabled(recheck, enabled, { ...EMPTIED, fill: 'var(--surface)' }, 'Check again button');
      await expectDisabled(page.getByRole('button', { name: 'Cancel run' }), enabled, EMPTIED, 'Cancel run button');
    });

    test('an unavailable launch row loses its fill and keeps its reason readable', async ({ page }) => {
      await open(page);
      await page.getByTestId(`mesh-spawn-${mesh.id}-menu`).click();
      const sheet = page.getByRole('dialog', { name: 'Choose a launch configuration' });
      const row = sheet.getByRole('button', { name: /^Unavailable agent · Default/ });
      const available = sheet.getByRole('button', { name: /^Saved agent/ });
      const enabled = await lookOf(available);
      expect(enabled).toEqual(await paint(page, { fill: 'var(--surface-2)', border: 'var(--border)', label: 'var(--text)' }));
      await expectDisabled(row, enabled, EMPTIED, 'launch row');
      const reason = row.getByText('Missing executable');
      expect.soft((await lookOf(reason)).label, 'the reason').toBe((await paint(page, { ...EMPTIED, label: 'var(--text-dim)' })).label);
      expect.soft(await paintedContrast(reason), 'the reason').toBeGreaterThanOrEqual(4.5);
    });

    test('a disabled icon button looks different from an enabled one', async ({ page }) => {
      await open(page);
      const button = page.getByTestId('open-settings');
      const enabled = await lookOf(button);
      await button.evaluate(element => { (element as HTMLButtonElement).disabled = true; });
      await expectDisabled(button, enabled, EMPTIED, 'icon button');
    });

    test('a pressed row of the mesh actions sheet changes its fill', async ({ page }) => {
      await open(page);
      await page.getByTestId(`mesh-actions-${mesh.id}`).click();
      const rows = page.getByTestId('mesh-actions-sheet').locator('.sheet button');
      await expect(rows).toHaveCount(4);
      const rest = await paint(page, { fill: 'var(--surface-2)', border: 'transparent', label: 'var(--text)' });
      for (const row of await rows.all()) expect(await lookOf(row)).toEqual(rest);
      expect(await lookWhilePressed(page, rows.first())).toEqual({ ...rest, fill: (await paint(page, FILLED)).fill });
    });
  });
}
