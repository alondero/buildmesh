#!/usr/bin/env node
// Brand asset generation.
//
// The brand artwork sources are SVG under `docs/brand/`. This script produces
// the copies below; native platform wiring and bundled fonts are maintained
// separately, as listed in docs/brand/README.md:
//
//   docs/brand/b3-relay-icon.svg       -> the two SVG copies below
//                                      -> every small PNG (favicon, touch icons)
//   docs/brand/b3-relay-lockup-*.svg   -> the README wordmark rasters
//   docs/brand/b3-relay-{icon,mark}.svg -> Android vectors
//
// The SVG copies exist because Vite and the mobile SPA each need the mark at a
// path they can serve; regenerate them here rather than editing the copies.
//
// Run:
//   npm run brand:build
//
// Rasterising uses Playwright's Chromium (already a devDependency) and loads
// the same Google Fonts request `index.html` uses, so the lockup text matches
// what the app renders. It therefore needs network access; the resulting PNGs
// are committed so ordinary builds never depend on it.
//
// App icons (.ico / .icns / store logos) are NOT produced here — `npx tauri
// icon src-tauri/app-icon.svg` owns those.

import { chromium } from '@playwright/test';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const requireScriptDependency = createRequire(import.meta.url);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The single source for the compact mark. Edit this, not its copies. */
const COMPACT = 'docs/brand/b3-relay-icon.svg';
const LOCKUP_ON_DARK = 'docs/brand/b3-relay-lockup-dark.svg';
const LOCKUP_ON_LIGHT = 'docs/brand/b3-relay-lockup-light.svg';
const SOCIAL_PREVIEW_OUT = 'docs/brand/social-preview.png';
const SOCIAL_PREVIEW_SCREENSHOT = 'docs/media/v1.4.0/grid.png';

/** Verbatim copies of COMPACT, for the two bundles that need a served path. */
const SVG_COPIES = ['src/assets/logo.svg', 'mobile/public/favicon.svg'];

const ANDROID_VECTORS = [
  { src: COMPACT, out: 'android/app/src/main/res/drawable/ic_buildmesh.xml' },
  { src: 'docs/brand/b3-relay-mark.svg', out: 'android/app/src/main/res/drawable/relay_mark.xml' },
  { src: COMPACT, out: 'android/app/src/main/res/drawable/relay_monochrome.xml', monochrome: true },
];

const PAINT_ATTRIBUTES = ['fill', 'stroke', 'stroke-width', 'stroke-linecap'];
const ANDROID_SVG_ATTRIBUTES = new Map(Object.entries({
  svg: ['xmlns', 'viewBox', 'width', 'height', 'role', 'aria-labelledby', ...PAINT_ATTRIBUTES],
  title: ['id'], g: PAINT_ATTRIBUTES,
  path: ['d', ...PAINT_ATTRIBUTES],
  circle: ['cx', 'cy', 'r', ...PAINT_ATTRIBUTES],
  rect: ['x', 'y', 'width', 'height', 'rx', ...PAINT_ATTRIBUTES],
}).map(([name, attributes]) => [name, new Set(attributes)]));

function parseSvg(svgMarkup) {
  if (typeof DOMParser !== 'undefined') {
    return { document: new DOMParser().parseFromString(svgMarkup, 'image/svg+xml'), close: () => {} };
  }
  const { JSDOM } = requireScriptDependency('jsdom');
  const dom = new JSDOM(svgMarkup, { contentType: 'image/svg+xml' });
  return { document: dom.window.document, close: () => dom.window.close() };
}

/** Untransformed paths, circles and rounded rects with solid six-digit hex paint
 *  or none. Reject other SVG paint features rather than silently changing art. */
