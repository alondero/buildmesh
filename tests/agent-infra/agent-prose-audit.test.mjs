import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  auditAgentProse,
  renderMarkdownReport,
  classifyClaim,
  collectAgentTextFiles,
  extractClaims,
} from '../../scripts/agent-prose-audit.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('collects the agent-facing corpus without user, research, learning, release, or archive documentation', () => {
  const files = collectAgentTextFiles(root).map((file) => file.replaceAll('\\', '/'));

  for (const required of [
    'CLAUDE.md',
    'CONTEXT.md',
    'docs/knowledge-primer.md',
    'docs/agents/engineering.md',
    'docs/development/probe-ui-checklist.md',
    'docs/specs/prd-remote-access.md',
    'docs/adr/0061-source-comment-ratchet.md',
    '.claude/skills/verify-ui/SKILL.md',
  ]) {
    assert.ok(files.includes(required), `missing ${required}`);
  }
  for (const excluded of [
    'docs/user-guide.md',
    'docs/archive/2026-09/circuit-run-audit-2026-09.md',
    'docs/learning/harness-capabilities-matrix.md',
    'docs/research/bundle-size-analysis-2026-11.md',
    'docs/releases/v1.8.0.md',
  ]) {
    assert.equal(files.includes(excluded), false, `should exclude ${excluded}`);
  }
});

test('extracts claim units with byte sizes and skips fenced examples', () => {
  const markdown = [
    '# Title',
    '',
    'A paragraph claim',
    'across two lines.',
    '',
    '- A bullet claim',
    '  with continuation.',
    '',
    '| Column | Enforcement |',
    '|---|---|',
    '| A table claim | `npm test` |',
    '',
    '```md',
    '- Not a claim',
    '```',
  ].join('\n');

  const claims = extractClaims(markdown);
  assert.deepEqual(claims.map((claim) => claim.kind), ['heading', 'paragraph', 'bullet', 'table-row']);
  assert.equal(claims[1].text, 'A paragraph claim across two lines.');
  assert.equal(claims[2].text, 'A bullet claim with continuation.');
  assert.ok(claims.every((claim) => claim.bytes > 0));
  assert.equal(claims.some((claim) => claim.text.includes('Not a claim')), false);
});

test('classifies restatements, mechanically enforceable rules, and judgment calls', () => {
  assert.equal(
    classifyClaim('Frontend: React 19, Zustand 5, xterm.js 6.x, TypeScript ~5.9, Vite 8').category,
    'restates-code',
  );
  assert.equal(
    classifyClaim('`env/host_path.rs` is the only module allowed to build `\\\\wsl$\\` paths.').category,
    'mechanically-enforceable',
  );
  assert.equal(
    classifyClaim('Never perform slow filesystem operations while holding the DB writer mutex.').category,
    'mechanically-enforceable',
  );
  assert.equal(
    classifyClaim('Choose the smallest existing seam that hides the external dependency.').category,
    'judgment',
  );
});

test('audit summarizes every file and claim byte exactly once', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-agent-prose-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'development'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'CLAUDE.md'), '# Rules\n\n- Never use raw paths.\n');
    writeFileSync(join(fixtureRoot, 'docs', 'development', 'owner.md'), '# Owner\n\nChoose a seam.\n');

    const audit = auditAgentProse(fixtureRoot);
    assert.equal(audit.files.length, 2);
    assert.equal(audit.totals.bytes, audit.files.reduce((sum, file) => sum + file.bytes, 0));
    assert.equal(
      audit.totals.claimBytes,
      audit.files.flatMap((file) => file.claims).reduce((sum, claim) => sum + claim.bytes, 0),
    );
    assert.ok(audit.totals.categories['mechanically-enforceable'].claims >= 1);
    assert.ok(audit.totals.categories.judgment.claims >= 1);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});


test('the rendered inventory carries a disposition for every file', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'buildmesh-agent-prose-report-'));
  try {
    mkdirSync(join(fixtureRoot, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'CLAUDE.md'), '# Rules\n');
    writeFileSync(join(fixtureRoot, 'docs', 'adr', '0001-choice.md'), '# Choice\n');
    const report = renderMarkdownReport(auditAgentProse(fixtureRoot));
    assert.match(report, /Disposition/);
    assert.match(report, /CLAUDE\.md \| \d+ \|[^\n]*always-loaded/);
    assert.match(report, /docs\/adr\/0001-choice\.md \| \d+ \|[^\n]*decision record/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
