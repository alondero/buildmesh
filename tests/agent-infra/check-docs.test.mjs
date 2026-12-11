import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ALWAYS_LOADED_DOC_BUDGETS,
  checkAlwaysLoadedBudgets,
  checkBacktickedRepoPaths,
  checkDocumentation,
  checkSkillMetadata,
  checkSkillPaths,
  checkDocumentationImpact,
  checkKnowledgePrimerCompression,
  checkLocalLinks,
  changedFilesSince,
  collectMarkdownFiles,
  extractMarkdownLinks,
  githubAnchor,
  hasDocumentStatus,
  pathExistsExactly,
  stripFencedCode,
} from '../../scripts/check-docs.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('the documentation contract passes for the real repository', () => {
  const failures = checkDocumentation({ root });
  assert.deepEqual(failures, [], failures.join('\n'));
  assert.ok(collectMarkdownFiles(root).includes(join(root, 'CONTEXT.md')));
  assert.ok(collectMarkdownFiles(root).includes(join(root, 'CLAUDE.md')));
  assert.ok(collectMarkdownFiles(root).includes(join(root, 'src-tauri', 'fuzz', 'README.md')));
  assert.ok(collectMarkdownFiles(root).includes(join(root, 'docs', 'releases', 'v1.3.0.md')));
});

