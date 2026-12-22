import { expect } from '@playwright/test';

export default async function ({ page }) {
  const mesh = { id: 3, name: 'Phone triage', path: '/repo', created_at: '', scratchpad: '', sandbox: false, default_provider: 'claude' };
  const providers = [
    { id: 'claude', label: 'Claude Code', harness_id: 'claude', provider_id: null, icon: 'A', color: '#1d7cfc', capabilities: { supports_prefill: true } },
    { id: 'codex', label: 'Codex', harness_id: 'codex', provider_id: null, icon: 'C', color: '#111111', capabilities: { supports_prefill: true } },
  ];
  const nodes = Array.from({ length: 128 }, (_, index) => ({
    id: index + 1, mesh_id: 3, name: `Agent ${index + 1}`, provider: index % 2 ? 'codex' : 'claude', branch: 'main', position: index,
    status: index < 104 ? 'awaiting_input' : 'running', path: '/repo', created_at: '2026-01-01T00:00:00Z',
  }));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session' || path === '/api/ws-ticket') return route.fulfill({ status: 204 });
    const body = { '/api/meshes': [mesh], '/api/nodes': nodes, '/api/providers': providers, '/api/circuit-runs': [], '/api/circuit-agent-ownerships': [] }[path];
    return body ? route.fulfill({ json: body }) : route.fulfill({ status: 503, json: { error: 'Fixture endpoint unavailable' } });
  });
  const url = `${new URL(page.url()).origin}/mobile/index.html`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  for (const width of [360, 390]) {
    for (const scale of [1, 1.5]) {
      for (const theme of ['dark', 'light']) {
        const label = `${width}px ${scale * 100}% ${theme}`;
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(([textScale, name]) => {
          document.documentElement.style.setProperty('--mobile-text-scale', String(textScale));
          document.documentElement.setAttribute('data-theme', name);
        }, [scale, theme]);
        await expect(page.locator('.summary-strip')).toBeVisible();
        const cut = await page.locator('.summary-strip button').evaluateAll(buttons => buttons.flatMap(button => {
          const segment = button.getBoundingClientRect();
          return [...button.querySelectorAll('strong, span')].filter(part => {
            const box = part.getBoundingClientRect();
            return part.scrollWidth > part.clientWidth + 1 || box.left < segment.left - 0.5 || box.right > segment.right + 0.5
              || box.top < segment.top - 0.5 || box.bottom > segment.bottom + 0.5;
          }).map(part => part.textContent);
        }));
        expect(cut, `${label}: summary text cut short`).toEqual([]);
        const stacked = await page.locator('.summary-strip button').evaluateAll(buttons => buttons.map(button =>
          button.querySelector('span').getBoundingClientRect().top >= button.querySelector('strong').getBoundingClientRect().bottom - 1));
        expect(stacked, `${label}: segments must share one arrangement`).toEqual([scale > 1, scale > 1, scale > 1]);
        const marks = page.locator('[data-testid="node-avatar"]');
        for (const index of [0, 1, 110]) {
          const chip = marks.nth(index);
          await chip.scrollIntoViewIfNeeded();
          const outer = await chip.boundingBox();
          const glyph = await chip.locator('svg, img').first().boundingBox();
          expect([Math.round(glyph.width), Math.round(glyph.height)], `${label}: mark ${index}`).toEqual([16, 16]);
          expect(glyph.x >= outer.x && glyph.x + glyph.width <= outer.x + outer.width, `${label}: mark ${index} leaves its chip`).toBe(true);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label).toBe(true);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.locator('.summary-strip').scrollIntoViewIfNeeded();
        await page.screenshot({ path: `.tmp/mobile-home-${width}-${scale * 100}-${theme}.png` });
      }
    }
  }
}
