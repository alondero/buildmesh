import { test, expect } from '@playwright/test';
import { expandMeshCards } from './utils/state-waits';
import { installBootDiagnostics } from './utils/boot-diagnostics';
import { openSettingsFromTitleBar } from './utils/title-bar';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import reviewerPickerFixtures from '../integration/ui-shot-node-review.fixtures.mjs';
import type { ProviderInfo } from '../../src/types/generated/ProviderInfo';

const SMOKE_MESH_ID = 99001;
const SMOKE_NODE_ID = 99002;
const SMOKE_MESH_NAME = 'verify-smoke';
const SMOKE_NODE_NAME = 'smoke-node';

const SMOKE_FIXTURES = {
  // State recovery (issue #1537). Fixtured rather than left to the mock's
  // unmocked-command fallback so the smoke run actually renders the Data &
  // Diagnostics pane — a pane that renders empty proves far less than one
  // that renders with real content at every viewport and theme.
  get_state_recovery_info: {
    app_data_dir: 'C:/temp/verify-smoke-profile',
    snapshot_dir: 'C:/temp/verify-smoke-profile/snapshots',
    schema_version: 46,
    snapshot_count: 1,
    retention: 3,
    pending_restore: false,
    notice: null,
  },
  list_state_snapshots: [
    {
      path: 'C:/temp/verify-smoke-profile/snapshots/20260717T000000Z-manual.bmsnap',
      file_name: '20260717T000000Z-manual.bmsnap',
      kind: 'manual',
      created_at: '2026-07-17T00:00:00Z',
      schema_version: 46,
      size_bytes: 2048,
      redacted: false,
    },
  ],
  check_state_integrity: {
    ok: true,
    scope: 'quick',
    checked_at: '2026-07-17T00:00:00Z',
    message: 'The database passed a quick check.',
  },
  list_meshes: [
    {
      id: SMOKE_MESH_ID,
      name: SMOKE_MESH_NAME,
      path: 'C:/temp/verify-smoke',
      layout: 'grid',
      position: 0,
      created_at: '2026-07-17T00:00:00Z',
      build_command: null,
      run_command: null,
      model: null,
      effort: null,
      use_worktree: true,
      worktree_mode: 'perNode',
      default_provider: null,
      base_ref: 'origin/main',
      scratchpad: '',
      sandbox: false,
      pre_spawn_pool_size: 1,
      color: '#6366f1',
    },
  ],
  list_agent_nodes: [
    {
      id: SMOKE_NODE_ID,
      mesh_id: SMOKE_MESH_ID,
      name: SMOKE_NODE_NAME,
      path: 'C:/temp/verify-smoke',
      branch: 'origin/main',
      env: 'Windows',
      provider: 'anthropic',
      cli_session_id: null,
      worktree_name: null,
      use_worktree: true,
      source_issue: null,
      source_pr: null,
      head_repo_owner: null,
      head_repo_clone_url: null,
      source_pr_pinned_sha: null,
      created_at: '2026-07-17T00:00:00Z',
      status: 'running',
      position: 0,
    },
  ],
  get_default_provider: 'anthropic',
  list_providers: [
    { id: 'anthropic', name: 'Claude', description: 'Anthropic Claude Code', icon: null, available: true, kind: 'cwrap' },
  ],
  get_app_preferences: { default_provider: 'anthropic', minimax_api_key_set: false, google_cloud_project: null },
  // The smoke run is not the hub, so it opens no DevTools port (issue #2836).
  // Fixtured so the app-chrome banner reads a status instead of warning about
  // an unmocked IPC command.
  get_devtools_status: { port: null, source: 'off' },
  get_provider_accounts: [],
  get_network_status: { lan_exposure_enabled: false, bound_port: 1992, realized_binds: [] },
  auto_resume_agent_nodes: [],
  is_agent_running: false,
  is_attention_pending: false,
  get_git_status: { files: [], total: 0, summary: { total: 0, added: 0, modified: 0, deleted: 0 } },
  get_open_pr_for_node: { pr: null, remote_state: 'unknown' },
  get_open_pr_remote_state_for_node: 'unknown',
  get_mesh_pool_count: 0,
};

