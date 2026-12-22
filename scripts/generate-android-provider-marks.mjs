import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const registry = resolve(root, 'src/lib/brandRegistry.tsx');
const markSize = 16;
const argumentCounts = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

function brands() {
  const source = ts.transpileModule(readFileSync(registry, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const load = createRequire(registry);
  const module = { exports: {} };
  const requireAsset = id => /\.(svg|png)$/.test(id) ? { default: resolve(dirname(registry), id) } : load(id);
  new Function('require', 'module', 'exports', source)(requireAsset, module, module.exports);
  const { BRANDS, BRAND_REGISTRY } = module.exports;
  return BRANDS.map(brand => ({
    ...brand,
    ids: [...BRAND_REGISTRY].filter(([, entry]) => entry.id === brand.id).map(([id]) => id),
  }));
}

export function normalisePath(data) {
  const number = /[\s,]*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/iy;
  const flag = /[\s,]*([01])/y;
  const output = [];
  let offset = 0;
  const read = pattern => {
    pattern.lastIndex = offset;
    const match = pattern.exec(data);
    if (!match) throw new Error(`Unreadable path data at ${offset}: ${data.slice(offset, offset + 20)}`);
    offset = pattern.lastIndex;
    return match[1];
  };
  while (/\S/.test(data.slice(offset))) {
    while (/[\s,]/.test(data[offset])) offset += 1;
    const command = data[offset++];
    const count = argumentCounts[command.toLowerCase()];
    if (count === undefined) throw new Error(`Unsupported path command ${command}`);
    const values = [];
    do {
      for (let index = 0; index < count; index += 1) {
        values.push(read(command.toLowerCase() === 'a' && (index === 3 || index === 4) ? flag : number));
      }
    } while (count > 0 && /^[\s,]*[+\-.\d]/.test(data.slice(offset)));
    output.push(command + values.join(','));
  }
  return output.join('');
}

function attributes(text) {
  return Object.fromEntries([...text.matchAll(/([\w:-]+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
}

function shapePath(tag, shape) {
  const value = name => Number(shape[name] ?? 0);
  if (tag === 'path') return normalisePath(shape.d);
  if (tag === 'line') return `M${value('x1')},${value('y1')}L${value('x2')},${value('y2')}`;
  if (tag === 'polyline') return `M${shape.points.trim().split(/\s+/).join(',')}`;
  const [x, y, width, height, radius] = ['x', 'y', 'width', 'height', 'rx'].map(value);
  const corner = (dx, dy) => `a${radius},${radius},0,0,1,${dx},${dy}`;
  return `M${x + radius},${y}h${width - 2 * radius}${corner(radius, radius)}v${height - 2 * radius}${corner(-radius, radius)}` +
    `h${2 * radius - width}${corner(-radius, -radius)}v${2 * radius - height}${corner(radius, -radius)}z`;
}

function horizontalStops(line, stops) {
  const percent = (value, fallback) => Math.round(value === undefined ? fallback : value.endsWith('%') ? parseFloat(value) : Number(value) * 100);
  const spans = percent(line.x1, 0) === 0 && percent(line.x2, 100) === 100 && percent(line.y1, 0) === percent(line.y2, 0);
  const plain = !line.gradientUnits && !line.gradientTransform && stops.length === 2
    && percent(stops[0].offset, 0) === 0 && percent(stops[1].offset, 0) === 100;
  if (!spans || !plain) throw new Error(`The provider mark uses an unsupported gradient ${line.id}`);
  return stops.map(stop => stop['stop-color']);
}

export function vectorDrawable(svg) {
  const header = attributes(/<svg\b([^>]*)>/.exec(svg)[1]);
  const [left, top, width, height] = header.viewBox.split(/\s+/).map(Number);
  const unsupported = [...svg.matchAll(/<([a-zA-Z]+)\b/g)].map(match => match[1])
    .find(tag => !['svg', 'title', 'desc', 'defs', 'linearGradient', 'stop', 'path', 'line', 'polyline', 'rect'].includes(tag));
  if (unsupported || /\stransform=/.test(svg)) throw new Error(`The provider mark uses an unsupported ${unsupported ? `<${unsupported}>` : 'transform'}`);
  const gradients = new Map([...svg.matchAll(/<linearGradient\b([^>]*)>([\s\S]*?)<\/linearGradient>/g)].map(match => [
    attributes(match[1]).id, horizontalStops(attributes(match[1]), [...match[2].matchAll(/<stop\b([^>]*)>/g)].map(stop => attributes(stop[1]))),
  ]));
  const colour = value => value === 'currentColor' || value === 'white' || /^#fff$/i.test(value) ? '#FFFFFF' : value.toUpperCase();
  const paths = [...svg.matchAll(/<(path|line|polyline|rect)\b([^>]*?)\/?>/g)].map(([, tag, text]) => {
    const shape = { ...header, ...attributes(text) };
    const lines = [];
    let gradient = '';
    if (shape.fill?.startsWith('url(')) {
      const [start, end] = gradients.get(shape.fill.slice(5, -1));
      gradient = `<aapt:attr name="android:fillColor"><gradient android:startX="${left}" android:startY="${top}" android:endX="${left + width}" android:endY="${top}" android:startColor="${start}" android:endColor="${end}" android:type="linear" /></aapt:attr>`;
    } else if (shape.fill !== 'none') lines.push(`android:fillColor="${colour(shape.fill)}"`);
    if (shape['fill-opacity']) lines.push(`android:fillAlpha="${shape['fill-opacity']}"`);
    if (shape['fill-rule'] === 'evenodd') lines.push('android:fillType="evenOdd"');
    if (shape.stroke) {
      lines.push(`android:strokeColor="${colour(shape.stroke)}"`, `android:strokeWidth="${shape['stroke-width'] ?? 1}"`);
      if (shape['stroke-linecap']) lines.push(`android:strokeLineCap="${shape['stroke-linecap']}"`);
      if (shape['stroke-linejoin']) lines.push(`android:strokeLineJoin="${shape['stroke-linejoin']}"`);
    }
    lines.push(`android:pathData="${shapePath(tag, shape)}"`);
    return `    <path ${lines.join(' ')}${gradient ? `>${gradient}</path>` : ' />'}`;
  });
  if (paths.length === 0) throw new Error('The provider mark draws nothing');
  const body = left || top
    ? `  <group android:translateX="${-left}" android:translateY="${-top}">\n${paths.join('\n')}\n  </group>`
    : paths.join('\n');
  const size = value => Number((markSize * value / Math.max(width, height)).toFixed(2));
  return `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android" xmlns:aapt="http://schemas.android.com/aapt"
  xmlns:tools="http://schemas.android.com/tools" tools:ignore="VectorPath"
  android:width="${size(width)}dp" android:height="${size(height)}dp" android:viewportWidth="${width}" android:viewportHeight="${height}">
${body}
</vector>
`;
}

export function androidProviderMarks(target = root) {
  const resources = resolve(target, 'android/app/src/main/res');
  const files = new Map();
  const images = new Map();
  const drawables = new Map();
  const rows = brands().map(brand => {
    const { icon } = brand;
    const key = icon.kind === 'inline' ? icon.component : icon.src;
    if (!drawables.has(key)) {
      const name = `provider_${brand.id.replaceAll('-', '_')}`;
      drawables.set(key, name);
      if (icon.kind === 'image' && icon.src.endsWith('.png')) images.set(resolve(resources, `drawable-nodpi/${name}.png`), icon.src);
      else files.set(resolve(resources, `drawable/${name}.xml`), vectorDrawable(
        icon.kind === 'inline' ? renderToStaticMarkup(createElement(icon.component, {})) : readFileSync(icon.src, 'utf8'),
      ));
    }
    const ids = brand.ids.map(id => `"${id}"`).join(', ');
    return `        ProviderMark(listOf(${ids}), 0xff${brand.chipHex.slice(1).toLowerCase()}L, R.drawable.${drawables.get(key)}),`;
  });
  files.set(resolve(target, 'android/app/src/main/java/dev/buildmesh/remote/ProviderMarkTable.kt'), `package dev.buildmesh.remote

import androidx.annotation.DrawableRes

data class ProviderMark(val ids: List<String>, val chip: Long, @param:DrawableRes val drawable: Int)

object ProviderMarkTable {
    val entries: List<ProviderMark> = listOf(
${rows.join('\n')}
    )
}
`);
  return { files, images };
}

function orphanDrawables(target, { files, images }) {
  const expected = new Set([...files.keys(), ...images.keys()]);
  return ['drawable', 'drawable-nodpi'].map(name => resolve(target, 'android/app/src/main/res', name)).filter(existsSync)
    .flatMap(folder => readdirSync(folder).filter(name => name.startsWith('provider_')).map(name => resolve(folder, name)))
    .filter(path => !expected.has(path));
}

export function staleProviderMarks(target = root) {
  const marks = androidProviderMarks(target);
  const { files, images } = marks;
  return [
    ...[...files].filter(([path, content]) => !existsSync(path) || readFileSync(path, 'utf8').replaceAll('\r\n', '\n') !== content).map(([path]) => path),
    ...[...images].filter(([path, source]) => !existsSync(path) || !readFileSync(path).equals(readFileSync(source))).map(([path]) => path),
    ...orphanDrawables(target, marks),
  ].map(path => basename(path));
}

export function writeProviderMarks(target = root) {
  const marks = androidProviderMarks(target);
  const { files, images } = marks;
  for (const path of [...files.keys(), ...images.keys()]) mkdirSync(dirname(path), { recursive: true });
  for (const [path, content] of files) writeFileSync(path, content);
  for (const [path, source] of images) copyFileSync(source, path);
  for (const path of orphanDrawables(target, marks)) rmSync(path);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--check')) {
    const stale = staleProviderMarks();
    if (stale.length > 0) {
      process.stderr.write(`Android provider marks differ from src/lib/brandRegistry.tsx (${stale.join(', ')}). Run npm run android:provider-marks.\n`);
      process.exitCode = 1;
    }
  } else {
    writeProviderMarks();
  }
}