test('a gitignored document is skipped while its tracked neighbour is collected', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-doc-ignored-'));
  const git = (...args) => execFileSync('git', args, { cwd: fixtureRoot, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git('init');
    mkdirSync(join(fixtureRoot, 'docs', 'development'), { recursive: true });
    writeFileSync(join(fixtureRoot, '.gitignore'), 'docs/development/local-draft.md\n');
    const contract = join(fixtureRoot, 'docs', 'development', 'contract.md');
    const draft = join(fixtureRoot, 'docs', 'development', 'local-draft.md');
    writeFileSync(contract, '# Contract\n\nStatus: accepted\n');
    // The shape the issue reports: a local file nobody intends to commit, which
    // the plain walk used to hand to the status contract anyway.
    writeFileSync(draft, '# Draft\n\nNotes to self, no status.\n');
    git('add', '.gitignore', 'docs/development/contract.md');

    const collected = collectMarkdownFiles(fixtureRoot);
    assert.ok(collected.includes(contract), collected.join('\n'));
    assert.equal(collected.includes(draft), false);

    const statusFailures = checkDocumentation({ root: fixtureRoot })
      .filter((failure) => failure.includes('local-draft'));
    assert.deepEqual(statusFailures, [], statusFailures.join('\n'));
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('local links check both targets and GitHub-style anchors', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-docs-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs'));
    const source = join(fixtureRoot, 'docs', 'source.md');
    const target = join(fixtureRoot, 'docs', 'target.md');
    const image = join(fixtureRoot, 'docs', 'image.png');
    writeFileSync(target, '# A real heading\n');
    writeFileSync(image, 'not really an image, but the path is enough for this check');
    writeFileSync(source, [
      '# Source',
      '',
      '[same page](#source)',
      '[good](target.md#a-real-heading)',
      '[bad target](missing.md)',
      '[bad anchor](target.md#not-real)',
      '![](image.png)',
    ].join('\n'));

    const failures = checkLocalLinks({ root: fixtureRoot, files: [source] });
    assert.equal(failures.length, 3);
    assert.match(failures[0], /missing\.md/);
    assert.match(failures[1], /#not-real/);
    assert.match(failures[2], /empty alt text/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('link extraction skips external URLs and preserves image metadata', () => {
  const links = extractMarkdownLinks([
    '[remote](https://example.com)',
    '![logo](../src/assets/wordmark.png)',
    '[local](guide.md "read this")',
  ].join('\n'));
  assert.deepEqual(links, [
    { target: 'https://example.com', image: false, alt: 'remote' },
    { target: '../src/assets/wordmark.png', image: true, alt: 'logo' },
    { target: 'guide.md', image: false, alt: 'local' },
  ]);
});

test('anchor normalisation matches common Markdown headings', () => {
  assert.equal(githubAnchor('Remote access: HTTPS/WSS & pairing'), 'remote-access-httpswss--pairing');
  assert.equal(githubAnchor('  A heading  '), 'a-heading');
});

test('heading and status checks ignore fenced examples but enforce document metadata', () => {
  assert.equal(stripFencedCode('# Real\n```\n# Example\n```\n').includes('# Example'), false);
  assert.equal(hasDocumentStatus('# Doc\n\nStatus: accepted\n'), true);
  assert.equal(hasDocumentStatus('# Doc\n\n## Status\n\nAccepted\n'), true);
  assert.equal(hasDocumentStatus('# Doc\n'), false);
});

test('versioned release notes use a matching Buildmesh title', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-release-notes-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'releases'), { recursive: true });
    const release = join(fixtureRoot, 'docs', 'releases', 'v2.0.0.md');
    writeFileSync(release, '# Buildmesh v1.9.0\n');
    const failures = checkDocumentation({ root: fixtureRoot, files: [release] });
    assert.ok(failures.some((failure) => failure.includes('docs/releases/v2.0.0.md must have the title')));
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('versioned release notes must end with a newline', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-release-notes-newline-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'releases'), { recursive: true });
    const release = join(fixtureRoot, 'docs', 'releases', 'v2.0.0.md');
    const body = '# Buildmesh v2.0.0\n\nFixes.\n';

    writeFileSync(release, body);
    const newlineFailures = checkDocumentation({ root: fixtureRoot, files: [release] })
      .filter((failure) => failure.includes('release-note-newline'));
    assert.deepEqual(newlineFailures, [], newlineFailures.join('\n'));

    // The release run splices this file between heredoc delimiters, so the last
    // byte decides whether the closing delimiter gets a line of its own.
    writeFileSync(release, body.replace(/\n$/, ''));
    const failures = checkDocumentation({ root: fixtureRoot, files: [release] });
    assert.equal(
      failures.some((failure) => failure.includes('release-note-newline')),
      true,
      `expected a trailing-newline failure, got ${JSON.stringify(failures)}`,
    );
    assert.match(
      failures.find((failure) => failure.includes('release-note-newline')),
      /docs\/releases\/v2\.0\.0\.md must end with a newline/,
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('one-off audit and issue-summary records do not live in active agent instructions', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-agent-doc-evergreen-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'agents'), { recursive: true });
    for (const name of ['gh1234-summary.md', 'infrastructure-audit.md', 'harness-audit-2026-10-02.md']) {
      writeFileSync(join(fixtureRoot, 'docs', 'agents', name), '# Record\n\nStatus: archived\n');
    }
    const failures = checkDocumentation({ root: fixtureRoot })
      .filter((failure) => /gh1234-summary|infrastructure-audit|harness-audit-2026-10-02/.test(failure));
    assert.equal(failures.length, 3, failures.join('\n'));
    assert.ok(failures.every((failure) => failure.includes('docs/archive')), failures.join('\n'));
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('documentation impact requires a relevant page or a reasoned exemption', () => {
  assert.equal(checkDocumentationImpact({ changedFiles: ['src/App.tsx'] }).length, 1);
  assert.equal(checkDocumentationImpact({
    changedFiles: ['src/App.tsx'],
    commitMessages: ['feat: change app\n\ndocs: none — generated fixture only'],
  }).length, 0);
  assert.deepEqual(checkDocumentationImpact({
    changedFiles: ['src/App.tsx', 'docs/user-guide.md'],
  }), []);
  assert.deepEqual(checkDocumentationImpact({ changedFiles: ['tests/unit/app.test.tsx'] }), []);
});

test('documentation impact base handling tolerates first-push and unavailable revisions', () => {
  const firstPush = changedFilesSince(root, '0'.repeat(40));
  assert.equal(firstPush.skipped, false);
  assert.equal(firstPush.base, 'HEAD');

  const unavailable = changedFilesSince(root, 'revision-that-does-not-exist');
  assert.equal(unavailable.skipped, true);
  assert.deepEqual(unavailable.changedFiles, []);
  assert.deepEqual(unavailable.commitMessages, []);
});

test('local path validation is case-sensitive even on Windows', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-doc-case-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs'));
    writeFileSync(join(fixtureRoot, 'docs', 'target.md'), '# Target\n');
    assert.equal(pathExistsExactly(fixtureRoot, join(fixtureRoot, 'docs', 'target.md')), true);
    assert.equal(pathExistsExactly(fixtureRoot, join(fixtureRoot, 'docs', 'Target.md')), false);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('machine-local links are rejected instead of passing as external targets', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-doc-machine-'));
  try {
    const source = join(fixtureRoot, 'CLAUDE.md');
    writeFileSync(join(fixtureRoot, 'README.md'), '# Entry\n');
    writeFileSync(source, [
      '# Entry',
      '',
      '[drive](C:\\src\\buildmesh\\docs\\guide.md)',
      '[slash](F:/src/buildmesh/README.md)',
      '[file](file:///F:/src/buildmesh/README.md)',
      '[unc](\\\\server\\share\\README.md)',
      '[remote](https://example.com/guide)',
      '[portable](README.md#entry)',
    ].join('\n'));

    const failures = checkLocalLinks({ root: fixtureRoot, files: [source] });
    assert.equal(failures.length, 4, failures.join('\n'));
    for (const failure of failures) assert.match(failure, /machine-local link/);
    assert.match(failures[0], /C:\\src/);
    assert.match(failures[2], /file:\/\//);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('entry documents outside docs/ and .github/ are collected and link-checked', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-doc-entry-'));
  try {
    mkdirSync(join(fixtureRoot, '.claude', 'skills', 'verify'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'src-tauri', 'fuzz'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'CLAUDE.md'), '# Entry\n\n[portable](README.md)\n');
    writeFileSync(join(fixtureRoot, 'README.md'), '# Readme\n');
    writeFileSync(join(fixtureRoot, '.claude', 'skills', 'verify', 'SKILL.md'), '# Verify\n\n[gone](../nope.md)\n');
    writeFileSync(join(fixtureRoot, 'src-tauri', 'fuzz', 'README.md'), '# Fuzz\n\n[gone](../../docs/nope.md)\n');

    const collected = collectMarkdownFiles(fixtureRoot);
    for (const relativePath of ['CLAUDE.md', '.claude/skills/verify/SKILL.md', 'src-tauri/fuzz/README.md']) {
      assert.ok(collected.includes(resolve(fixtureRoot, ...relativePath.split('/'))), collected.join('\n'));
    }

    const failures = checkLocalLinks({ root: fixtureRoot, files: collected });
    const joined = failures.join('\n');
    assert.match(joined, /\.claude[/\\]skills[/\\]verify[/\\]SKILL\.md: broken local link "\.\.\/nope\.md"/);
    assert.match(joined, /src-tauri[/\\]fuzz[/\\]README\.md: broken local link "\.\.\/\.\.\/docs\/nope\.md"/);
    assert.equal(failures.length, 2, joined);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the real user guide is sourced from the current harness catalog', () => {
  const guide = readFileSync(join(root, 'docs', 'user-guide.md'), 'utf8');
  assert.match(guide, /\| Claude Code \|/);
  assert.match(guide, /\| Terminal \| No \|/);
  assert.match(guide, /\| Meta Muse \| Yes \|/);
});

test('always-loaded documents stay inside their read-cost budget', () => {
  // The primer was 166 KB before issue #2045 split it into owner docs; the
  // budget is what stops it quietly growing back into a manual.
  assert.deepEqual(checkAlwaysLoadedBudgets({ root }), []);
  for (const path of ['CLAUDE.md', 'docs/agents/engineering.md']) {
    assert.ok(ALWAYS_LOADED_DOC_BUDGETS[path] <= 4 * 1024, `${path} stays a short entrypoint`);
  }
  assert.ok(
    ALWAYS_LOADED_DOC_BUDGETS['CLAUDE.md'] <= 2560
      && ALWAYS_LOADED_DOC_BUDGETS['docs/knowledge-primer.md'] <= 10 * 1024,
    'the primer budget must stay compressed after enforced anti-pattern detail moved out',
  );
});

test('an always-loaded document over budget fails with the size and the remedy', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-doc-budget-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'docs', 'primer.md'), `# Primer\n\n${'x'.repeat(500)}\n`);
    const failures = checkAlwaysLoadedBudgets({
      root: fixtureRoot,
      budgets: { 'docs/primer.md': 100 },
    });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /docs\/primer\.md is 0\.5 KB, over its 0\.1 KB budget/);
    assert.match(failures[0], /Move the detail into the owner doc/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('a missing always-loaded document is reported rather than skipped', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-doc-budget-missing-'));
  try {
    const failures = checkAlwaysLoadedBudgets({
      root: fixtureRoot,
      budgets: { 'docs/absent.md': 1024 },
    });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /is missing: docs\/absent\.md/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the documented budgets cover the documents every agent loads first', () => {
  for (const path of ['CLAUDE.md', 'CONTEXT.md', 'docs/agents/engineering.md', 'docs/knowledge-primer.md']) {
    assert.ok(path in ALWAYS_LOADED_DOC_BUDGETS, `${path} must have a declared budget`);
    assert.ok(existsSync(join(root, path)), `${path} must exist`);
  }
});

test('documents outside the archive declare a status; archived history is exempt', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-doc-status-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'development'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'docs', 'archive', '2026-09'), { recursive: true });
    const contract = join(fixtureRoot, 'docs', 'development', 'contract.md');
    const archived = join(fixtureRoot, 'docs', 'archive', '2026-09', 'write-up.md');
    const readme = join(fixtureRoot, 'docs', 'development', 'README.md');
    writeFileSync(contract, '# Contract\n\nNo status here.\n');
    writeFileSync(archived, '# Write-up\n\nNo status here either.\n');
    writeFileSync(readme, '# Development\n\nA navigation page.\n');

    const failures = checkDocumentation({
      root: fixtureRoot,
      files: [contract, archived, readme],
    });
    const statusFailures = failures.filter((failure) => failure.includes('[document-status]'));
    assert.equal(statusFailures.length, 1, statusFailures.join('\n'));
    assert.match(statusFailures[0], /docs\/development\/contract\.md/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the primer anti-pattern section is a compressed index, not a duplicate manual', () => {
  const failures = checkKnowledgePrimerCompression({ root });
  assert.deepEqual(failures, [], failures.join('\n'));

  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-primer-compression-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs'), { recursive: true });
    writeFileSync(
      join(fixtureRoot, 'docs', 'knowledge-primer.md'),
      `# Primer\n\n## Anti-Patterns (DO NOT do)\n\n${'- A detailed duplication of an owner document, with rationale and history.\n'.repeat(40)}`,
    );
    const fixtureFailures = checkKnowledgePrimerCompression({ root: fixtureRoot });
    assert.equal(fixtureFailures.length, 1, fixtureFailures.join('\n'));
    assert.match(fixtureFailures[0], /anti-pattern section is .* over its .* budget/);
    assert.match(fixtureFailures[0], /owner document or executable regression/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the anti-pattern budget stops at the next primer heading', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-primer-routing-budget-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs'), { recursive: true });
    writeFileSync(
      join(fixtureRoot, 'docs', 'knowledge-primer.md'),
      '# Primer\n\n## Enforced anti-patterns\n\nCompressed routing only.\n\n## Later reference section\n\n'
        + '- Detailed duplicated guidance that belongs in an owner document.\n'.repeat(50),
    );
    const failures = checkKnowledgePrimerCompression({ root: fixtureRoot, budget: 500 });
    assert.deepEqual(failures, [], 'detail in a later section must not count against the anti-pattern budget');
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the primer routes each area to an owner document that exists', () => {
  const primer = readFileSync(join(root, 'docs', 'knowledge-primer.md'), 'utf8');
  const rows = [...primer.matchAll(/^\| (?!Area)(.+?) \| \[([\w.-]+\.md)\]\(development\/([\w.-]+\.md)\) \|/gm)];
  assert.ok(rows.length >= 10, `expected the index to route every area, found ${rows.length} rows`);
  for (const [, area, , target] of rows) {
    assert.ok(
      existsSync(join(root, 'docs', 'development', target)),
      `primer routes "${area.trim()}" to development/${target}, which does not exist`,
    );
  }
});

test('a backticked pointer to a moved document is reported with its new home', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-stale-pointer-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'development'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'docs', 'archive', '2026-09'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'docs', 'archive', '2026-09', 'write-up.md'), '# Write-up\n');
    const source = join(fixtureRoot, 'docs', 'development', 'contract.md');
    writeFileSync(source, '# Contract\n\nSee `docs/development/write-up.md` for history.\n');

    const failures = checkBacktickedRepoPaths({ root: fixtureRoot, files: [source] });
    assert.equal(failures.length, 1, failures.join('\n'));
    assert.match(failures[0], /backticked path "docs\/development\/write-up\.md" no longer exists/);
    assert.match(failures[0], /that file is now docs\/archive\/2026-09\/write-up\.md/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('a backticked path that exists nowhere is left to prose, not flagged', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-placeholder-path-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'development'), { recursive: true });
    // Releasing procedures use the next version number as an illustrative
    // placeholder; no such file exists, and that is not a stale pointer.
    const source = join(fixtureRoot, 'docs', 'development', 'releasing.md');
    writeFileSync(source, '# Releasing\n\nThis writes `docs/releases/v9.9.9.md`.\n');
    assert.deepEqual(checkBacktickedRepoPaths({ root: fixtureRoot, files: [source] }), []);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('archived records may name paths as they were when written', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-archived-paths-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'archive', '2026-09'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'docs', 'development'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'docs', 'development', 'write-up.md'), '# Write-up\n');
    const archived = join(fixtureRoot, 'docs', 'archive', '2026-09', 'history.md');
    writeFileSync(archived, '# History\n\nThen it lived at `docs/development/write-up.md`.\n');
    assert.deepEqual(checkBacktickedRepoPaths({ root: fixtureRoot, files: [archived] }), []);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the real repository has no stale backticked pointers left by the split', () => {
  assert.deepEqual(checkBacktickedRepoPaths({ root }), []);
});