export function androidVector(svgMarkup, source, monochrome = false) {
  const dom = parseSvg(svgMarkup);
  try {
    const svg = dom.document.documentElement;
    const area = element => Number(element.getAttribute('width')) * Number(element.getAttribute('height'));
    const plate = monochrome ? [...svg.querySelectorAll('rect[rx]')].sort((a, b) => area(b) - area(a))[0] : null;
    const [, , width, height] = svg.getAttribute('viewBox').split(/\s+/).map(Number);
    const paths = [];
    function visit(element, inherited = { fill: 'none' }) {
      const allowed = ANDROID_SVG_ATTRIBUTES.get(element.localName);
      if (!allowed) throw new Error(`Unsupported Relay SVG element: ${element.localName}`);
      for (const attribute of element.attributes) {
        if (!allowed.has(attribute.name)) throw new Error(`Unsupported Relay SVG attribute: ${attribute.name}`);
        if (['fill', 'stroke'].includes(attribute.name) && attribute.value !== 'none' && !/^#[0-9a-f]{6}$/i.test(attribute.value)) {
          throw new Error(`Unsupported Relay SVG paint: ${attribute.value}`);
        }
      }
      if (element === plate) return;
      const attrs = { ...inherited, ...Object.fromEntries([...element.attributes].map(attr => [attr.name, attr.value])) };
      const number = name => Number(attrs[name] ?? 0);
      let data;
      if (element.localName === 'path') data = attrs.d;
      else if (element.localName === 'circle') {
        const x = number('cx'), y = number('cy'), r = number('r');
        data = `M${x - r},${y}a${r},${r} 0,1 0,${2 * r},0a${r},${r} 0,1 0,${-2 * r},0`;
      } else if (element.localName === 'rect') {
        const x = number('x'), y = number('y'), w = number('width'), h = number('height'), r = number('rx');
        data = `M${x + r},${y}h${w - 2 * r}a${r},${r} 0,0 1,${r},${r}v${h - 2 * r}a${r},${r} 0,0 1,${-r},${r}h${2 * r - w}a${r},${r} 0,0 1,${-r},${-r}v${2 * r - h}a${r},${r} 0,0 1,${r},${-r}z`;
      }
      if (data) {
        const fields = [`android:fillColor="${attrs.fill === 'none' ? '@android:color/transparent' : monochrome ? '#ffffff' : attrs.fill}"`, `android:pathData="${data}"`];
        for (const [svgAttr, androidAttr] of [['stroke', 'strokeColor'], ['stroke-width', 'strokeWidth'], ['stroke-linecap', 'strokeLineCap']]) {
          let value = attrs[svgAttr];
          if (value && svgAttr === 'stroke') value = value === 'none' ? '@android:color/transparent' : monochrome ? '#ffffff' : value;
          if (value) fields.push(`android:${androidAttr}="${value}"`);
        }
        paths.push(`    <path ${fields.join(' ')} />`);
      }
      for (const child of element.children) visit(child, attrs);
    }
    visit(svg);
    return `<!-- Generated from ${source} by npm run brand:build; do not edit by hand. -->\n<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="${width}dp" android:height="${height}dp" android:viewportWidth="${width}" android:viewportHeight="${height}">\n${paths.join('\n')}\n</vector>\n`;
  } finally {
    dom.close();
  }
}

export function writeAndroidVectors() {
  for (const { src, out, monochrome } of ANDROID_VECTORS) {
    writeFileSync(resolve(repoRoot, out), androidVector(readFileSync(resolve(repoRoot, src), 'utf8'), src, monochrome));
    console.log(`  ${out}  <- ${src}`);
  }
}

export const GENERATED_BANNER =
  `<!-- Generated from ${COMPACT} by \`npm run brand:build\` — do not edit by hand. -->`;

/** Each job rasterises one source SVG to one PNG. `size` must match the
 *  source viewBox aspect ratio. Rasters are sized for their real display use:
 *  the wordmark is a README hero at width="420", so 840px is exact retina. */
