import { test, expect, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { collectPageErrors } from '../../scripts/ui-shot-errors.mjs';
import { openSettingsFromTitleBar } from './utils/title-bar';
import type { NetworkStatus } from '../../src/types/generated/NetworkStatus';
import type { CertChainStatus } from '../../src/types/generated/CertChainStatus';
import type { PreferencesHealth } from '../../src/types/generated/PreferencesHealth';

const remoteNetworkStatus = {
  lan_exposure_enabled: true,
  port: 1992,
  tls_active: true,
  exposed_interfaces: [{ address: '192.168.1.20:1992', tls: true }],
} satisfies NetworkStatus;

const remoteCertStatus = {
  root_fingerprint_sha256: 'aa'.repeat(32),
  leaf_fingerprint_sha256: 'bb'.repeat(32),
  leaf_issuer: 'Buildmesh test root',
  valid_until: '2030-01-01T00:00:00Z',
  root_generation: 0,
  cert_path: '/tmp/buildmesh-ca.der',
} satisfies CertChainStatus;

const corruptPreferencesHealth = {
  status: 'corrupt',
  preferences_directory: '/home/user/.buildmesh',
  corruption: {
    reason: 'invalid_json',
    detail: 'Fixture truncated settings JSON',
    path: '/home/user/.buildmesh/preferences.json',
    byte_len: 512,
    backup_available: true,
    backup_path: '/home/user/.buildmesh/preferences.backup.json',
  },
} satisfies PreferencesHealth;

const remoteFixtures = {
  ...defaultFixtures,
  get_network_status: remoteNetworkStatus,
  get_cert_chain_status: remoteCertStatus,
};

async function openMockApp(page: Page, fixtures: object = defaultFixtures) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript(fixtures));
  const diagnostics = collectPageErrors(page);
  await page.goto('/');
  return diagnostics;
}

async function settleRender(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => setTimeout(() => requestAnimationFrame(() => resolve()), 0));
  }));
}