for (const size of [{ width: 900, height: 600 }, { width: 1280, height: 800 }, { width: 1920, height: 1080 }]) {
  for (const theme of ['dark', 'light']) {
    for (const reducedMotion of ['no-preference', 'reduce'] as const) {
      const exerciseSettingsInteractions = theme === 'dark' && reducedMotion === 'no-preference';
      test(`desktop polish ${size.width}x${size.height} ${theme} motion=${reducedMotion}${exerciseSettingsInteractions ? ' with settings interactions' : ''}`, async ({ page }, testInfo) => {
        await page.setViewportSize(size);
        await page.emulateMedia({ reducedMotion });
        await page.addInitScript({ content: buildInitScript({
          ...SMOKE_FIXTURES,
          list_providers: [{
            id: 'anthropic', label: 'Claude Code', harness_id: 'anthropic',
            group_key: 'anthropic', is_proxied: false, provider_id: null,
            color: '#00d4ff', icon: 'anthropic', resumable: true, runtime: 'windows',
            capabilities: {
              harness_id: 'anthropic', background_inference: null,
              supports_resume: true, auto_resume_on_startup: false,
              requires_attention_hook: false, attention_capability: { kind: 'none' },
              supports_passive_turn_watcher: false, produces_readable_transcript: false,
              supports_model_override: false, supports_model_effort_discovery: false, supports_effort_override: false,
              supports_extra_args: false, supports_agent: false, supports_prefill: false,
              is_plain_terminal: false, effort_control: { kind: 'none' }, available_on: ['windows'],
            },
          } satisfies ProviderInfo],
          get_keyed_first_class_catalog: [], get_provider_pairings: [],
          get_pairing_verifications: [], list_device_sessions: [],
          get_coordinator_status: { enabled: false, has_token: false },
          list_spawn_configurations: [], get_launch_targets: [],
          compatible_providers_for_harness: [],
          list_agent_nodes: [
            { ...SMOKE_FIXTURES.list_agent_nodes[0], status: 'suspended', cli_session_id: 'captured-session' },
            { ...SMOKE_FIXTURES.list_agent_nodes[0], id: SMOKE_NODE_ID + 1, name: 'failed-node', status: 'error' },
          ],
        }) });
        await page.addInitScript(theme => localStorage.setItem('buildmesh.theme', theme), theme);
        const boot = installBootDiagnostics(page);
        const disclosure = page.getByRole('button', { name: 'Choose provider', exact: true });
        try {
          boot.mark('goto-start');
          await page.goto('/');
          boot.mark('goto-returned');
          await page.mouse.move(size.width - 1, size.height - 1);
          const colour = page.getByRole('button', { name: /^Change mesh colour for / });
          const reorder = page.getByRole('button', { name: /^Reorder / });
          const resume = page.getByRole('button', { name: `Resume ${SMOKE_NODE_NAME}`, exact: true });
          const restart = page.getByRole('button', { name: 'Restart failed-node', exact: true });
          const close = page.getByRole('button', { name: `Delete ${SMOKE_NODE_NAME}`, exact: true });
          for (const control of [colour, reorder, resume, restart, close, disclosure]) {
            await expect(control).toBeVisible();
            const bounds = await control.boundingBox();
            expect(bounds?.width).toBeGreaterThanOrEqual(24);
            expect(bounds?.height).toBeGreaterThanOrEqual(24);
            await expect(control).toHaveAttribute('title', /.+/);
            expect(await control.evaluate(element => getComputedStyle(element).opacity)).toBe('1');
          }
          boot.mark('controls-visible');
        } catch (error) {
          const report = await boot.report();
          await testInfo.attach('boot-diagnostics', {
            body: JSON.stringify(report, null, 2),
            contentType: 'application/json',
          });
          throw error;
        }
        await disclosure.click();
        await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Escape');
        await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
        await expect(disclosure).toBeFocused();

        await openSettingsFromTitleBar(page);
        const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
        const tabs = dialog.getByRole('tab');
        // Derived from the live tab count rather than pinned to an index: this
        // asserts that `ArrowUp`/`End` wrap to the *last* tab, which is the
        // behaviour. Hard-coding the last index re-breaks every time the
        // Settings modal gains a tab (issue #1537 added "Data & Diagnostics").
        const tabCount = await tabs.count();
        const last = tabCount - 1;
        await expect(tabs.nth(0)).toBeFocused();
        for (const [key, index] of [['ArrowUp', last], ['ArrowDown', 0], ['End', last], ['Home', 0], ['ArrowDown', 1]] as const) {
          await page.keyboard.press(key);
          await expect(tabs.nth(index)).toBeFocused();
          await expect(tabs.nth(index)).toHaveAttribute('aria-selected', 'true');
          await expect(dialog.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
          await expect(dialog.getByRole('tabpanel')).toHaveAttribute('id', await tabs.nth(index).getAttribute('aria-controls') ?? 'missing');
          await expect(dialog.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', await tabs.nth(index).getAttribute('id') ?? 'missing');
        }
        if (exerciseSettingsInteractions) {
          for (let index = 0; index < tabCount; index++) {
            await tabs.nth(index).click();
            await page.keyboard.press('Tab');
            await expect(dialog.getByRole('tabpanel')).toBeFocused();
            for (let step = 0; step < 150; step++) {
              await page.keyboard.press('Tab');
              const focus = await page.evaluate(() => {
                const element = document.activeElement;
                const pane = element?.closest('[role="tabpanel"]');
                return { role: element?.getAttribute('role'), inside: !!element?.closest('[role="dialog"]'), hidden: !!element?.closest('[hidden], [inert]'), pane: pane?.getAttribute('aria-labelledby') };
              });
              expect(focus.inside).toBe(true);
              expect(focus.hidden).toBe(false);
              if (focus.pane) expect(focus.pane).toBe(await tabs.nth(index).getAttribute('id'));
              if (focus.role === 'tab') break;
              expect(step).toBeLessThan(149);
            }
            const dimensions = await dialog.getByRole('tabpanel').evaluate(element => ({ client: element.clientWidth, scroll: element.scrollWidth }));
            expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client + 1);
          }
        }
        const bounds = await dialog.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.y).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(size.width);
        expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(size.height);

        if (exerciseSettingsInteractions) {
          await tabs.nth(1).click();
          await dialog.getByRole('button', { name: /^\+ add provider$/i }).click();
          await dialog.getByRole('button', { name: /other \/ custom/i }).click();
          const field = dialog.getByLabel(/custom provider name/i);
          await field.fill('Unsaved draft');
          await expect(page.getByTestId('settings-tab-dirty-providers')).toBeVisible();
          await field.focus();
          await page.keyboard.press('Escape');
          const keep = page.getByTestId('modal-discard-cancel');
          await expect(keep).toBeFocused();
          await page.keyboard.press('Tab');
          await expect(page.getByTestId('modal-discard-confirm')).toBeFocused();
          await page.keyboard.press('Tab');
          await expect(keep).toBeFocused();
          await page.keyboard.press('Enter');
          await expect(field).toBeFocused();
          await expect(field).toHaveValue('Unsaved draft');
        }
      });
    }
  }
}