const JOBS = [
  { src: COMPACT, out: 'src/assets/logo.png', size: [256, 256] },
  { src: COMPACT, out: 'src/assets/apple-touch-icon.png', size: [180, 180] },
  { src: COMPACT, out: 'mobile/public/icon-192.png', size: [192, 192] },
  { src: COMPACT, out: 'mobile/public/icon-512.png', size: [512, 512] },
  { src: COMPACT, out: 'mobile/public/apple-touch-icon.png', size: [180, 180] },
  { src: LOCKUP_ON_DARK, out: 'docs/brand/wordmark-on-dark.png', size: [840, 240] },
  { src: LOCKUP_ON_LIGHT, out: 'docs/brand/wordmark-on-light.png', size: [840, 240] },
];

const FONTS =
  'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600&display=swap';

function pageFor(svgMarkup, [width, height]) {
  return `<!doctype html>
<html><head><meta charset="utf-8" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="${FONTS}" rel="stylesheet" />
<style>
  html, body { margin: 0; padding: 0; background: transparent; }
  #shot { width: ${width}px; height: ${height}px; }
  #shot > svg { display: block; width: 100%; height: 100%; }
</style>
</head><body><div id="shot">${svgMarkup}</div></body></html>`;
}

function socialPreviewPage(lockupSvg, screenshotDataUri) {
  return `<!doctype html>
<html><head><meta charset="utf-8" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="${FONTS}" rel="stylesheet" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #0a0a0e;
    font-family: 'Geist', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  #shot {
    position: relative;
    width: 1280px;
    height: 640px;
    overflow: hidden;
    background:
      radial-gradient(680px 420px at 14% 18%, rgba(0, 212, 255, 0.14), transparent 70%),
      radial-gradient(620px 440px at 86% 82%, rgba(34, 197, 94, 0.12), transparent 70%),
      radial-gradient(500px 360px at 66% 24%, rgba(139, 92, 246, 0.12), transparent 70%),
      #0a0a0e;
    display: flex;
    align-items: center;
    padding: 52px 0 52px 60px;
    gap: 44px;
  }
  .grid-bg {
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(to right, rgba(255, 255, 255, 0.03) 1px, transparent 1px),
      linear-gradient(to bottom, rgba(255, 255, 255, 0.03) 1px, transparent 1px);
    background-size: 40px 40px;
    mask-image: radial-gradient(ellipse 85% 85% at 50% 50%, #000 35%, transparent 100%);
    pointer-events: none;
  }
  .left {
    position: relative;
    z-index: 2;
    flex: 0 0 520px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    height: 100%;
    padding: 8px 0;
  }
  .lockup {
    width: 280px;
    height: auto;
  }
  .lockup svg {
    display: block;
    width: 100%;
    height: auto;
  }
  .copy {
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  h1 {
    margin: 0;
    font-size: 52px;
    font-weight: 800;
    line-height: 1.06;
    letter-spacing: -0.035em;
    color: #f1f5f9;
  }
  h1 .accent {
    background: linear-gradient(90deg, #00d4ff 0%, #22c55e 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }
  .sub {
    margin: 0;
    font-size: 20px;
    font-weight: 400;
    line-height: 1.48;
    color: #94a3b8;
    max-width: 490px;
  }
  .pills {
    display: flex;
    flex-wrap: nowrap;
    gap: 8px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 7px 12px;
    border-radius: 999px;
    background: rgba(22, 22, 29, 0.9);
    border: 1px solid rgba(255, 255, 255, 0.1);
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    font-weight: 500;
    color: #cbd5e1;
    white-space: nowrap;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }
  .dot.cyan { background: #00d4ff; box-shadow: 0 0 8px rgba(0, 212, 255, 0.7); }
  .dot.green { background: #22c55e; box-shadow: 0 0 8px rgba(34, 197, 94, 0.7); }
  .dot.violet { background: #8b5cf6; box-shadow: 0 0 8px rgba(139, 92, 246, 0.7); }
  .right {
    position: relative;
    z-index: 2;
    flex: 1;
    height: 100%;
    display: flex;
    align-items: center;
  }
  .window {
    width: 760px;
    height: 516px;
    border-radius: 14px;
    overflow: hidden;
    background: #101116;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow:
      0 28px 70px rgba(0, 0, 0, 0.65),
      0 0 0 1px rgba(0, 212, 255, 0.08);
    transform: perspective(1400px) rotateY(-4deg) rotateX(1deg);
    transform-origin: left center;
  }
  .window img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: left top;
  }
</style>
</head><body>
  <div id="shot">
    <div class="grid-bg"></div>
    <div class="left">
      <div class="lockup">${lockupSvg}</div>
      <div class="copy">
        <h1>Run AI coding agents <span class="accent">side by side.</span></h1>
        <p class="sub">Persistent xterm.js terminals, Git worktree isolation, and a tiled grid for Claude Code, Codex, Antigravity &amp; more.</p>
      </div>
      <div class="pills">
        <span class="pill"><span class="dot cyan"></span>Windows · macOS</span>
        <span class="pill"><span class="dot green"></span>Git Worktrees</span>
        <span class="pill"><span class="dot violet"></span>Tauri · Rust · React</span>
      </div>
    </div>
    <div class="right">
      <div class="window">
        <img src="${screenshotDataUri}" alt="Buildmesh agent grid" />
      </div>
    </div>
  </div>
</body></html>`;
}

