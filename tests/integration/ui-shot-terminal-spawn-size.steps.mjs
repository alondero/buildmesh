import assert from 'node:assert/strict';

const NODE_IDS = [1, 2];

export default async function ({ page }) {
  await page.addInitScript((nodeIds) => {
    window.__SPAWN_CAPTURE__ = [];
    const internals = window.__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = (cmd, args) => {
      if (cmd === 'spawn_agent') window.__SPAWN_CAPTURE__.push(args?.request ?? null);
      return invoke(cmd, args);
    };

    const injectWidths = () => {
      if (!document.head) return false;
      const style = document.createElement('style');
      style.textContent = `
        #grid-panes-container > div:has([data-node-id="${nodeIds[0]}"]) { width: 62% !important; flex: 0 0 auto !important; }
        #grid-panes-container > div:has([data-node-id="${nodeIds[1]}"]) { width: 30% !important; flex: 0 0 auto !important; }
      `;
      document.head.appendChild(style);
      return true;
    };
    if (!injectWidths()) {
      const observer = new MutationObserver(() => {
        if (injectWidths()) observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true });
    }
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
      const term = document.querySelector(`[data-node-id="${id}"] .xterm`);
      const pane = term?.closest('[data-node-id]');
      const measure = document.querySelector('.xterm-char-measure-element');
      if (!term || !measure) {
        out[id] = null;
        continue;
      }
      const parent = window.getComputedStyle(term.parentElement);
      const element = window.getComputedStyle(term);
      const cell = measure.getBoundingClientRect();
      const cellWidth = cell.width / 32; 
      const cellHeight = cell.height;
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
      request.cols !== null && request.rows !== null,
      `node ${id} spawned without measured dimensions`,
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
