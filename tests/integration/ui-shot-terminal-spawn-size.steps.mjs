import assert from 'node:assert/strict';

/**
 * Issue #2896: the jsdom auto-spawn test fakes FitAddon, and its fake measures
 * the first `.xterm` in the document and answers 80x24 when it has no target.
 * A single-terminal fixture therefore cannot catch the wrong pane furnishing
 * the spawn dimensions, or the 80x24 fallback. This case runs the real xterm
 * and FitAddon in Chromium with two differently sized panes, starts two idle
 * Agent Nodes, and reads the first `spawn_agent` request each one sends.
 *
 * The expected size is computed with the same DOM reads FitAddon's
 * `proposeDimensions` uses — the `.xterm` element's padding, its parent's
 * computed box, and the rendered cell size — so the assertion is against the
 * real measured pane, not a hard-coded guess.
 */
const NODE_IDS = [1, 2];

export default async function ({ page }) {
  // Installed before the app's modules run (after a reload), because the
  // auto-spawn effect fires as soon as an idle node mounts.
  await page.addInitScript((nodeIds) => {
    window.__SPAWN_CAPTURE__ = [];
    const internals = window.__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = (cmd, args) => {
      if (cmd === 'spawn_agent') window.__SPAWN_CAPTURE__.push(args?.request ?? null);
      return invoke(cmd, args);
    };

    // Two differently sized panes. The app lays multi-pane workspaces out as a
    // flex row of percentage widths, so the pane holding each node is widened
    // or narrowed here before the terminals mount.
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = `
        #grid-panes-container > div:has([data-node-id="${nodeIds[0]}"]) { width: 62% !important; flex: 0 0 auto !important; }
        #grid-panes-container > div:has([data-node-id="${nodeIds[1]}"]) { width: 30% !important; flex: 0 0 auto !important; }
      `;
      document.head.appendChild(style);
    });
  }, NODE_IDS);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    (expected) => (window.__SPAWN_CAPTURE__ ?? []).length >= expected,
    NODE_IDS.length,
    { timeout: 30000 },
  );

  const captured = await page.evaluate(() => window.__SPAWN_CAPTURE__);
  const spawns = new Map();
  for (const request of captured) {
    if (!request || !NODE_IDS.includes(request.sessionId)) continue;
    if (!spawns.has(request.sessionId)) spawns.set(request.sessionId, request);
  }
  assert.equal(spawns.size, 2, `each fresh node must spawn once (captured ${JSON.stringify(captured)})`);

  const measured = await page.evaluate((nodeIds) => {
    const out = {};
    for (const id of nodeIds) {
      const pane = document.querySelector(`[data-node-id="${id}"]`);
      const term = pane?.querySelector('.xterm');
      const measure = pane?.querySelector('.xterm-char-measure-element');
      if (!term || !measure) {
        out[id] = null;
        continue;
      }
      const parent = window.getComputedStyle(term.parentElement);
      const element = window.getComputedStyle(term);
      const cell = measure.getBoundingClientRect();
      const cellWidth = cell.width / 32; // xterm measures 32 'W' characters
      const cellHeight = cell.height;
      // FitAddon subtracts the element's padding and, because scrollback is on,
      // its default 14px overview ruler from the parent's content box.
      const ruler = 14;
      const width = Math.max(0, parseInt(parent.width, 10))
        - (parseInt(element.paddingLeft, 10) + parseInt(element.paddingRight, 10))
        - ruler;
      const height = parseInt(parent.height, 10)
        - (parseInt(element.paddingTop, 10) + parseInt(element.paddingBottom, 10));
      out[id] = {
        paneWidth: parseInt(parent.width, 10),
        paneHeight: parseInt(parent.height, 10),
        cols: Math.max(2, Math.floor(width / cellWidth)),
        rows: Math.max(1, Math.floor(height / cellHeight)),
      };
    }
    return out;
  }, NODE_IDS);

  const near = (actual, expected) => Math.abs(actual - expected) <= 1;
  for (const id of NODE_IDS) {
    const request = spawns.get(id);
    const pane = measured[id];
    assert.ok(pane, `node ${id} must render an xterm`);
    assert.equal(request.sessionId, id);
    assert.ok(
      near(request.cols, pane.cols),
      `node ${id} spawned at ${request.cols} columns but its own pane fits ${pane.cols} (${pane.paneWidth}px wide)`,
    );
    assert.ok(
      near(request.rows, pane.rows),
      `node ${id} spawned at ${request.rows} rows but its own pane fits ${pane.rows} (${pane.paneHeight}px tall)`,
    );
    assert.ok(
      request.cols !== 80 || request.rows !== 24,
      `node ${id} spawned at the 80x24 fallback instead of its measured pane`,
    );
  }

  const [wide, narrow] = NODE_IDS.map((id) => spawns.get(id));
  assert.notEqual(
    wide.cols,
    narrow.cols,
    `the two differently sized panes must spawn at different widths (${wide.cols} and ${narrow.cols})`,
  );
  assert.ok(wide.cols > narrow.cols, `the wider pane must spawn at more columns (${wide.cols} vs ${narrow.cols})`);

  console.log(
    `PASS: each fresh spawn measured its own pane (wide ${wide.cols}x${wide.rows}, narrow ${narrow.cols}x${narrow.rows})`,
  );
}