test('skill descriptions stay short, unique enough to route, and match their directory', () => {
  assert.deepEqual(checkSkillMetadata({ root }), [], checkSkillMetadata({ root }).join('\n'));

  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-skill-metadata-'));
  try {
    const skillDir = join(fixtureRoot, '.claude', 'skills', 'example');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), [
      '---',
      'name: wrong-name',
      `description: ${'x'.repeat(241)}`,
      '---',
      '',
      '# Example',
    ].join('\n'));

    const failures = checkSkillMetadata({ root: fixtureRoot });
    assert.equal(failures.length, 2, failures.join('\n'));
    assert.ok(failures.some((failure) => failure.includes('name "wrong-name" does not match directory "example"')));
    assert.ok(failures.some((failure) => failure.includes('description is 241 bytes, over its 240-byte budget')));
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('a task-recipe skill cannot name a repository path that does not exist', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-skill-path-'));
  try {
    const skillDir = join(fixtureRoot, '.claude', 'skills', 'example');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), [
      '# Example',
      '',
      'Open `src/missing.rs` and `src/real.rs`.',
      'A template `src/commands/<area>.rs` is not a path.',
      '```',
      '`src/only-in-a-fence.rs`',
      '```',
    ].join('\n'));
    mkdirSync(join(fixtureRoot, 'src'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'src', 'real.rs'), '');

    const failures = checkSkillPaths({ root: fixtureRoot });
    assert.deepEqual(failures, [
      '.claude/skills/example/SKILL.md: skill path "src/missing.rs" does not exist',
    ]);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