/** Write the canonical mark to each served path, with a do-not-edit banner. */
function writeSvgCopies() {
  const source = readFileSync(resolve(repoRoot, COMPACT), 'utf8');
  for (const target of SVG_COPIES) {
    const outPath = resolve(repoRoot, target);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${GENERATED_BANNER}\n${source}`);
    console.log(`  ${target}  <- ${COMPACT}`);
  }
}

async function rasterise() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });

    for (const job of JOBS) {
      const svgMarkup = readFileSync(resolve(repoRoot, job.src), 'utf8');
      await page.setContent(pageFor(svgMarkup, job.size), { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready);
      // The lockups set their wordmark at weight 800. `fonts.ready` can settle
      // before that face is rasterised, which would bake a faux-bold 700, so
      // the weight is requested explicitly here (and 800 is in FONTS above).
      await page.evaluate(() => document.fonts.load('800 42px Geist'));

      const outPath = resolve(repoRoot, job.out);
      mkdirSync(dirname(outPath), { recursive: true });
      await page.locator('#shot').screenshot({ path: outPath, omitBackground: true });
      console.log(`  ${job.out}  ${job.size[0]}x${job.size[1]}  <- ${job.src}`);
    }

    const lockupSvg = readFileSync(resolve(repoRoot, LOCKUP_ON_DARK), 'utf8');
    const shotBase64 = readFileSync(resolve(repoRoot, SOCIAL_PREVIEW_SCREENSHOT)).toString('base64');
    await page.setViewportSize({ width: 1280, height: 640 });
    await page.setContent(
      socialPreviewPage(lockupSvg, `data:image/png;base64,${shotBase64}`),
      { waitUntil: 'load' },
    );
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => Promise.all([
      document.fonts.load('800 52px Geist'),
      document.fonts.load('500 12px "JetBrains Mono"'),
    ]));
    const socialOutPath = resolve(repoRoot, SOCIAL_PREVIEW_OUT);
    mkdirSync(dirname(socialOutPath), { recursive: true });
    await page.locator('#shot').screenshot({ path: socialOutPath });
    console.log(`  ${SOCIAL_PREVIEW_OUT}  1280x640  <- ${LOCKUP_ON_DARK} + ${SOCIAL_PREVIEW_SCREENSHOT}`);
  } finally {
    // A failed job must not leak a Chromium process.
    await browser.close();
  }
}

async function main() {
  if (process.argv.includes('--android-only')) {
    writeAndroidVectors();
    return;
  }
  console.log(`SVG copies from ${COMPACT}:`);
  writeSvgCopies();
  console.log('\nAndroid vectors:');
  writeAndroidVectors();
  console.log('\nRasters:');
  await rasterise();
  console.log(`\nDone. Repo root: ${relative(process.cwd(), repoRoot) || '.'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