async function expectNoFixtureFailure(page: Page) {
  await expect(page.getByText(/Unmocked IPC command|Couldn't load/)).toHaveCount(0);
}

test('settings matrix renders every registered pane with fixture content', async ({ page }) => {
  const diagnostics = await openMockApp(page);
  await openSettingsFromTitleBar(page);
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(dialog).toBeVisible();
  const tabs = await page.evaluate(async () => {
    const { SETTINGS_TABS } = await import('../../src/components/AppSettings/settingsUtils.ts');
    return SETTINGS_TABS.map(tab => ({ id: tab.id, label: tab.label }));
  });
  expect(tabs.length).toBeGreaterThanOrEqual(7);
  for (const tab of tabs) {
    await test.step(`settings pane ${tab.id}`, async () => {
      await dialog.getByRole('tab', { name: tab.label, exact: true }).click();
      const pane = dialog.getByRole('tabpanel', { name: tab.label, exact: true });
      await expect(pane).toBeVisible();
      await settleRender(page);
      await expect(pane).not.toBeEmpty();
      if (tab.id === 'data') await expect(pane.getByTestId('settings-data-recovery')).toBeVisible();
      await expectNoFixtureFailure(page);
    });
  }
  await diagnostics.assertHealthy();
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 900, height: 600 }]) {
  test(`settings dialog keeps one shell size and fixed chrome at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(buildInitScript(defaultFixtures));
    const diagnostics = collectPageErrors(page);
    await page.goto('/');
    await openSettingsFromTitleBar(page);
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(dialog).toBeVisible();
    const scroller = dialog.getByTestId('settings-pane-scroller');
    await expect(scroller).toHaveCSS('overflow-y', 'auto');
    await expect(scroller).toHaveCSS('scrollbar-gutter', 'stable');

    const tabs = await page.evaluate(async () => {
      const { SETTINGS_TABS } = await import('../../src/components/AppSettings/settingsUtils.ts');
      return SETTINGS_TABS.map(tab => ({ id: tab.id, label: tab.label }));
    });
    let shell: { x: number; y: number; width: number; height: number } | null = null;
    for (const tab of tabs) {
      await test.step(`shell stays fixed on ${tab.id}`, async () => {
        await dialog.getByRole('tab', { name: tab.label, exact: true }).click();
        const pane = dialog.getByRole('tabpanel', { name: tab.label, exact: true });
        await expect(pane).toBeVisible();
        await settleRender(page);
        if (tab.id === 'data') await expect(pane.getByTestId('settings-data-recovery')).toBeVisible();
        const bounds = await dialog.boundingBox();
        expect(bounds, `dialog bounds for ${tab.id}`).not.toBeNull();
        if (!shell) shell = bounds!;
        for (const edge of ['x', 'y', 'width', 'height'] as const) {
          expect(Math.abs(bounds![edge] - shell[edge]), `${edge} changed on ${tab.id}`).toBeLessThanOrEqual(0.5);
        }
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.y).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
        expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
      });
    }

    await dialog.getByRole('tab', { name: 'General', exact: true }).click();
    await settleRender(page);
    const chromeBefore = {
      header: await dialog.locator('#app-settings-title').boundingBox(),
      nav: await dialog.getByRole('tablist').boundingBox(),
      scroller: await scroller.boundingBox(),
    };
    const overflow = await scroller.evaluate(element => ({ client: element.clientHeight, scroll: element.scrollHeight }));
    expect(overflow.scroll).toBeGreaterThan(overflow.client);
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await settleRender(page);
    expect(await scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const chromeAfter = {
      header: await dialog.locator('#app-settings-title').boundingBox(),
      nav: await dialog.getByRole('tablist').boundingBox(),
      scroller: await scroller.boundingBox(),
    };
    for (const part of ['header', 'nav', 'scroller'] as const) {
      expect(chromeAfter[part], `${part} bounds`).not.toBeNull();
      for (const edge of ['x', 'y', 'width', 'height'] as const) {
        expect(
          Math.abs(chromeAfter[part]![edge] - chromeBefore[part]![edge]),
          `${part}.${edge} moved while the pane scrolled`,
        ).toBeLessThanOrEqual(0.5);
      }
    }
    await diagnostics.assertHealthy();
  });
}

test('probe matrix navigates every registered destination through the command palette', async ({ page }) => {
  const diagnostics = await openMockApp(page);
  await page.locator('#mesh-item-name-1').click();
  const search = page.getByTestId('titlebar-command-search');
  const groups = page.getByTestId('command-omnibar-tool-groups');
  const destinations = await page.evaluate(async () => {
    const { PROBE_TAB_ORDER, PROBE_TAB_DEFINITIONS } = await import('../../src/lib/probeContext.ts');
    return PROBE_TAB_ORDER.map(tab => ({ tab, label: PROBE_TAB_DEFINITIONS[tab].label }));
  });
  expect(destinations.length).toBeGreaterThanOrEqual(14);
  for (const destination of destinations) {
    await test.step(`probe destination ${destination.tab}`, async () => {
      await search.click();
      await groups.getByRole('button', { name: destination.label, exact: true }).click();
      await expect(page.getByTestId('probe-context-title')).toHaveText(destination.label);
      const body = page.locator('#probe-tab-panel');
      await expect(body).toBeVisible();
      await settleRender(page);
      await expect(body.locator('.animate-spin')).toHaveCount(0);
      expect(await body.evaluate(element => element.childElementCount)).toBeGreaterThan(0);
      await expectNoFixtureFailure(page);
    });
  }
  await diagnostics.assertHealthy();
});

test('circuits matrix opens the probe surface and full editor', async ({ page }) => {
  const diagnostics = await openMockApp(page);
  await page.locator('#mesh-item-name-1').click();
  await page.getByTestId('titlebar-command-search').click();
  await page.getByTestId('command-omnibar-tool-groups').getByRole('button', { name: 'Circuits', exact: true }).click();
  await expect(page.getByTestId('probe-context-title')).toHaveText('Circuits');
  await settleRender(page);
  await page.getByRole('tab', { name: 'Manage', exact: true }).click();
  await expect(page.getByTestId('circuit-row')).toContainText('Issue review loop');
  await page.getByTestId('circuit-edit-flow-101').click();
  const overlay = page.getByTestId('circuit-editor-overlay');
  await expect(overlay).toBeVisible();
  await settleRender(page);
  await expect(overlay.getByText('Loading circuit…')).toHaveCount(0);
  await expectNoFixtureFailure(page);
  await diagnostics.assertHealthy();
});

test('remote access matrix renders every available QR surface', async ({ page }) => {
  const diagnostics = await openMockApp(page, remoteFixtures);
  await page.getByTestId('titlebar-overflow').click();
  await page.getByTestId('titlebar-overflow-remote-access').click();
  const dialog = page.getByRole('dialog', { name: 'Remote Access', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('remote-access-connect-qr')).toBeVisible({ timeout: 15000 });
  const surfaces = [
    ['connect', 'remote-access-connect-qr'],
    ['android-app', 'remote-access-android-app-qr'],
    ['install-android', 'remote-access-install-android-qr'],
    ['install-ios', 'remote-access-install-ios-qr'],
  ] as const;
  for (const [tab, surface] of surfaces) {
    await test.step(`remote access ${tab}`, async () => {
      await dialog.getByTestId(`remote-access-tab-${tab}`).click();
      await expect(dialog.getByTestId(surface)).toBeVisible();
      await expect(dialog.getByTestId(surface).locator('img')).toBeVisible();
    });
  }
  await expectNoFixtureFailure(page);
  await diagnostics.assertHealthy();
});

test('empty mesh creation leads into the canvas spawn menu', async ({ page }) => {
  const mesh = defaultFixtures.list_meshes[0];
  const diagnostics = await openMockApp(page, {
    ...defaultFixtures,
    list_meshes: [],
    list_agent_nodes: [],
    pick_mesh_folder: { name: mesh.name, path: mesh.path },
    create_mesh: mesh,
  });
  await page.getByRole('button', { name: 'New mesh', exact: true }).click();
  const createDialog = page.getByRole('dialog', { name: 'New mesh', exact: true });
  await createDialog.getByRole('button', { name: 'Choose folder…' }).click();
  await createDialog.getByRole('button', { name: 'Create mesh', exact: true }).click();
  await expect(createDialog).toBeHidden();
  await page.getByTestId('canvas-empty-spawn-agent').click();
  const spawnDialog = page.getByRole('dialog', { name: 'Spawn agent', exact: true });
  await expect(spawnDialog).toBeVisible();
  await expect(spawnDialog.getByText(mesh.name, { exact: true })).toBeVisible();
  await expect(spawnDialog.getByTestId('canvas-spawn-menu-provider-error')).toHaveCount(0);
  await expectNoFixtureFailure(page);
  await diagnostics.assertHealthy();
});

test('corrupt settings fixture renders the named recovery error state', async ({ page }) => {
  const diagnostics = await openMockApp(page, {
    ...defaultFixtures,
    get_preferences_health: corruptPreferencesHealth,
  });
  await openSettingsFromTitleBar(page);
  const panel = page.getByTestId('preferences-corruption');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Fixture truncated settings JSON');
  await expect(panel.getByTestId('preferences-restore')).toBeVisible();
  await expectNoFixtureFailure(page);
  await diagnostics.assertHealthy();
});