test('reviewer configuration picker restores keyboard focus at a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.addInitScript({
    content: buildInitScript({ ...defaultFixtures, ...reviewerPickerFixtures, get_mesh_health: null }),
  });
  await page.goto('/');
  await page.locator('#mesh-item-name-1').click();
  const opener = page.locator('[data-node-card-id="1"] button[aria-label="Start review or circuit"]');
  await opener.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Start review or circuit' });
  await expect(dialog).toBeVisible();
  await page.setViewportSize({ width: 360, height: 320 });

  const harness = dialog.getByRole('menuitem', { name: 'Claude', exact: true });
  const flyout = page.getByRole('menu', { name: 'Claude configurations', exact: true });
  const choice = flyout.getByRole('menuitem', { name: 'Parser review configuration', exact: true });
  const start = dialog.getByRole('button', { name: 'Start review', exact: true });
  await harness.press('ArrowRight');
  await expect(choice).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(choice).toBeFocused();
  await expect(choice).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(flyout).toHaveCount(0);
  await expect(harness).toBeFocused();
  await expect(dialog.getByTestId('reviewer-provider-selection')).toHaveText('Parser review configuration');

  await page.keyboard.press('ArrowRight');
  await expect(choice).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(flyout).toHaveCount(0);
  await expect(harness).toBeFocused();
  await expect(start).toBeEnabled();
  await expect(start).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('heading', { name: 'Start review or circuit' })).toBeInViewport({ ratio: 1 });
  const { scrollWidth, clientWidth } = await dialog.evaluate(element => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

test('Windows Grok clipboard gestures send one native paste command through real xterm', async ({ page }) => {
  const writes: Array<{ sessionId: number; data: string }> = [];
  await page.exposeFunction('recordGrokPaste', (args: { sessionId: number; data: string }) => writes.push(args));
  await page.addInitScript({ content: buildInitScript({
    ...SMOKE_FIXTURES,
    list_agent_nodes: [{ ...SMOKE_FIXTURES.list_agent_nodes[0], provider: 'grok', env: 'windows' }],
  }) });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'Win32' });
    const host = window as unknown as {
      recordGrokPaste(args: unknown): Promise<void>;
      __BUILDMESH_MOCK__: { on(command: string, handler: (args: unknown) => unknown): void };
    };
    host.__BUILDMESH_MOCK__.on('write_to_agent', (args) => host.recordGrokPaste(args));
    host.__BUILDMESH_MOCK__.on('read_clipboard', () => { throw new Error('Grok must read its own clipboard'); });
  });
  await page.goto('/');
  await expandMeshCards(page);
  await page.locator(`[data-session-id="${SMOKE_NODE_ID}"]`).click();
  const terminal = page.locator(`[data-node-id="${SMOKE_NODE_ID}"] .xterm`);
  const textarea = terminal.locator('textarea');
  await expect(terminal).toBeVisible();
  await textarea.focus();
  await page.keyboard.press('Control+v');
  await expect.poll(() => writes).toEqual([{ sessionId: SMOKE_NODE_ID, data: '\x16' }]);
  writes.length = 0;
  await page.keyboard.press('Control+Shift+v');
  await expect.poll(() => writes).toEqual([{ sessionId: SMOKE_NODE_ID, data: '\x16' }]);
  writes.length = 0;
  await page.keyboard.press('Shift+Insert');
  await expect.poll(() => writes).toEqual([{ sessionId: SMOKE_NODE_ID, data: '\x16' }]);
  writes.length = 0;
  await terminal.click({ button: 'right' });
  await page.getByRole('button', { name: /^Paste/ }).click();
  await expect.poll(() => writes).toEqual([{ sessionId: SMOKE_NODE_ID, data: '\x16' }]);

  // Browser paste must not also run xterm's handler.
  writes.length = 0;
  await textarea.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\r\n'));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => writes).toEqual([{ sessionId: SMOKE_NODE_ID, data: '\x16' }]);

  // A normal Enter remains a separate user action, never appended to paste.
  writes.length = 0;
  await textarea.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => writes).toEqual([{ sessionId: SMOKE_NODE_ID, data: '\r' }]);

  // File drops and other supplied text must not paste the desktop clipboard.
  writes.length = 0;
  await page.evaluate(async (id) => {
    const term = window.__terminalManager!.getTerminal(id)!;
    await new Promise<void>((resolve) => term.write('\x1b[?2004h', resolve));
    term.paste('supplied\ntext');
  }, SMOKE_NODE_ID);
  await expect.poll(() => writes).toEqual([{
    sessionId: SMOKE_NODE_ID, data: '\x1b[200~supplied\rtext\x1b[201~',
  }]);
});

