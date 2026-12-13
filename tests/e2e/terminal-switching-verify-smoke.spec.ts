import { expect, test, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { expandMeshCards, waitForTerminalFit } from './utils/state-waits';

const BUILD_MESH_ID = 1;
const PLAYGROUND_MESH_ID = 2;
const FIX_TERMINAL_NODE_ID = 1;
const DIFF_PANEL_NODE_ID = 2;
const SCRATCH_NODE_ID = 3;

const MARKERS = {
  [FIX_TERMINAL_NODE_ID]: 'terminal-marker-fix-terminal-blank',
  [DIFF_PANEL_NODE_ID]: 'terminal-marker-diff-panel-refactor',
  [SCRATCH_NODE_ID]: 'terminal-marker-scratch',
} as const;

type NodeId = keyof typeof MARKERS;

const fixtures = {
  ...defaultFixtures,
  acknowledge_pty_output: null,
  list_agent_nodes: defaultFixtures.list_agent_nodes.map(node => ({ ...node, status: 'running' })),
};

function installMarkers(markers: Record<number, string>) {
  const delivered = new Set<number>();
  const host = window as unknown as {
    __BUILDMESH_MOCK__: { on(command: string, handler: (args: { sessionId: number; onChunk: unknown }) => void): void };
    __TAURI_INTERNALS__: { runCallback(id: number, frame: { index: number; message: ArrayBuffer }): void };
  };
  host.__BUILDMESH_MOCK__.on('subscribe_agent_output', ({ sessionId, onChunk }) => {
    const marker = markers[sessionId];
    if (!marker || delivered.has(sessionId)) return;
    delivered.add(sessionId);
    const channel = JSON.parse(JSON.stringify(onChunk));
    const id = typeof channel === 'string' && /^__CHANNEL__:(\d+)$/.exec(channel);
    if (!id) throw new Error('Expected a serialized Tauri Channel');
    host.__TAURI_INTERNALS__.runCallback(Number(id[1]), {
      index: 0,
      message: new TextEncoder().encode(marker + '\r\n').buffer,
    });
  });
}

async function boot(page: Page): Promise<void> {
  page.on('pageerror', (err) => {
    throw new Error(`[terminal-switching] page error: ${err.message}`);
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  const init = buildInitScript(fixtures);
  await page.addInitScript({ content: init + '\n(' + installMarkers.toString() + ')(' + JSON.stringify(MARKERS) + ');' });
  await page.goto('/');
  await expect(page.locator(`#mesh-item-name-${BUILD_MESH_ID}`), 'sidebar should name the buildmesh Mesh after boot').toBeVisible({ timeout: 15000 });
}

function scopeLabel(page: Page) {
  return page.getByTestId('view-selector');
}

function terminalPane(page: Page, nodeId: NodeId) {
  return page.locator(`[data-node-id="${nodeId}"] .xterm`);
}

async function bufferLines(page: Page, nodeId: NodeId): Promise<string[]> {
  return page.evaluate((id) => {
    const host = window as Window & { __terminalManager?: typeof import('../../src/components/Terminal/Terminal').terminalManager };
    const buffer = host.__terminalManager?.getTerminal(id)?.buffer.active;
    if (!buffer) return [];
    const lines: string[] = [];
    for (let row = 0; row < buffer.length; row++) {
      const text = buffer.getLine(row)?.translateToString(true).trim();
      if (text) lines.push(text);
    }
    return lines;
  }, nodeId);
}

async function terminalSize(page: Page, nodeId: NodeId): Promise<{ cols: number; rows: number } | null> {
  return page.evaluate((id) => {
    const host = window as Window & { __terminalManager?: typeof import('../../src/components/Terminal/Terminal').terminalManager };
    const term = host.__terminalManager?.getTerminal(id);
    return term ? { cols: term.cols, rows: term.rows } : null;
  }, nodeId);
}

interface UsableSize {
  minWidth: number;
  minHeight: number;
  minCols: number;
  minRows: number;
}

async function expectUsableTerminal(page: Page, nodeId: NodeId, size: UsableSize): Promise<void> {
  const pane = terminalPane(page, nodeId);
  await expect(pane, `node ${nodeId} terminal should be mounted and visible`).toBeVisible({ timeout: 10000 });
  await waitForTerminalFit(pane);

  const box = await pane.boundingBox();
  expect(box?.width, `node ${nodeId} pane width`).toBeGreaterThan(size.minWidth);
  expect(box?.height, `node ${nodeId} pane height`).toBeGreaterThan(size.minHeight);

  const marker = MARKERS[nodeId];
  await expect
    .poll(() => bufferLines(page, nodeId), {
      message: `node ${nodeId} buffer should retain its marker ${marker}`,
      timeout: 10000,
    })
    .toContain(marker);

  const lines = await bufferLines(page, nodeId);
  for (const [otherId, otherMarker] of Object.entries(MARKERS)) {
    if (Number(otherId) !== nodeId) {
      expect(lines, `node ${nodeId} buffer must not contain node ${otherId}'s marker`).not.toContain(otherMarker);
    }
  }

  await expect
    .poll(async () => {
      const dims = await terminalSize(page, nodeId);
      return dims !== null && dims.cols >= size.minCols && dims.rows >= size.minRows;
    }, {
      message: `node ${nodeId} should fit to at least ${size.minCols} cols × ${size.minRows} rows`,
      timeout: 10000,
    })
    .toBe(true);
}

const TILED = { minWidth: 250, minHeight: 300, minCols: 40, minRows: 15 } satisfies UsableSize;
const MESH_GRID_PANE = { minWidth: 400, minHeight: 400, minCols: 60, minRows: 20 } satisfies UsableSize;
const SINGLE_PANE = { minWidth: 800, minHeight: 400, minCols: 100, minRows: 20 } satisfies UsableSize;

test.describe('terminal switching (issue #2895)', () => {
  test('selecting an Agent Node by name solos that node — its marker, not the previous node\'s', async ({ page }) => {
    await boot(page);

    await page.locator(`#mesh-item-name-${BUILD_MESH_ID}`).click();
    await expect(scopeLabel(page)).toHaveAttribute('aria-label', 'Mesh Grid · buildmesh');
    await expectUsableTerminal(page, FIX_TERMINAL_NODE_ID, MESH_GRID_PANE);
    await expectUsableTerminal(page, DIFF_PANEL_NODE_ID, MESH_GRID_PANE);

    await expandMeshCards(page);
    await page.locator(`#node-item-name-${DIFF_PANEL_NODE_ID}`).click();
    await scopeLabel(page).click();
    await page.getByTestId('view-selector-mode-single').click();

    await expect(scopeLabel(page)).toHaveAttribute('aria-label', 'Single · diff-panel-refactor · buildmesh');
    await expect(terminalPane(page, FIX_TERMINAL_NODE_ID), 'previous node\'s pane should stay mounted in Single').toHaveCount(1);
    await expect(terminalPane(page, FIX_TERMINAL_NODE_ID), 'previous node\'s pane should be hidden in Single').toBeHidden();
    await expectUsableTerminal(page, DIFF_PANEL_NODE_ID, SINGLE_PANE);
  });

  test('a Mesh round trip keeps each returning terminal\'s output and fit', async ({ page }) => {
    await boot(page);

    await page.locator(`#mesh-item-name-${BUILD_MESH_ID}`).click();
    await expect(scopeLabel(page)).toHaveAttribute('aria-label', 'Mesh Grid · buildmesh');
    await expectUsableTerminal(page, FIX_TERMINAL_NODE_ID, MESH_GRID_PANE);

    await page.locator(`#mesh-item-name-${PLAYGROUND_MESH_ID}`).click();
    await expect(scopeLabel(page)).toHaveAttribute('aria-label', 'Mesh Grid · playground');
    await expect(terminalPane(page, FIX_TERMINAL_NODE_ID), 'buildmesh pane should unmount in playground').toHaveCount(0);
    await expect(terminalPane(page, DIFF_PANEL_NODE_ID), 'second buildmesh pane should unmount in playground').toHaveCount(0);
    await expectUsableTerminal(page, SCRATCH_NODE_ID, SINGLE_PANE);

    await page.locator(`#mesh-item-name-${BUILD_MESH_ID}`).click();
    await expect(scopeLabel(page)).toHaveAttribute('aria-label', 'Mesh Grid · buildmesh');
    await expect(terminalPane(page, SCRATCH_NODE_ID), 'playground pane should unmount on return').toHaveCount(0);
    await expectUsableTerminal(page, FIX_TERMINAL_NODE_ID, MESH_GRID_PANE);
    await expectUsableTerminal(page, DIFF_PANEL_NODE_ID, MESH_GRID_PANE);
  });

  test('the tiled All Nodes view gives every node its own marker and usable dimensions', async ({ page }) => {
    await boot(page);
    await expect(scopeLabel(page)).toHaveAttribute('aria-label', 'All Nodes · all meshes · 3 nodes');

    for (const nodeId of [FIX_TERMINAL_NODE_ID, DIFF_PANEL_NODE_ID, SCRATCH_NODE_ID] as NodeId[]) {
      await expectUsableTerminal(page, nodeId, TILED);
    }
  });
});
