import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NON_RUST_FENCES = new Set([
  'bash', 'console', 'css', 'csv', 'diff', 'html', 'ini', 'javascript', 'js', 'json', 'markdown', 'md', 'sh', 'shell', 'text', 'toml', 'ts', 'typescript', 'xml', 'yaml', 'yml',
]);

function docContent(line) {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith('///') && !trimmed.startsWith('//!')) return null;
  const content = trimmed.slice(3);
  return content.startsWith(' ') ? content.slice(1) : content;
}

function fenceInfo(content) {
  if (content.startsWith('```')) return { marker: '```', info: content.slice(3).trim() };
  if (content.startsWith('~~~')) return { marker: '~~~', info: content.slice(3).trim() };
  return null;
}

export function hasRunnableDoctests(source) {
  let openFence = null;
  let runnable = false;
  let previousBlank = true;
  for (const line of source.split(/\r?\n/)) {
    const content = docContent(line);
    if (content === null) {
      previousBlank = true;
      continue;
    }
    const fence = fenceInfo(content);
    if (openFence) {
      if (fence?.marker === openFence.marker) openFence = null;
      continue;
    }
    if (fence) {
      openFence = fence;
      const annotations = fence.info.split(/[\s,]+/).map(part => part.trim().toLowerCase()).filter(Boolean);
      if (!annotations.includes('ignore')) {
        const language = annotations[0] ?? '';
        if (!language || !NON_RUST_FENCES.has(language)) runnable = true;
      }
    } else if (!content.trim()) {
      previousBlank = true;
      continue;
    } else if (previousBlank && (content.startsWith('    ') || content.startsWith('\t'))) {
      runnable = true;
    }
    previousBlank = false;
  }
  if (openFence) throw new Error('Unterminated Rust documentation code fence.');
  return runnable;
}

function sourceFiles(root) {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(root, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : entry.name.endsWith('.rs') ? [file] : [];
  });
}

export function treeHasRunnableDoctests(root) {
  return sourceFiles(root).some(file => hasRunnableDoctests(fs.readFileSync(file, 'utf8')));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(`${treeHasRunnableDoctests(process.argv[2] ?? 'src-tauri/src')}\n`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
