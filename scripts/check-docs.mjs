#!/usr/bin/env node
// Documentation contract gate. This is intentionally dependency-free so it can
// run before `npm ci` and from every supported shell.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { parseHarnessLabel, parseProviderVariants } from './check-readme-drift.mjs';
import { hasDocumentationExemption, isBehaviorSensitivePath, isDocumentationPath } from '../.claude/hooks/guard-documentation.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(scriptDir, '..');

export const REQUIRED_PATHS = [
  'README.md',
  'CONTRIBUTING.md',
  'CONTEXT.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'docs/README.md',
  'docs/documentation-standards.md',
  'docs/user-guide.md',
  'docs/troubleshooting.md',
  'docs/development/README.md',
  'docs/releases/README.md',
  'docs/adr/README.md',
  'docs/specs/README.md',
];

const DOC_HUB_LINKS = [
  'user-guide.md',
  'troubleshooting.md',
  'development/README.md',
  'releases/README.md',
  'documentation-standards.md',
  'adr/README.md',
  'specs/README.md',
];

// Documents every agent loads before it can do any work, with the byte ceiling
// each one must stay under. These are the read-cost budget: an always-loaded
// document that passes this gate can still be read whole without dominating the
// context window. Raise a ceiling deliberately in a change that earns it, not
// because a section happened to land there. Non-loaded reference documents
// (docs/development/*, docs/adr/*, docs/specs/*) are deliberately unbounded --
// they are read by section on demand (issue #2045).
export const ALWAYS_LOADED_DOC_BUDGETS = {
  'CLAUDE.md': 2560,
  'CONTEXT.md': 48 * 1024,
  'docs/agents/engineering.md': 4 * 1024,
  'docs/knowledge-primer.md': 10 * 1024,
};

// The plain filesystem walk, kept for the skill corpus (tracked tooling rather
// than documents). The Markdown collector below reads git's view instead.
function walkMarkdown(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return walkMarkdown(path);
    return entry.isFile() && entry.name.toLowerCase().endsWith('.md') ? [path] : [];
  });
}

// The corpus is the Markdown git does not ignore. A local, gitignored draft
// under docs/ -- a security page kept off the public tree, session scratch -- is
// not a document this gate owns, and failing the status contract over work
// nobody committed is a false alarm (issue #2408). The listing flags are the
// ones harness.mjs fingerprints a worktree with (treePaths), reused here so
// both gates ask git the same question. Returns null when git declines to
// answer -- it fails outside a work tree, and a non-empty `--show-prefix` means
// `root` is not the top, where the path prefixes below would mean something
// else -- so the caller falls back to the walk.
function gitVisibleMarkdown(root) {
  const options = { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 };
  try {
    const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { ...options, stdio: ['ignore', 'pipe', 'ignore'] });
    if (prefix.trim() !== '') return null;
    return execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'docs', '.github'],
      { ...options, stdio: ['ignore', 'pipe', 'ignore'] },
    )
      .split('\0')
      .filter(Boolean)
      .filter((path) => path.toLowerCase().endsWith('.md'))
      .map((path) => resolve(root, ...path.split('/')))
      .filter(existsSync);
  } catch {
    return null;
  }
}

