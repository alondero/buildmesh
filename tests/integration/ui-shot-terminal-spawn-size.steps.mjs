import assert from 'node:assert/strict';

const NODE_IDS = [1, 2];

export default async function ({ page }) {
  await page.addInitScript((nodeIds) => {
    window.__SPAWN_CAPTURE__ = [];
    const internals = window.__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = (cmd, args) => {
      if (cmd === 'spawn_agent') {
        const request = args?.request ?? null;
        const sessionId = request?.sessionId ?? null;
        const inst = sessionId === null ? null : window.__terminalManager?.getInstance?.(sessionId);
        const dims = inst?.fitAddon?.proposeDimensions?.() ?? null;
        const term = sessionId === null
          ? null
          : document.querySelector(`[data-node-id="${sessionId}"] .xterm`);
        window.__SPAWN_CAPTURE__.push({
          request,
          measuredCols: dims?.cols ?? null,
          measuredRows: dims?.rows ?? null,
          terminalWidth: term ? Math.round(term.getBoundingClientRect().width) : null,
        });
      }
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
    { timeout: 60000 },
  );

  const captured = await page.evaluate(() => window.__SPAWN_CAPTURE__);
  const spawns = new Map();
  for (const entry of captured) {
    const request = entry?.request;
    if (!request || !NODE_IDS.includes(request.sessionId)) continue;
    if (!spawns.has(request.sessionId)) spawns.set(request.sessionId, entry);
  }
  assert.equal(spawns.size, 2, `each fresh node must spawn once (captured ${JSON.stringify(captured)})`);

  for (const id of NODE_IDS) {
    const entry = spawns.get(id);
    const request = entry.request;
    assert.equal(request.sessionId, id);
    assert.ok(
      request.cols !== null && request.rows !== null,
      `node ${id} spawned without measured dimensions`,
    );
    assert.equal(
      request.cols,
      entry.measuredCols,
      `node ${id} spawned at ${request.cols} columns but its own pane measured ${entry.measuredCols} (${entry.terminalWidth}px wide)`,
    );
    assert.equal(
      request.rows,
      entry.measuredRows,
      `node ${id} spawned at ${request.rows} rows but its own pane measured ${entry.measuredRows}`,
    );
  }

  const [wide, narrow] = NODE_IDS.map((id) => spawns.get(id));
  assert.notEqual(
    wide.request.cols,
    narrow.request.cols,
    `the two differently sized panes must spawn at different widths (${wide.request.cols} and ${narrow.request.cols})`,
  );
  assert.ok(
    wide.request.cols > narrow.request.cols,
    `the wider pane must spawn at more columns (${wide.request.cols} vs ${narrow.request.cols})`,
  );

  console.log(
    `PASS: each fresh spawn measured its own pane (wide ${wide.request.cols}x${wide.request.rows}, narrow ${narrow.request.cols}x${narrow.request.rows})`,
  );
}
