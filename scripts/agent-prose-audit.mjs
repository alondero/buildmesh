#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripFencedCode } from './check-docs.mjs';

const ROOT_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'CONTEXT.md',
  'DESIGN.md',
  'docs/knowledge-primer.md',
  'docs/documentation-standards.md',
];
const ROOT_DIRS = [
  '.claude/skills',
  '.cursor',
  'docs/agents',
  'docs/adr',
  'docs/development',
  'docs/specs',
];

function posix(path) {
  return path.replaceAll('\\', '/');
}

function walkMarkdown(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(path, out);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(path);
  }
  return out;
}

export function collectAgentTextFiles(root = process.cwd()) {
  const files = new Set();
  for (const file of ROOT_FILES) {
    const path = join(root, file);
    if (existsSync(path)) files.add(posix(file));
  }
  for (const dir of ROOT_DIRS) {
    for (const path of walkMarkdown(join(root, dir))) {
      files.add(posix(relative(root, path)));
    }
  }
  return [...files].sort();
}

function normalizeLines(lines) {
  return lines.join(' ').replace(/\s+/g, ' ').trim();
}

function isTableSeparator(line) {
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function isListStart(line) {
  return /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
}

function isBlockBoundary(line) {
  return !line.trim() || /^(#{1,6})\s+/.test(line) || isListStart(line) || /^\s*\|/.test(line);
}

export function extractClaims(markdown) {
  const lines = stripFencedCode(markdown).split(/\r?\n/);
  const claims = [];
  const push = (kind, startLine, endLine, parts) => {
    const text = normalizeLines(parts);
    if (!text) return;
    claims.push({
      kind,
      startLine,
      endLine,
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
    });
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const startLine = index + 1;
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      push('heading', startLine, startLine, [heading[2]]);
      index += 1;
      continue;
    }

    if (isListStart(line)) {
      const parts = [line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')];
      let endLine = startLine;
      index += 1;
      while (index < lines.length) {
        const next = lines[index];
        if (!next.trim()) break;
        if (isBlockBoundary(next) && !/^\s{2,}\S/.test(next)) break;
        if (/^\s{2,}\S/.test(next) && !isListStart(next)) {
          parts.push(next.trim());
          endLine = index + 1;
          index += 1;
          continue;
        }
        break;
      }
      push('bullet', startLine, endLine, parts);
      continue;
    }

    if (/^\s*\|/.test(line)) {
      if (!isTableSeparator(line) && !/^\s*\|\s*-/.test(line)) {
        const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
        const isHeader = lines[index + 1] && isTableSeparator(lines[index + 1]);
        if (!isHeader) push('table-row', startLine, startLine, cells);
      }
      index += 1;
      continue;
    }

    const parts = [line.trim()];
    let endLine = startLine;
    index += 1;
    while (index < lines.length && lines[index].trim() && !isBlockBoundary(lines[index])) {
      parts.push(lines[index].trim());
      endLine = index + 1;
      index += 1;
    }
    push(line.trimStart().startsWith('>') ? 'blockquote' : 'paragraph', startLine, endLine, parts);
  }
  return claims;
}

const RESTATE_PATTERNS = [
  /\b(?:react|zustand|xterm\.js|tailwind|typescript|vite|tauri|rust|rusqlite|git2|tokio)\b[^.]*\b\d+(?:\.\d+)+/i,
  /^`(?:src|src-tauri|tests|scripts|docs|android|mobile)\/[^`]*`\s+[—-]\s+/,
  /^(?:frontend|backend|testing):\s+/i,
  /^`[^`]+`\s+—\s+/,
];
const ENFORCEABLE_PATTERNS = [
  /\b(?:must|shall|never|always|required|requires|reject(?:s|ed)?|forbid(?:s|den)?|may not|cannot|only)\b/i,
  /\bdo(?:es)? not\b|\bdon't\b|\bno longer\b/i,
  /\b(?:fails?|pass(?:es|ed)?|errors?)\s+(?:when|if|unless|at|on)\b/i,
  /\b(?:npm|cargo|npx|node|git)\s+(?:run|test|check|exec)\b/i,
  /\bis the only (?:module|place|entry point|writer|owner)\b/i,
  /\bbelongs? in\b/i,
  /\bmust not\b/i,
];

export function classifyClaim(text) {
  const value = typeof text === 'string' ? text : text.text;
  if (RESTATE_PATTERNS.some((pattern) => pattern.test(value))) {
    return { category: 'restates-code', confidence: 'medium', reason: 'names versions, paths, or project structure available from the environment' };
  }
  if (ENFORCEABLE_PATTERNS.some((pattern) => pattern.test(value))) {
    return { category: 'mechanically-enforceable', confidence: 'medium', reason: 'contains a binary obligation, prohibition, ownership boundary, or executable check' };
  }
  return { category: 'judgment', confidence: 'low', reason: 'no deterministic restatement or enforcement signal matched' };
}

function emptyTotals() {
  return {
    files: 0,
    bytes: 0,
    claims: 0,
    claimBytes: 0,
    categories: {
      'restates-code': { claims: 0, bytes: 0 },
      'mechanically-enforceable': { claims: 0, bytes: 0 },
      judgment: { claims: 0, bytes: 0 },
    },
  };
}

export function auditAgentProse(root = process.cwd()) {
  const audit = { root: resolve(root), files: [], totals: emptyTotals() };
  for (const path of collectAgentTextFiles(root)) {
    const fullPath = join(root, ...path.split('/'));
    const markdown = readFileSync(fullPath, 'utf8');
    const claims = extractClaims(markdown).map((claim) => ({ ...claim, ...classifyClaim(claim) }));
    const bytes = statSync(fullPath).size;
    const file = { path, bytes, claims };
    audit.files.push(file);
    audit.totals.files += 1;
    audit.totals.bytes += bytes;
    audit.totals.claims += claims.length;
    audit.totals.claimBytes += claims.reduce((sum, claim) => sum + claim.bytes, 0);
    for (const claim of claims) {
      audit.totals.categories[claim.category].claims += 1;
      audit.totals.categories[claim.category].bytes += claim.bytes;
    }
  }
  return audit;
}


export function dispositionForPath(path) {
  if (path === 'AGENTS.md') return 'always-loaded pointer; keep minimal';
  if (path === 'CLAUDE.md') return 'always-loaded root; keep compressed to non-mechanical routing';
  if (path === 'CONTEXT.md' || path === 'DESIGN.md') return 'domain reference; retain judgment, enforce concrete invariants in tests';
  if (path === 'docs/knowledge-primer.md') return 'routing index; compressed and byte-budgeted, detail owned elsewhere';
  if (path === 'docs/documentation-standards.md') return 'documentation contract; enforceable portions covered by check-docs';
  if (path.startsWith('.claude/skills/')) return 'progressive-disclosure skill; metadata enforced, body retained only for routing value';
  if (path.startsWith('docs/adr/')) return 'decision record; historical judgment, not always-loaded';
  if (path.startsWith('docs/specs/')) return 'specification reference; retained for originating requirements, not always-loaded';
  if (path.startsWith('docs/development/')) return 'owner reference; retain contracts and judgment, convert invariants to tests or lints';
  if (path.startsWith('docs/agents/')) return 'active workflow reference; evergreen and mechanically checked where possible';
  return 'review manually';
}

export function renderMarkdownReport(audit) {
  const lines = [
    '# Agent-facing prose inventory',
    '',
    `Files: ${audit.totals.files}; file bytes: ${audit.totals.bytes}; classified claim bytes: ${audit.totals.claimBytes}.`,
    'Classification is heuristic and marks conversion candidates, not final human judgment.',
    '',
    '| File | Bytes | Restates code | Mechanically enforceable | Judgment | Claims | Disposition |',
    '|---|---:|---:|---:|---:|---:|---|',
  ];
  for (const file of audit.files) {
    const counts = {
      'restates-code': { claims: 0, bytes: 0 },
      'mechanically-enforceable': { claims: 0, bytes: 0 },
      judgment: { claims: 0, bytes: 0 },
    };
    for (const claim of file.claims) {
      counts[claim.category].claims += 1;
      counts[claim.category].bytes += claim.bytes;
    }
    const cell = (category) => `${counts[category].claims} / ${counts[category].bytes} B`;
    lines.push(`| ${file.path} | ${file.bytes} | ${cell('restates-code')} | ${cell('mechanically-enforceable')} | ${cell('judgment')} | ${file.claims.length} | ${dispositionForPath(file.path)} |`);
  }
  lines.push('', '## Totals', '');
  for (const [category, total] of Object.entries(audit.totals.categories)) {
    lines.push(`- ${category}: ${total.claims} claims, ${total.bytes} bytes`);
  }
  return `${lines.join('\n')}\n`;
}

function main() {
  const json = process.argv.includes('--json');
  const audit = auditAgentProse(process.cwd());
  if (json) console.log(JSON.stringify(audit, null, 2));
  else process.stdout.write(renderMarkdownReport(audit));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