export function collectMarkdownFiles(root = repoRoot) {
  const collected = gitVisibleMarkdown(root) ?? [
    ...walkMarkdown(resolve(root, 'docs')),
    ...walkMarkdown(resolve(root, '.github')),
  ];
  // Entry documents that are neither under docs/ nor .github/ still carry
  // relative links an agent follows: the always-loaded CLAUDE.md, the skill
  // task recipes, and the fuzz corpus README whose cross-directory link broke
  // in #2170 while this gate only walked docs/ and .github/.
  return [
    ...collected,
    ...walkMarkdown(resolve(root, '.claude')),
    ...walkMarkdown(resolve(root, 'src-tauri', 'fuzz')),
    ...['README.md', 'CONTRIBUTING.md', 'CONTEXT.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'CLAUDE.md']
      .map((file) => resolve(root, file))
      .filter(existsSync),
  ];
}

export function pathExistsExactly(root, target) {
  const relativePath = relative(root, target);
  if (!relativePath || relativePath === '.') return existsSync(root);
  if (relativePath.startsWith('..') || isAbsolute(relativePath)) return false;
  let current = root;
  for (const part of relativePath.split(/[\\/]/).filter(Boolean)) {
    const entry = readdirSync(current).find((name) => name === part);
    if (!entry) return false;
    current = resolve(current, entry);
  }
  return existsSync(current);
}

export function githubAnchor(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[`*_~]/g, '')
    // GitHub's generated anchor retains the two spaces surrounding a
    // standalone ampersand as two hyphens; preserve that observable form.
    .replace(/\s*&\s*/g, '--')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-{3,}/g, '--');
}

export function stripFencedCode(markdown) {
  return markdown.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, '');
}

export function markdownHeadings(markdown) {
  return [...stripFencedCode(markdown).matchAll(/^(#{1,6})\s+(.+?)\s*#*\s*$/gm)].map((match) => ({
    level: match[1].length,
    text: match[2].trim(),
    anchor: githubAnchor(match[2]),
  }));
}

export function extractMarkdownLinks(markdown) {
  const links = [];
  const linkPattern = /(!?)\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)/g;
  for (const match of stripFencedCode(markdown).matchAll(linkPattern)) {
    const target = (match[3] ?? match[4]).trim();
    links.push({ target, image: match[1] === '!', alt: match[2] });
  }
  return links;
}

export function hasDocumentStatus(markdown) {
  return /^Status:\s*\S.+$/m.test(markdown)
    || /^##\s+Status\s*\n+\s*\S.+$/m.test(markdown);
}

export function checkDocumentationImpact({ changedFiles = [], commitMessages = [] } = {}) {
  const sensitive = changedFiles.filter(isBehaviorSensitivePath);
  if (sensitive.length === 0) return [];
  const hasDocumentation = changedFiles.some(isDocumentationPath);
  const hasExemption = commitMessages.some(hasDocumentationExemption);
  if (hasDocumentation || hasExemption) return [];
  return [
    `[documentation-impact] ${sensitive.join(', ')} changed without a documentation update or a `
      + '`docs: none — <reason>` commit message',
  ];
}

// A machine-local pointer works only on the computer that wrote it: a drive
// letter or UNC share names nothing on another checkout, and a file: URL at
// best opens the reviewer's own filesystem. External http(s)/mailto targets
// are portable and stay external, but these two shapes must not reach the
// external skip that used to hide them (#2065, #2824).
function isMachineLocalTarget(target) {
  return /^file:/i.test(target) || /^(?:[a-z]:[\\/]|\\\\[^\\/])/i.test(target);
}

function isExternalTarget(target) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target);
}

function resolveLocalTarget(source, target, root) {
  const withoutFragment = target.split('#', 1)[0].split('?', 1)[0];
  if (!withoutFragment) return source;
  let decoded = withoutFragment;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    // Keep the original path; the existence check below will give a useful error.
  }
  return resolve(dirname(source), decoded);
}

export function checkLocalLinks({ root = repoRoot, files = collectMarkdownFiles(root) } = {}) {
  const failures = [];
  for (const source of files) {
    const markdown = readFileSync(source, 'utf8');
    for (const { target, image, alt } of extractMarkdownLinks(markdown)) {
      if (isMachineLocalTarget(target)) {
        failures.push(`${relative(root, source)}: machine-local ${image ? 'image' : 'link'} "${target}" is not portable; use a repository-relative path`);
        continue;
      }
      if (isExternalTarget(target)) continue;
      const fragmentIndex = target.indexOf('#');
      const fragment = fragmentIndex === -1 ? '' : target.slice(fragmentIndex + 1);
      const targetPath = resolveLocalTarget(source, target, root);
      if (!pathExistsExactly(root, targetPath)) {
        failures.push(`${relative(root, source)}: broken local ${image ? 'image' : 'link'} "${target}"`);
        continue;
      }
      if (fragment && statSync(targetPath).isFile() && targetPath.toLowerCase().endsWith('.md')) {
        const anchors = new Set(markdownHeadings(readFileSync(targetPath, 'utf8')).map((heading) => heading.anchor));
        if (!anchors.has(fragment.toLowerCase())) {
          failures.push(`${relative(root, source)}: missing anchor "#${fragment}" in "${relative(root, targetPath)}"`);
        }
      }
      if (image && !alt.trim()) {
        failures.push(`${relative(root, source)}: image link has empty alt text "${target}"`);
      }
      if (image && !targetPath.toLowerCase().match(/\.(?:png|jpe?g|gif|svg|webp|avif)$/)) {
        failures.push(`${relative(root, source)}: image target is not a raster/vector image "${target}"`);
      }
    }
  }
  return failures;
}

export function checkAlwaysLoadedBudgets({ root = repoRoot, budgets = ALWAYS_LOADED_DOC_BUDGETS } = {}) {
  const failures = [];
  for (const [relativePath, budget] of Object.entries(budgets)) {
    const path = resolve(root, relativePath);
    if (!existsSync(path)) {
      failures.push(`always-loaded document is missing: ${relativePath}`);
      continue;
    }
    const bytes = statSync(path).size;
    if (bytes > budget) {
      failures.push(
        `${relativePath} is ${formatKilobytes(bytes)}, over its `
        + `${formatKilobytes(budget)} budget for always-loaded documents. `
        + 'Move the detail into the owner doc it belongs to and link to it here.',
      );
    }
  }
  return failures;
}

function formatKilobytes(bytes) {
  return `${Math.round((bytes / 1024) * 10) / 10} KB`;
}

export const KNOWLEDGE_PRIMER_ANTI_PATTERN_BUDGET = 2800;

export function checkKnowledgePrimerCompression({
  root = repoRoot,
  budget = KNOWLEDGE_PRIMER_ANTI_PATTERN_BUDGET,
} = {}) {
  const path = resolve(root, 'docs', 'knowledge-primer.md');
  if (!existsSync(path)) return ['docs/knowledge-primer.md is missing'];
  const markdown = readFileSync(path, 'utf8');
  const match = /^## .*anti-patterns?[^\n]*\n/im.exec(markdown);
  if (!match) return [];
  const sectionStart = match.index + match[0].length;
  const remainder = markdown.slice(sectionStart);
  const nextHeading = remainder.search(/^## /m);
  const section = nextHeading === -1 ? remainder : remainder.slice(0, nextHeading);
  const bytes = Buffer.byteLength(section, 'utf8');
  if (bytes <= budget) return [];
  return [
    `docs/knowledge-primer.md anti-pattern section is ${formatKilobytes(bytes)}, over its `
      + `${formatKilobytes(budget)} budget. Move detail to the owner document or executable regression; `
      + 'keep only compressed routing here.',
  ];
}

// A repository path quoted in backticks is invisible to the Markdown link
// checker, so moving a file leaves a stale pointer behind that no gate notices.
// The signal is specific: a backticked docs/ path that no longer exists at the
// stated location but whose filename does exist elsewhere under docs/ -- the
// signature of a move. A path that exists nowhere is left alone, because that
// is a placeholder or a typo in prose, not a pointer a move broke.
export function checkBacktickedRepoPaths({ root = repoRoot, files = collectMarkdownFiles(root) } = {}) {
  const pattern = /`(docs\/[A-Za-z0-9_./-]+\.md)`/g;
  const failures = [];
  // Built from every document, not just `files`, so a target that moved is
  // still found when the caller checks a subset of the corpus.
  const byBasename = new Map();
  for (const file of collectMarkdownFiles(root)) {
    const relativePath = relative(root, file).replaceAll('\\', '/');
    if (!relativePath.endsWith('.md')) continue;
    const name = relativePath.split('/').pop();
    byBasename.set(name, [...(byBasename.get(name) ?? []), relativePath]);
  }

  for (const source of files) {
    const relativePath = relative(root, source).replaceAll('\\', '/');
    // Historical records name paths as they were when written.
    if (relativePath.startsWith('docs/archive/') || relativePath.startsWith('docs/specs/')
      || relativePath.startsWith('docs/learning/') || relativePath.startsWith('docs/adr/')) continue;
    const markdown = stripFencedCode(readFileSync(source, 'utf8'));
    for (const match of markdown.matchAll(pattern)) {
      const token = match[1];
      if (pathExistsExactly(root, resolve(root, token))) continue;
      const name = token.split('/').pop();
      const elsewhere = (byBasename.get(name) ?? []).filter((candidate) => candidate !== relativePath);
      if (elsewhere.length === 0) continue;
      failures.push(
        `${relativePath}: backticked path "${token}" no longer exists; `
        + `that file is now ${elsewhere[0]}`,
      );
    }
  }
  return failures;
}

const SKILL_PATH_TOKEN = /`([^`\n]+)`/g;

function isSkillRepoPath(token) {
  return /^(?:src|src-tauri|tests|scripts|docs|\.claude|\.github)\/\S+$/.test(token)
    || /^(?:README|CLAUDE|CONTEXT|CONTRIBUTING)\.md$/.test(token);
}

export function collectSkillFiles(root = repoRoot) {
  return walkMarkdown(resolve(root, '.claude', 'skills'));
}

export const SKILL_DESCRIPTION_BUDGET = 240;

export function checkSkillMetadata({ root = repoRoot, files = collectSkillFiles(root) } = {}) {
  const failures = [];
  const descriptions = new Map();
  for (const source of files) {
    const relativePath = relative(root, source).replaceAll('\\', '/');
    const markdown = readFileSync(source, 'utf8');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
    if (!frontmatter) {
      failures.push(`${relativePath}: skill is missing YAML frontmatter`);
      continue;
    }
    const name = /^name:\s*(\S+)\s*$/m.exec(frontmatter)?.[1];
    const description = /^description:\s*(.+?)\s*$/m.exec(frontmatter)?.[1];
    const directory = relativePath.split('/').at(-2);
    if (!name) failures.push(`${relativePath}: skill frontmatter is missing name`);
    else if (name !== directory) {
      failures.push(`${relativePath}: skill name "${name}" does not match directory "${directory}"`);
    }
    if (!description) {
      failures.push(`${relativePath}: skill frontmatter is missing description`);
    } else {
      const bytes = Buffer.byteLength(description, 'utf8');
      if (bytes > SKILL_DESCRIPTION_BUDGET) {
        failures.push(`${relativePath}: skill description is ${bytes} bytes, over its ${SKILL_DESCRIPTION_BUDGET}-byte budget`);
      }
      const key = description.toLowerCase().replace(/\s+/g, ' ').trim();
      if (descriptions.has(key)) {
        failures.push(`${relativePath}: skill description duplicates ${descriptions.get(key)}`);
      } else descriptions.set(key, relativePath);
    }
  }
  return failures;
}


export function checkActiveAgentDocsEvergreen({ root = repoRoot, files = collectMarkdownFiles(root) } = {}) {
  const failures = [];
  for (const source of files) {
    const relativePath = relative(root, source).replaceAll('\\', '/');
    if (!relativePath.startsWith('docs/agents/')) continue;
    const name = relativePath.split('/').at(-1);
    if (!/(?:^gh\d+-summary|(?:audit|summary))(?:-\d{4}-\d{2}-\d{2})?\.md$/i.test(name)) continue;
    failures.push(
      `${relativePath}: one-off audit/summary records do not belong in active agent instructions; `
      + 'move the evidence record to docs/archive or delete it once superseded',
    );
  }
  return failures;
}

// Task-recipe skills name the files an agent must open. A backticked path
// that does not exist sends that agent to a guess. This check proves the
// path exists. It does not prove the path is the right file for the step.
// Templates (`<area>`, `*`) are skipped. Fenced examples are skipped with
// the rest of the docs gate.
export function checkSkillPaths({ root = repoRoot, files = collectSkillFiles(root) } = {}) {
  const failures = [];
  for (const source of files) {
    const markdown = stripFencedCode(readFileSync(source, 'utf8'));
    const relativePath = relative(root, source).replaceAll('\\', '/');
    for (const match of markdown.matchAll(SKILL_PATH_TOKEN)) {
      const token = match[1];
      if (!isSkillRepoPath(token) || /[<>*]/.test(token) || token.includes('...')) continue;
      // A backticked doc link may name a heading (`file.md#anchor`). The file
      // is what has to exist; the heading is not a filesystem path.
      const withoutFragment = token.split('#', 1)[0].split('?', 1)[0];
      const bare = withoutFragment.endsWith('/') ? withoutFragment.slice(0, -1) : withoutFragment;
      const target = resolve(root, bare);
      if (!pathExistsExactly(root, target)) {
        failures.push(`${relativePath}: skill path "${token}" does not exist`);
        continue;
      }
      if (token.endsWith('/') && !statSync(target).isDirectory()) {
        failures.push(`${relativePath}: skill path "${token}" is not a directory`);
      }
    }
  }
  return failures;
}

export function checkDocumentation({ root = repoRoot, files = collectMarkdownFiles(root) } = {}) {
  const failures = [];
  const add = (anchor, message) => failures.push(`[${anchor}] ${message}`);

  for (const path of REQUIRED_PATHS) {
    if (!existsSync(resolve(root, path))) add('required-file', `missing required documentation file: ${path}`);
  }

  const hubPath = resolve(root, 'docs/README.md');
  if (existsSync(hubPath)) {
    const hub = readFileSync(hubPath, 'utf8');
    for (const link of DOC_HUB_LINKS) {
      if (!hub.includes(`](${link})`)) add('documentation-hub', `docs/README.md must link to ${link}`);
    }
  }

  for (const source of files.filter((path) => path.startsWith(resolve(root, 'docs')))) {
    const headings = markdownHeadings(readFileSync(source, 'utf8'));
    const relativePath = relative(root, source);
    const h1Count = headings.filter((heading) => heading.level === 1).length;
    if (h1Count === 0) {
      add('top-level-heading', `${relativePath} must have a level-one heading`);
    } else if (h1Count > 1) {
      add('top-level-heading', `${relativePath} must have exactly one level-one heading (found ${h1Count})`);
    }
  }

  for (const source of files) {
    const relativePath = relative(root, source).replaceAll('\\', '/');
    const releaseMatch = relativePath.match(/^docs\/releases\/(v\d+\.\d+\.\d+)\.md$/i);
    if (releaseMatch) {
      // One read serves both checks: the title needs text, and the terminator
      // has to be judged on the raw byte, not on decoded text.
      const bytes = readFileSync(source);
      const headings = markdownHeadings(bytes.toString('utf8'));
      const expectedTitle = `Buildmesh ${releaseMatch[1]}`;
      if (!headings.some(({ level, text }) => level === 1 && text === expectedTitle)) {
        add('release-note', `${relativePath} must have the title "${expectedTitle}"`);
      }
      if (bytes.length === 0 || bytes[bytes.length - 1] !== 0x0a) {
        add(
          'release-note-newline',
          `${relativePath} must end with a newline: the release workflow splices it into `
          + '$GITHUB_OUTPUT between heredoc delimiters, so an unterminated file is an easy '
          + 'one to write and a needless thing to carry',
        );
      }
    } else if (relativePath.startsWith('docs/releases/') && !/\/README\.md$/i.test(relativePath)) {
      add('release-note', `${relativePath} must be named vX.Y.Z.md`);
    }
    // A document outside the archive must declare whether it is current, so
    // "docs/development/ holds current contracts, docs/archive/ holds history"
    // is a checked property rather than a convention (issue #2045).
    const statusRequired = /^docs\/(?:adr|specs|development)\/[^/]+\.md$/i.test(relativePath)
      && !/\/README\.md$/i.test(relativePath);
    if (!statusRequired) continue;
    const markdown = readFileSync(source, 'utf8');
    if (!hasDocumentStatus(markdown)) {
      add('document-status', `${relativePath} must declare a current/proposed/superseded/historical status`);
    }
  }

  const harnessPath = resolve(root, 'src/types/generated/HarnessCapabilitiesTable.json');
  const userGuidePath = resolve(root, 'docs/user-guide.md');
  const matrixPath = resolve(root, 'docs/learning/harness-capabilities-matrix.md');
  if (existsSync(harnessPath) && existsSync(userGuidePath)) {
    const labels = parseHarnessLabel(readFileSync(harnessPath, 'utf8')) ?? {};
    const guide = readFileSync(userGuidePath, 'utf8');
    for (const label of Object.values(labels)) {
      if (!guide.includes(`| ${label} |`)) {
        add('harness-guide-coverage', `docs/user-guide.md is missing the ${label} harness row`);
      }
    }
    if (!existsSync(matrixPath)) {
      add('harness-matrix-coverage', 'docs/learning/harness-capabilities-matrix.md is missing');
    } else {
      const matrix = readFileSync(matrixPath, 'utf8');
      for (const label of Object.values(labels)) {
        if (!matrix.includes(`| ${label} |`)) {
          add('harness-matrix-coverage', `docs/learning/harness-capabilities-matrix.md is missing the ${label} harness row`);
        }
      }
    }
  }

  const providerPath = resolve(root, 'src/types/generated/Provider.ts');
  if (existsSync(providerPath) && existsSync(harnessPath)) {
    const variants = parseProviderVariants(readFileSync(providerPath, 'utf8'));
    const labels = parseHarnessLabel(readFileSync(harnessPath, 'utf8')) ?? {};
    for (const variant of variants) {
      if (!(variant in labels)) add('harness-source-coverage', `Provider variant ${variant} has no generated catalog label`);
    }
  }

  for (const failure of checkLocalLinks({ root, files })) add('local-links', failure);
  for (const failure of checkBacktickedRepoPaths({ root, files })) add('stale-pointer', failure);
  for (const failure of checkAlwaysLoadedBudgets({ root })) add('read-cost', failure);
  for (const failure of checkSkillMetadata({ root })) add('skill-metadata', failure);
  for (const failure of checkSkillPaths({ root })) add('skill-path', failure);
  for (const failure of checkKnowledgePrimerCompression({ root })) add('primer-compression', failure);
  for (const failure of checkActiveAgentDocsEvergreen({ root, files })) add('agent-doc-evergreen', failure);
  return failures;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function parseBaseArgument() {
  const args = process.argv.slice(2);
  if (args.length === 0) return null;
  if (args.length !== 2 || args[0] !== '--base') {
    throw new Error('Usage: node scripts/check-docs.mjs [--base <base-commit>]');
  }
  return args[1];
}

export function changedFilesSince(root, base) {
  const options = { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 };
  const requestedBase = String(base ?? '').trim();
  const candidate = !requestedBase || /^0+$/.test(requestedBase) ? 'HEAD' : requestedBase;
  try {
    const commit = execFileSync(
      'git',
      ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`],
      { ...options, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const changed = execFileSync('git', ['diff', '--name-only', '-z', commit, '--'], options).split('\0').filter(Boolean);
    const messages = execFileSync('git', ['log', `${commit}..HEAD`, '--format=%B%x00'], options);
    return {
      changedFiles: changed,
      commitMessages: messages.split('\0').filter(Boolean),
      base: candidate,
      skipped: false,
    };
  } catch (error) {
    return {
      changedFiles: [],
      commitMessages: [],
      base: candidate,
      skipped: true,
      reason: error.message,
    };
  }
}

if (isMain()) {
  let failures;
  try {
    const base = parseBaseArgument();
    failures = checkDocumentation();
    if (base) {
      const impact = changedFilesSince(repoRoot, base);
      if (impact.skipped) {
        console.warn(`Documentation impact check skipped for unavailable base "${impact.base}".`);
      } else {
        failures.push(...checkDocumentationImpact(impact));
      }
    }
  } catch (error) {
    console.error(`Documentation check failed: ${error.message}`);
    process.exitCode = 1;
    failures = null;
  }
  if (!failures) process.exitCode = 1;
  else if (failures.length > 0) {
    console.error(`Documentation check failed (${failures.length} issue${failures.length === 1 ? '' : 's'}):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`Documentation check passed (${collectMarkdownFiles().length} Markdown files checked).`);
  }
}
