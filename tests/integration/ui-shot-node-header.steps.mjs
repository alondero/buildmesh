/**
 * Chromium geometry for the agent-node header at a 240px pane.
 * jsdom cannot prove flex overflow; this is the layout contract.
 */
import { ELEMENT_VISIBLE_TIMEOUT_MS } from '../../scripts/ui-shot-budgets.mjs';

const TITLE_BAR_GLYPH_SIZE = 12;

async function resizeCard(header, width) {
  await header.evaluate((el, size) => {
    const card = el.parentElement;
    if (!card) throw new Error('header has no parent card');
    card.style.width = `${size}px`;
    card.style.maxWidth = `${size}px`;
    card.style.minWidth = `${size}px`;
  }, width);
}

async function measureTitleBarGlyphs(header) {
  const boxes = await header.evaluate((el) => {
    const boxOf = (selector) => {
      const rects = [...el.querySelectorAll(`${selector} svg`)]
        .map(svg => svg.getBoundingClientRect());
      if (rects.length === 0) return null;
      const largest = rects.reduce((a, b) => (b.width > a.width ? b : a));
      return {
        width: Math.round(largest.width * 100) / 100,
        height: Math.round(largest.height * 100) / 100,
      };
    };
    return {
      build: boxOf('[aria-label="Open build menu"]'),
      review: boxOf('[aria-label="Start review or circuit"]'),
      overflow: boxOf('[aria-label="Agent node actions"]'),
      maximize: boxOf('[aria-label="Maximize agent node"]'),
      close: boxOf('[aria-label="Close agent node"]'),
    };
  });
  for (const [name, box] of Object.entries(boxes)) {
    if (!box) throw new Error(`the ${name} glyph has no rendered box`);
    if (
      Math.abs(box.width - TITLE_BAR_GLYPH_SIZE) > 0.5
      || Math.abs(box.height - TITLE_BAR_GLYPH_SIZE) > 0.5
    ) {
      throw new Error(
        `the ${name} glyph measures ${box.width}x${box.height}px, `
        + `expected ${TITLE_BAR_GLYPH_SIZE}x${TITLE_BAR_GLYPH_SIZE}px`,
      );
    }
  }
  return boxes;
}

export default async function ({ page }) {
  await page.locator('#mesh-item-name-1').click();
  const header = page.getByTestId('grid-node-header').first();
  await header.waitFor({ state: 'visible' });
  await resizeCard(header, 700);
  await page.waitForFunction(() => {
    const root = document.querySelector('[data-testid="grid-node-header"]');
    const review = root?.querySelector('[aria-label="Start review or circuit"]');
    return Boolean(review) && (review.textContent ?? '').includes('Review');
  }, null, { timeout: ELEMENT_VISIBLE_TIMEOUT_MS });
  const labelledGlyphs = await measureTitleBarGlyphs(header);
  console.log(`[node-header] labelled tier glyphs: ${JSON.stringify(labelledGlyphs)}`);
  await resizeCard(header, 400);
  await page.waitForFunction(() => {
    const root = document.querySelector('[data-testid="grid-node-header"]');
    const review = root?.querySelector('[aria-label="Start review or circuit"]');
    return Boolean(review) && !review.textContent;
  }, null, { timeout: ELEMENT_VISIBLE_TIMEOUT_MS });
  const compactGlyphs = await measureTitleBarGlyphs(header);
  console.log(`[node-header] icon-only tier glyphs: ${JSON.stringify(compactGlyphs)}`);
  await resizeCard(header, 240);
  await page.waitForFunction(() => {
    const root = document.querySelector('[data-testid="grid-node-header"]');
    return Boolean(root) && !root.querySelector('[aria-label="Maximize agent node"]');
  }, null, { timeout: ELEMENT_VISIBLE_TIMEOUT_MS });

  const metrics = await header.evaluate((el) => {
    const card = el.parentElement;
    const rect = el.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const title = el.querySelector('.truncate');
    const buttons = [...el.querySelectorAll('button')];
    const last = buttons[buttons.length - 1];
    const overflowing = [...el.querySelectorAll('button')].some((control) => {
      const box = control.getBoundingClientRect();
      return box.width > 0 && (box.left < cardRect.left - 1 || box.right > cardRect.right + 1);
    });
    return {
      cardWidth: Math.round(cardRect.width),
      headerWidth: Math.round(rect.width),
      titleWidth: title?.getBoundingClientRect().width ?? 0,
      lastLabel: last?.getAttribute('aria-label'),
      overflowing,
      prText: el.querySelector('[data-testid="pr-pill-trigger"]')?.textContent?.trim() ?? '',
      closeIsSvg: Boolean(el.querySelector('[aria-label="Close agent node"] svg')),
    };
  });

  if (metrics.cardWidth !== 240) {
    throw new Error(`card width is ${metrics.cardWidth}, expected 240`);
  }
  if (metrics.headerWidth > metrics.cardWidth) {
    throw new Error(`header ${metrics.headerWidth}px is wider than the 240px card`);
  }
  if (metrics.titleWidth < 60) {
    throw new Error(`node title crushed to ${metrics.titleWidth}px at 240px`);
  }
  if (metrics.overflowing) {
    throw new Error('header controls overflow a 240px pane');
  }
  if (metrics.lastLabel !== 'Close agent node') {
    throw new Error(`trailing control is ${metrics.lastLabel}, expected Close agent node`);
  }
  if (!metrics.prText.includes('PR #')) {
    throw new Error(`the second line at 240px names no PR: ${metrics.prText}`);
  }
  if (!metrics.closeIsSvg) {
    throw new Error('close control is not an SVG icon');
  }
}