function installPtyOutput({ nodeId, marker }: { nodeId: number; marker: string }) {
  const host = window as unknown as {
    __BUILDMESH_MOCK__: {
      on(command: string, handler: (args: { sessionId: number; onChunk: unknown }) => void): void;
    };
    __TAURI_INTERNALS__: { runCallback(id: number, frame: { index: number; message: ArrayBuffer }): void };
  };
  host.__BUILDMESH_MOCK__.on('subscribe_agent_output', ({ sessionId, onChunk }) => {
    if (sessionId !== nodeId) throw new Error('Unexpected PTY session: ' + sessionId);
    const channel = JSON.parse(JSON.stringify(onChunk));
    const id = typeof channel === 'string' && /^__CHANNEL__:(\d+)$/.exec(channel);
    if (!id) throw new Error('Expected a serialized Tauri Channel');
    host.__TAURI_INTERNALS__.runCallback(Number(id[1]), {
      index: 0,
      message: new TextEncoder().encode(marker + '\r\n').buffer,
    });
  });
}

test.describe('verify-smoke (issue #157)', () => {

  test.beforeEach(async ({ page }) => {
    // Surface uncaught page errors as test failures — a #149 regression
    // throws "Illegal invocation" synchronously inside Chromium when
    // the listener wrapper calls writer.append(); without this handler
    // the throw becomes a generic Playwright pageerror that loses the
    // stack-trace anchor the summary quotes.
    page.on('pageerror', (err) => {
      throw new Error(`[verify-smoke] page error: ${err.message}`);
    });
  });

  test('renders a raw agent PTY Channel frame in xterm', async ({ page }) => {
    const marker = 'pty-channel-smoke-\u2713';
    const init = buildInitScript({ ...SMOKE_FIXTURES, acknowledge_pty_output: null });
    const args = JSON.stringify({ nodeId: SMOKE_NODE_ID, marker });
    await page.addInitScript({ content: init + '\n(' + installPtyOutput.toString() + ')(' + args + ');' });

    await page.goto('/');
    await expandMeshCards(page);
    await page.locator(`[data-session-id="${SMOKE_NODE_ID}"]`).click();

    const terminal = page.locator(`[data-node-id="${SMOKE_NODE_ID}"] .xterm`);
    await expect(terminal).toBeVisible();
    await expect.poll(() => page.evaluate(({ nodeId, marker }) => {
      const host = window as Window & { __terminalManager?: typeof import('../../src/components/Terminal/Terminal').terminalManager };
      const buffer = host.__terminalManager?.getTerminal(nodeId)?.buffer.active;
      if (!buffer) return false;
      for (let row = 0; row < buffer.length; row++) {
        if (buffer.getLine(row)?.translateToString(true) === marker) return true;
      }
      return false;
    }, { nodeId: SMOKE_NODE_ID, marker }), {
      message: 'The raw Channel frame should reach the xterm buffer for the selected node',
      timeout: 10_000,
    }).toBe(true);
  });

  test('agent input preserves separate recovery keys and a single Alt+Enter event', async ({ page }) => {
    await page.addInitScript(buildInitScript(SMOKE_FIXTURES));
    const writes: string[] = [];
    await page.exposeFunction('recordTerminalInput', (data: string) => { writes.push(data); });
    await page.goto('/');
    await expandMeshCards(page);
  await page.locator(`[data-session-id="${SMOKE_NODE_ID}"]`).click();
    const input = page.locator(`[data-node-id="${SMOKE_NODE_ID}"] .xterm-helper-textarea`);
    await input.focus();
    await page.evaluate(() => {
      const host = window as unknown as {
        __BUILDMESH_MOCK__: { on(command: string, handler: (args: { data: string }) => void): void };
        recordTerminalInput(data: string): void;
      };
      host.__BUILDMESH_MOCK__.on('write_to_agent', ({ data }) => host.recordTerminalInput(data));
    });
    await page.keyboard.press('Escape');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Alt+Enter');
    await page.keyboard.press('Control+c');
    await expect.poll(() => writes).toEqual(['\x1b', '\r', '\x1b\r', '\x03']);
  });

  test('utility tabs fill the body and preserve terminal and keyboard state across switches', async ({ page }) => {
    await page.addInitScript(buildInitScript(SMOKE_FIXTURES));
    await page.goto('/');
    await expandMeshCards(page);
  await page.locator(`[data-session-id="${SMOKE_NODE_ID}"]`).click();
    const header = page.getByTestId('grid-node-header');
    await header.getByRole('button', { name: 'Open build menu' }).click();
    await page.getByRole('menuitem', { name: /^Terminal/ }).click();
    const panel = page.getByRole('tabpanel');
    await expect(panel.locator('.xterm')).toHaveCount(1);
    await expect(panel.locator('.xterm')).toBeVisible();
    expect(await panel.locator(`[data-node-id="${SMOKE_NODE_ID}"]`).count()).toBe(0);
    const panelBounds = await panel.boundingBox();
    const terminalBounds = await panel.locator('.xterm').boundingBox();
    expect(terminalBounds!.height).toBeGreaterThan(panelBounds!.height * 0.9);

    const utilityTab = page.getByRole('tab', { name: /^Terminal/ });
    const agentTab = page.getByRole('tab', { name: /^Agent/ });
    await utilityTab.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(panel.locator(`[data-node-id="${SMOKE_NODE_ID}"] .xterm`)).toBeVisible();
    await expect(agentTab).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(panel.locator('.xterm')).toHaveCount(1);
    await expect(panel.locator('.xterm')).toBeVisible();
    await expect(utilityTab).toBeFocused();

    await page.getByRole('button', { name: /^Close Terminal/ }).click();
    await expect(page.getByRole('tablist', { name: 'Node activities' })).toHaveCount(0);
    await expect(page.locator(`[data-node-id="${SMOKE_NODE_ID}"] .xterm`)).toBeVisible();
  });

  // Issue #1947: switching away from a terminal tab detaches its view. When
  // the tab is selected again, the existing terminal element and its buffer
  // should be reused.
  test('utility terminal reattaches the same .xterm element across a tab round trip', async ({ page }) => {
    await page.addInitScript(buildInitScript(SMOKE_FIXTURES));
    await page.goto('/');
    await expandMeshCards(page);
  await page.locator(`[data-session-id="${SMOKE_NODE_ID}"]`).click();
    await page.getByTestId('grid-node-header').getByRole('button', { name: 'Open build menu' }).click();
    await page.getByRole('menuitem', { name: /^Terminal/ }).click();
    const panel = page.getByRole('tabpanel');
    await expect(panel.locator('.xterm')).toHaveCount(1);
    const utilityElement = await panel.locator('.xterm').elementHandle();

    const utilityTab = page.getByRole('tab', { name: /^Terminal/ });
    await utilityTab.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(panel.locator(`[data-node-id="${SMOKE_NODE_ID}"] .xterm`)).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(panel.locator('.xterm')).toHaveCount(1);
    expect(await panel.locator('.xterm').evaluate((element, previous) => element === previous, utilityElement)).toBe(true);

    await utilityElement?.dispose();
  });
});
