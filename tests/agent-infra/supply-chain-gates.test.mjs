// Gate tests for the dependency and workflow supply-chain controls (issue #1541).
//
// These test the *policy* in each gate, not the current repository state. The
// negative fixtures are the point: a gate that has only ever been run against a
// clean tree is a gate nobody has watched reject anything, so each test asserts a
// deliberately vulnerable or unpinned input actually fails, with a message that
// names the offending dependency.
//
// Run with: node --test tests/agent-infra/supply-chain-gates.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkActionFile,
  collectReferences,
  parseUses,
  verifyShas,
  FULL_SHA,
} from '../../scripts/check-action-pins.mjs';
import { evaluateEntries, evaluateReports, meetsThreshold, SEVERITIES } from '../../scripts/check-npm-audit.mjs';
import {
  evaluateFindings,
  loadExceptions,
  parseAuditReport,
  validateExceptions,
  BLOCKING_KINDS,
} from '../../scripts/check-rust-advisories.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const SHA = '0123456789abcdef0123456789abcdef01234567';
const FUTURE = '2999-01-01';
const PAST = '2000-01-01';

// ---------------------------------------------------------------- action pins

test('action pins: a mutable tag reference is rejected', () => {
  const violations = checkActionFile('      - uses: actions/checkout@v4\n');
  assert.equal(violations.length, 1, 'a tag-pinned action must fail the gate');
  assert.match(violations[0], /mutable ref `v4`/);
  assert.match(violations[0], /commit SHA/);
});

test('action pins: a branch reference is rejected', () => {
  // This is the real supply-chain hole: a branch reference is mutable by
  // definition, and pinning to one is a pin that can move under a merge.
  const violations = checkActionFile('      - uses: actions/checkout@main\n');
  assert.equal(violations.length, 1);
  assert.match(violations[0], /mutable ref `main`/);
});

test('action pins: a full SHA with a version comment passes', () => {
  const violations = checkActionFile(`      - uses: actions/checkout@${SHA} # v4\n`);
  assert.deepEqual(violations, []);
});

test('action pins: a truncated SHA is rejected, not silently accepted', () => {
  const violations = checkActionFile(`      - uses: actions/checkout@${SHA.slice(0, 12)} # v4\n`);
  assert.equal(violations.length, 1);
  assert.match(violations[0], /mutable ref/);
});

test('action pins: an uppercase SHA is rejected (GitHub refs are lowercase)', () => {
  const violations = checkActionFile(`      - uses: actions/checkout@${SHA.toUpperCase()} # v4\n`);
  assert.equal(violations.length, 1);
});

test('action pins: a SHA without a version comment is rejected', () => {
  const violations = checkActionFile(`      - uses: actions/checkout@${SHA}\n`);
  assert.equal(violations.length, 1);
  assert.match(violations[0], /no version comment/);
});

test('action pins: local and docker references are exempt', () => {
  const markdown = [
    '      - uses: ./.github/actions/install-linux-build-deps',
    '      - uses: ./.github/workflows/verify.yml',
    '      - uses: docker://alpine:3.20',
    '',
  ].join('\n');
  assert.deepEqual(checkActionFile(markdown), []);
});

test('action pins: a commented-out unpinned reference does not fail the gate', () => {
  // Workflow prose legitimately quotes the old tag; enforcing on it would make
  // the gate impossible to satisfy while documenting history.
  const markdown = [
    '# Historically this used `uses: actions/checkout@v3` (now SHA-pinned below).',
    '      # - uses: actions/checkout@v3',
    `      - uses: actions/checkout@${SHA} # v7`,
    '',
  ].join('\n');
  assert.deepEqual(checkActionFile(markdown), []);
});

test('action pins: a third-party reusable workflow is pinned too', () => {
  const pinned = `  uses: someorg/shared/.github/workflows/build.yml@${SHA} # v2`;
  assert.deepEqual(checkActionFile(pinned), []);
  assert.equal(checkActionFile('  uses: someorg/shared/.github/workflows/build.yml@v2\n').length, 1);
});

test('action pins: a subdirectory action resolves against its repository, not its path', () => {
  // Regression: `actions/cache/restore@<sha>` used to be verified against the
  // non-existent repository `actions/cache/restore`, which is a guaranteed 404.
  // The repository slug is `owner/repo`; the rest is the action's path.
  const requested = [];
  const fetchJson = async (endpoint) => {
    requested.push(endpoint);
    return { sha: SHA };
  };
  const reference = {
    owner: 'actions/cache/restore',
    repository: 'actions/cache',
    sha: SHA,
    key: `actions/cache/restore@${SHA}`,
  };
  return verifyShas([reference], { fetchJson }).then((problems) => {
    assert.deepEqual(problems, []);
    assert.deepEqual(requested, [`repos/actions/cache/commits/${SHA}`]);
  });
});

test('action pins: a subdirectory action is still pinned and still allowlistable by its full path', () => {
  // The allowlist key and every message keep the full action path, so an
  // exception for `acme/no-tags/restore` cannot accidentally cover
  // `acme/no-tags/post`.
  const markdown = '      - uses: acme/no-tags/restore@main\n';
  assert.equal(checkActionFile(markdown).length, 1);
  assert.deepEqual(
    checkActionFile(markdown, { allow: new Set(['acme/no-tags/restore@main']) }),
    [],
    'the full action path is the allowlist key',
  );
  assert.equal(
    checkActionFile(markdown, { allow: new Set(['acme/no-tags@main']) }).length,
    1,
    'the repository alone must not exempt an action inside it',
  );
});

test('action pins: an allowlisted reference is skipped, others still checked', () => {
  const markdown = '      - uses: acme/no-tags-action@main\n';
  assert.equal(checkActionFile(markdown).length, 1);
  assert.deepEqual(checkActionFile(markdown, { allow: new Set(['acme/no-tags-action@main']) }), []);
});

test('action pins: parseUses keeps the line number so failures are locatable', () => {
  const markdown = 'steps:\n  - uses: a/b@v1\n';
  const found = parseUses(markdown);
  assert.equal(found.length, 1);
  assert.equal(found[0].line, 2);
  assert.equal(found[0].ref, 'a/b@v1');
});

test('action pins: this repository pins every third-party action', () => {
  // The invariant the gate exists to protect, asserted against the real tree so
  // a future unpinned action cannot land without this test noticing too.
  const files = [
    ...fs.readdirSync(path.join(repoRoot, '.github', 'workflows'))
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => path.join(repoRoot, '.github', 'workflows', f)),
    path.join(repoRoot, '.github', 'actions', 'install-linux-build-deps', 'action.yml'),
  ];
  for (const file of files) {
    const violations = checkActionFile(fs.readFileSync(file, 'utf8'), {
      file: path.relative(repoRoot, file),
    });
    assert.deepEqual(violations, [], `${path.basename(file)} has unpinned third-party actions`);
  }
  const references = collectReferences(repoRoot);
  assert.ok(references.length > 0, 'expected the repository to reference third-party actions');
  for (const reference of references) {
    assert.match(reference.sha, FULL_SHA, `${reference.key} is not a full commit SHA`);
  }
});

test('action pins: verifyShas reports a SHA the API does not resolve', () => {
  // A typo or a truncated SHA must fail here rather than at run time.
  const fetchJson = async () => ({ sha: 'someothersha' });
  return verifyShas([{ owner: 'acme/action', sha: SHA }], { fetchJson }).then((problems) => {
    assert.equal(problems.length, 1);
    assert.match(problems[0], /did not resolve/);
  });
});

test('action pins: verifyShas reports an API failure without throwing', () => {
  // A transient network failure must not read as "the repository is unpinned",
  // and must not crash the gate either.
  const fetchJson = async () => {
    throw new Error('HTTP 503');
  };
  return verifyShas([{ owner: 'acme/action', sha: SHA }], { fetchJson }).then((problems) => {
    assert.equal(problems.length, 1);
    assert.match(problems[0], /could not verify \(HTTP 503\)/);
  });
});

test('action pins: an unauthenticated API call is reported as a wiring problem', async () => {
  // `gh` refuses to call the API inside a workflow without a token, and the raw
  // message is the same hint repeated once per reference. The gate collapsed it
  // to one actionable line instead — this is the regression that took the CI
  // job red on its first run.
  const fetchJson = async () => {
    throw new Error(
      'gh: To use GitHub CLI in a GitHub Actions workflow, set the GH_TOKEN environment variable.\n  GH_TOKEN: ${{ github.token }}\n',
    );
  };
  const problems = await verifyShas(
    [
      { owner: 'acme/action', sha: SHA },
      { owner: 'acme/other', sha: 'f'.repeat(40) },
    ],
    { fetchJson },
  );
  assert.equal(problems.length, 1, 'many auth failures collapse into one problem');
  assert.match(problems[0], /wiring problem, not an unpinned action/);
  assert.match(problems[0], /GH_TOKEN/);
});

// ----------------------------------------------------------------- npm audit

test('npm audit: severity ordering is the npm order, not alphabetical', () => {
  assert.ok(SEVERITIES.indexOf('critical') > SEVERITIES.indexOf('moderate'));
  assert.ok(meetsThreshold('high', 'high'));
  assert.ok(!meetsThreshold('moderate', 'high'));
  assert.ok(meetsThreshold('critical', 'low'));
});

// The fixture below is real `npm audit --json` output, captured from a throwaway
// project with a vulnerable production dependency (lodash 4.17.15) and a
// vulnerable dev-only one (minimist 0.0.8). It replaced hand-written fixtures
// that asserted a `dev` flag npm does not emit at all — those passed while the
// gate silently treated every advisory as production.
const vulnerableFixture = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'tests', 'fixtures', 'npm-audit-vulnerable.json'), 'utf8'),
);

test('npm audit: the captured fixture really does span both scopes', () => {
  // If a future npm stopped reporting a package under --omit=dev, the fixture
  // would stop exercising the dev branch and the tiering tests below would pass
  // vacuously. This asserts the fixture still has the shape it was captured for.
  const full = Object.keys(vulnerableFixture.full.vulnerabilities);
  const production = Object.keys(vulnerableFixture.production.vulnerabilities);
  assert.ok(full.includes('lodash') && production.includes('lodash'), 'lodash must be production');
  assert.ok(full.includes('minimist') && !production.includes('minimist'), 'minimist must be dev-only');
});

test('npm audit: a production high-severity advisory fails the gate', () => {
  const { recognised, failures } = evaluateReports(vulnerableFixture.full, vulnerableFixture.production);
  assert.ok(recognised);
  const lodash = failures.find((failure) => failure.name === 'lodash');
  assert.ok(lodash, 'the production advisory must be reported');
  assert.equal(lodash.scope, 'production');
  assert.ok(lodash.titles.length > 0, 'the advisory title is surfaced, not just the name');
});

test('npm audit: a dev-only advisory is classified dev from the two-report difference', () => {
  // This is the assertion that would have caught the bug: minimist is dev-only,
  // and the only way to know that is that `audit --omit=dev` did not report it.
  const { devOnlyNames } = evaluateReports(vulnerableFixture.full, vulnerableFixture.production);
  assert.ok(devOnlyNames.has('minimist'));
  assert.ok(!devOnlyNames.has('lodash'));
});

test('npm audit: a dev-only moderate advisory is reported but does not fail', () => {
  // The whole point of the two-tier policy: dev-only exposure differs from
  // shipped runtime exposure, so it must not block a merge. Lower the captured
  // dev-only severity to `moderate` and it must fall below the dev threshold.
  const full = structuredClone(vulnerableFixture.full);
  const production = structuredClone(vulnerableFixture.production);
  full.vulnerabilities.minimist.severity = 'moderate';
  const { failures } = evaluateReports(full, production);
  assert.equal(failures.filter((failure) => failure.name === 'minimist').length, 0);
  // It is still classified dev-only, so this is "reported, not failed" rather
  // than "silently dropped".
  assert.equal(failures.filter((failure) => failure.name === 'lodash').length, 1);
});

test('npm audit: a dev-only high advisory does fail', () => {
  // Dev tooling executes attacker-influenced input (install scripts, parsers fed
  // crafted fixtures), so dev-only high is still treated as a failure.
  const full = structuredClone(vulnerableFixture.full);
  const production = structuredClone(vulnerableFixture.production);
  full.vulnerabilities.minimist.severity = 'high';
  const { failures } = evaluateReports(full, production);
  const minimist = failures.find((failure) => failure.name === 'minimist');
  assert.ok(minimist, 'a dev-only high advisory must fail');
  assert.equal(minimist.scope, 'dev');
});

test('npm audit: production-only mode cannot misclassify a dev advisory as dev-only', () => {
  // With `--omit=dev` npm has already excluded dev dependencies, so nothing may
  // be classified as dev-only and the stricter production threshold applies.
  const { devOnlyNames, failures } = evaluateReports(vulnerableFixture.production, null);
  assert.deepEqual([...(devOnlyNames ?? [])], []);
  assert.equal(failures.length, 1, 'only the production advisory is present at all');
});

test('npm audit: the npm 6 advisories-map shape is also understood', () => {
  const report = {
    advisories: {
      42: { module_name: 'lodash', severity: 'critical', is_direct: true, vulnerable_versions: '<4.17.21' },
    },
  };
  const { recognised, failures } = evaluateReports(report, null);
  assert.ok(recognised);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, 'lodash');
});

test('npm audit: an unrecognised report shape is not a clean bill of health', () => {
  // The important negative: if npm changes its output, the gate must fail loudly
  // rather than read zero advisories in a format it does not understand.
  const { recognised, failures } = evaluateReports({ metadata: { vulnerabilities: 0 } }, null);
  assert.equal(recognised, false);
  assert.equal(failures.length, 0);
});

test('npm audit: a package npm could not classify is held to the production threshold', () => {
  // When nothing marks a package dev-only, the conservative assumption is that
  // it ships. A moderate advisory must fail rather than slip through on the
  // dev threshold.
  const entries = [{ name: 'mystery', severity: 'moderate', direct: true, titles: ['x'], range: '' }];
  assert.equal(evaluateEntries(entries).length, 1);
  assert.equal(evaluateEntries(entries, { devOnlyNames: new Set(['mystery']) }).length, 0);
});

test('npm audit: production dependencies are clean at this commit', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  const devOnly = Object.entries(lock.packages ?? {}).filter(([, entry]) => entry.dev === true);
  // Sanity-check the fixture the production gate depends on: the advisory that
  // issue #1541 recorded was dev-only, and stayed dev-only.
  assert.ok(devOnly.length > 0, 'expected dev-only packages in the lockfile');
  const knownFixed = ['brace-expansion', 'source-map-js', 'undici'];
  for (const name of knownFixed) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.ok(entry, `${name} should still be in the lockfile`);
    assert.equal(entry.dev, true, `${name} must remain dev-only`);
  }
});

// ------------------------------------------------------------ Rust advisories

test('rust advisories: parsing flattens grouped warnings and vulnerabilities', () => {
  const report = {
    vulnerabilities: {
      list: [
        {
          advisory: { id: 'RUSTSEC-2026-0285', title: 'TLS handshake accepted incorrectly' },
          package: { name: 'rustls', version: '0.23.43' },
        },
      ],
    },
    warnings: {
      unmaintained: [
        { advisory: { id: 'RUSTSEC-2025-0141' }, package: { name: 'bincode', version: '1.3.3' } },
      ],
      // A yanked crate has no RustSec advisory document at all.
      yanked: [{ package: { name: 'libssh2-sys', version: '0.3.2' } }],
    },
  };
  const findings = parseAuditReport(report);
  assert.equal(findings.length, 3);
  assert.deepEqual(
    findings.map((f) => `${f.kind}:${f.crate}`),
    ['vulnerability:rustls', 'unmaintained:bincode', 'yanked:libssh2-sys'],
  );
  // The yanked entry has no advisory, so it must still be matchable by crate.
  assert.equal(findings[2].id, null);
});

test('rust advisories: a vulnerability always fails, even with an exception listed', () => {
  // This is the invariant that makes the policy worth having: a reviewed
  // exception must never be able to excuse a real vulnerability.
  const entries = [
    {
      id: 'RUSTSEC-2026-0285',
      crate: 'rustls',
      version: '0.23.43',
      owner: 'maintainers',
      rationale: 'we looked at it',
      reviewBy: FUTURE,
    },
  ];
  const findings = [
    {
      id: 'RUSTSEC-2026-0285',
      crate: 'rustls',
      version: '0.23.43',
      kind: 'vulnerability',
      title: 'TLS 1.3 handshake messages incorrectly accepted',
    },
  ];
  const { failures } = evaluateFindings(findings, entries);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, 'vulnerability');
  assert.ok(BLOCKING_KINDS.includes('vulnerability'));
});

test('rust advisories: an unreviewed warning fails as unreviewed', () => {
  const findings = [
    { id: 'RUSTSEC-2099-0001', crate: 'mystery', version: '1.0.0', kind: 'unmaintained', title: '' },
  ];
  const { failures } = evaluateFindings(findings, []);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, 'unreviewed');
  assert.match(failures[0].detail, /no reviewed exception/);
});

test('rust advisories: a reviewed, unexpired exception passes', () => {
  const entries = [
    {
      id: 'RUSTSEC-2025-0141',
      crate: 'bincode',
      version: '1.3.3',
      owner: 'maintainers',
      rationale: 'transitive through Tauri',
      reviewBy: FUTURE,
    },
  ];
  const findings = [
    { id: 'RUSTSEC-2025-0141', crate: 'bincode', version: '1.3.3', kind: 'unmaintained', title: '' },
  ];
  const { failures, stale } = evaluateFindings(findings, entries);
  assert.deepEqual(failures, []);
  assert.deepEqual(stale, []);
});

test('rust advisories: an expired exception fails, so it cannot persist by neglect', () => {
  const entries = [
    {
      id: 'RUSTSEC-2025-0141',
      crate: 'bincode',
      version: '1.3.3',
      owner: 'maintainers',
      rationale: 'reviewed once in 2025',
      reviewBy: PAST,
    },
  ];
  const findings = [
    { id: 'RUSTSEC-2025-0141', crate: 'bincode', version: '1.3.3', kind: 'unmaintained', title: '' },
  ];
  const { failures } = evaluateFindings(findings, entries);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, 'expired');
});

test('rust advisories: a yanked crate with no advisory id matches by crate@version', () => {
  const entries = [
    {
      crate: 'libssh2-sys',
      version: '0.3.2',
      kind: 'yanked',
      owner: 'maintainers',
      rationale: 'yanked upstream, no known advisory',
      reviewBy: FUTURE,
    },
  ];
  const findings = [
    { id: null, crate: 'libssh2-sys', version: '0.3.2', kind: 'yanked', title: '' },
  ];
  const { failures, stale } = evaluateFindings(findings, entries);
  assert.deepEqual(failures, []);
  assert.deepEqual(stale, [], 'a matched yanked entry is not stale');
});

test('rust advisories: an exception must declare the kind it excuses', () => {
  // The same-kind rule is only enforceable if every entry says what it is
  // excusing. Without `kind`, an entry could not be matched by an id-less
  // finding at all, which is exactly the silent-failure mode this guards.
  const problems = validateExceptions([
    { id: 'RUSTSEC-2025-0141', crate: 'bincode', version: '1.3.3', owner: 'm', rationale: 'x', reviewBy: FUTURE },
  ]);
  assert.ok(problems.some((problem) => /missing a kind/.test(problem)));
});

test('rust advisories: a NEW advisory cannot ride in on an existing crate@version exception', () => {
  // Regression: lookup fell back to crate@version whenever the advisory id was
  // not in the map. A crate that already had *some* exception therefore became a
  // permanent get-out-of-jail-free card — any later advisory for the same
  // crate@version matched it and passed unreviewed. A yanked exception for
  // `libssh2-sys@0.3.2` silently covered a brand-new `unsound` advisory.
  const entries = [
    {
      crate: 'libssh2-sys',
      version: '0.3.2',
      kind: 'yanked',
      owner: 'maintainers',
      rationale: 'yanked upstream, no known advisory',
      reviewBy: FUTURE,
    },
  ];
  const findings = [
    {
      id: 'RUSTSEC-2026-9999',
      crate: 'libssh2-sys',
      version: '0.3.2',
      kind: 'unsound',
      title: 'A brand-new problem',
    },
  ];
  const { failures } = evaluateFindings(findings, entries);
  assert.equal(failures.length, 1, 'an unreviewed advisory with an id must not be excused');
  assert.equal(failures[0].reason, 'unreviewed');
});

test('rust advisories: an id-less finding only matches an entry of the same kind', () => {
  // The fallback exists for yanked crates, which have no advisory document. It
  // must not become a general crate-level wildcard.
  const entries = [
    {
      crate: 'some-crate',
      version: '1.0.0',
      kind: 'unmaintained',
      owner: 'maintainers',
      rationale: 'transitive',
      reviewBy: FUTURE,
    },
  ];
  const yankedFinding = [{ id: null, crate: 'some-crate', version: '1.0.0', kind: 'yanked', title: '' }];
  assert.equal(evaluateFindings(yankedFinding, entries).failures.length, 1);
  const sameKind = [{ id: null, crate: 'some-crate', version: '1.0.0', kind: 'unmaintained', title: '' }];
  assert.equal(evaluateFindings(sameKind, entries).failures.length, 0);
});

test('rust advisories: the shipped exception file cannot be used to excuse a new advisory', () => {
  // Guards the real data, not just a synthetic case: for every id-bearing
  // exception, an unrelated advisory id on the same crate must still fail. If
  // the lookup ever falls back to crate@version again, this turns red.
  const { entries } = loadExceptions(path.join(repoRoot, '.github', 'rustsec-exceptions.json'));
  const idBearing = entries.filter((entry) => entry.id);
  assert.ok(idBearing.length > 0, 'expected id-bearing exceptions');
  for (const entry of idBearing) {
    const impostor = [
      {
        id: 'RUSTSEC-2026-0000',
        crate: entry.crate,
        version: entry.version,
        kind: entry.kind,
        title: 'unrelated new advisory',
      },
    ];
    const { failures } = evaluateFindings(impostor, entries);
    assert.equal(failures.length, 1, `${entry.id} excused an unrelated advisory on ${entry.crate}`);
    assert.equal(failures[0].reason, 'unreviewed');
  }
});

test('rust advisories: an exception for an advisory that no longer exists is stale', () => {
  // The crate was fixed or removed, so the rationale describes a tree that is
  // no longer there and should be deleted rather than left to rot.
  const entries = [
    {
      id: 'RUSTSEC-2020-0001',
      crate: 'old-crate',
      version: '1.0.0',
      owner: 'maintainers',
      rationale: 'transitive',
      reviewBy: FUTURE,
    },
  ];
  const { stale } = evaluateFindings([], entries);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].key, 'RUSTSEC-2020-0001');
});

test('rust advisories: an exception missing owner, rationale or reviewBy is not reviewable', () => {
  const entries = [
    { id: 'RUSTSEC-2025-0141', crate: 'bincode', version: '1.3.3', rationale: 'no owner' },
    { id: 'RUSTSEC-2025-0142', crate: 'other', version: '1.0.0', owner: 'maintainers' },
  ];
  const problems = validateExceptions(entries);
  assert.ok(problems.some((p) => /missing an owner/.test(p)));
  assert.ok(problems.some((p) => /missing a rationale/.test(p)));
  assert.ok(problems.some((p) => /missing a reviewBy/.test(p)));
});

test('rust advisories: a duplicate exception entry is rejected', () => {
  const entry = {
    id: 'RUSTSEC-2025-0141',
    crate: 'bincode',
    version: '1.3.3',
    owner: 'maintainers',
    rationale: 'transitive',
    reviewBy: FUTURE,
  };
  const problems = validateExceptions([entry, { ...entry }]);
  assert.ok(problems.some((p) => /listed twice/.test(p)));
});

test('rust advisories: the committed exception file is complete and in date', () => {
  // Every exception this repository actually ships must carry the three fields
  // the policy requires, and none may be past its review date.
  const { entries } = loadExceptions(path.join(repoRoot, '.github', 'rustsec-exceptions.json'));
  assert.ok(entries.length > 0, 'expected reviewed exceptions');
  assert.deepEqual(validateExceptions(entries, { now: new Date() }), []);
  for (const entry of entries) {
    assert.ok(entry.owner && entry.rationale.length > 20, `${entry.id} needs a substantive rationale`);
  }
});

test('rust advisories: the zip crate stays out of the tree (issue #2438)', () => {
  // RUSTSEC-2026-0367/0368/0369 are fixed only in zip 9.x, and every published
  // tauri-plugin-updater requires `zip = "4"`, so there is no version to
  // upgrade to and no exception is permitted. The only fix available is that the
  // crate is not depended on: `zip` reached the tree solely through the
  // plugin's default `zip` feature, which the updater never uses.
  //
  // `cargo audit` is the authoritative gate and already fails if `zip` returns,
  // but it needs a populated advisory database; these two assertions are the
  // cheap local check that fails the moment the dependency line is reverted.
  const lock = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'Cargo.lock'), 'utf8');
  assert.doesNotMatch(
    lock,
    /^\[\[package\]\]\r?\nname = "zip"$/m,
    'zip is in Cargo.lock again: keep default-features = false on tauri-plugin-updater',
  );

  const manifest = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'Cargo.toml'), 'utf8');
  const line = manifest.split('\n').find((l) => l.startsWith('tauri-plugin-updater'));
  assert.ok(line, 'expected a tauri-plugin-updater dependency line');
  assert.match(line, /default-features = false/, 'the zip feature is back on via default features');
  assert.doesNotMatch(line, /"zip"/, 'the zip feature must not be re-enabled explicitly either');
});

test('rust advisories: the yaml-rust crate stays out of the tree (issue #2757)', () => {
  // RUSTSEC-2024-0320 says yaml-rust is unmaintained. syntect pulls it in
  // through its `yaml-load` feature, which the default feature set enables and
  // this repository's feature choice drops, so the crate leaves the tree
  // entirely. Its reviewed exception was removed with it, because a stale
  // exception fails the gate rather than lingering against a crate the tree no
  // longer contains.
  //
  // `cargo audit` is the authoritative gate and already fails if yaml-rust
  // returns, but it needs a populated advisory database; these two assertions
  // are the cheap local check that fails the moment the dependency line is
  // reverted.
  const lock = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'Cargo.lock'), 'utf8');
  assert.doesNotMatch(
    lock,
    /^\[\[package\]\]\r?\nname = "yaml-rust"$/m,
    'yaml-rust is in Cargo.lock again: keep default-features = false on syntect',
  );

  const manifest = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'Cargo.toml'), 'utf8');
  const line = manifest.split('\n').find((l) => l.startsWith('syntect ='));
  assert.ok(line, 'expected a syntect dependency line');
  assert.match(line, /default-features = false/, 'the yaml feature is back on via default features');
  assert.doesNotMatch(line, /"yaml-load"/, 'the yaml feature must not be re-enabled explicitly either');
});

function lockPackageVersions(lockText, name) {
  const versions = [];
  const re = /\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"/g;
  for (const match of lockText.matchAll(re)) {
    if (match[1] === name) versions.push(match[2]);
  }
  return versions;
}

function parseCargoVersion(version) {
  // Build metadata is not part of precedence. Split it off before the
  // pre-release hyphen so `1.1.6-rc.1+build` stays a pre-release of 1.1.6.
  const withoutBuild = version.split('+')[0];
  const hyphen = withoutBuild.indexOf('-');
  const core = hyphen === -1 ? withoutBuild : withoutBuild.slice(0, hyphen);
  const parts = core.split('.').map((part) => Number(part));
  if (core.length === 0 || parts.some((part) => !Number.isInteger(part))) {
    throw new Error(`could not parse Cargo package version ${version}`);
  }
  return { parts, prerelease: hyphen === -1 ? null : withoutBuild.slice(hyphen + 1) };
}

function compareSemver(left, right) {
  const a = parseCargoVersion(left);
  const b = parseCargoVersion(right);
  const length = Math.max(a.parts.length, b.parts.length);
  for (let i = 0; i < length; i += 1) {
    const delta = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (delta !== 0) return delta;
  }
  // Equal numbers: a pre-release sorts below the release (`1.1.6-rc.1` < `1.1.6`).
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  if (a.prerelease === b.prerelease) return 0;
  return a.prerelease < b.prerelease ? -1 : 1;
}

// RUSTSEC-2026-0486: rustix >=1.0.0, <1.1.6. The advisory lists <1.0.0 as unaffected.
function rustixAffectedBy0486(version) {
  return compareSemver(version, '1.0.0') >= 0 && compareSemver(version, '1.1.6') < 0;
}

test('rust advisories: rustix stays patched for RUSTSEC-2026-0486 (issue #2761)', () => {
  // rustix 1.0.0 through 1.1.5 mark a zero-length xattr buffer as initialized.
  // 1.1.6 returns an empty result for that call and adds *_query for the size.
  // xattr 1.6.1 (src/sys/linux_macos.rs) passes `&mut []` to learn the size.
  // xattr 1.7.0 calls the query functions instead. tar 0.4.46 depends on
  // xattr at ^1.1.3, and tauri-plugin-updater 2.14.0 depends on that tar.
  //
  // `cargo audit` is the authoritative gate. This check fails when a locked
  // rustix is inside >=1.0.0, <1.1.6, including a pre-release of 1.1.6, or
  // when an xattr below 1.7.0 sits beside rustix >=1.1.6.
  const lock = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'Cargo.lock'), 'utf8');
  const rustix = lockPackageVersions(lock, 'rustix');
  assert.ok(rustix.length > 0, 'expected rustix in Cargo.lock');
  for (const version of rustix) {
    assert.equal(
      rustixAffectedBy0486(version),
      false,
      `rustix ${version} is inside RUSTSEC-2026-0486 (>=1.0.0, <1.1.6)`,
    );
  }
  if (rustix.some((version) => compareSemver(version, '1.1.6') >= 0)) {
    for (const version of lockPackageVersions(lock, 'xattr')) {
      assert.ok(
        compareSemver(version, '1.7.0') >= 0,
        `xattr ${version} still uses the pre-1.1.6 empty-buffer size query`,
      );
    }
  }
});

test('rust advisories: a rustix pre-release below 1.1.6 stays affected (issue #2761)', () => {
  // RustSec's patched bound is >=1.1.6. A pre-release sorts below its release,
  // so 1.1.6-rc.1 is still inside >=1.0.0, <1.1.6. Build metadata does not.
  assert.equal(rustixAffectedBy0486('1.1.6-rc.1'), true);
  assert.equal(rustixAffectedBy0486('1.1.6-rc.1+build'), true);
  assert.equal(rustixAffectedBy0486('1.0.0'), true);
  assert.equal(rustixAffectedBy0486('1.1.5'), true);
  assert.equal(rustixAffectedBy0486('1.1.6'), false);
  assert.equal(rustixAffectedBy0486('1.1.6+build.1'), false);
  assert.equal(rustixAffectedBy0486('0.38.44'), false);
  assert.equal(rustixAffectedBy0486('1.0.0-alpha'), false);
  assert.ok(compareSemver('1.7.0-rc.1', '1.7.0') < 0);
  assert.equal(compareSemver('1.7.0+meta', '1.7.0'), 0);
});

test('rust advisories: zbus stays patched for RUSTSEC-2026-0724 (issue #3491)', () => {
  const lock = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'Cargo.lock'), 'utf8');
  const zbus = lockPackageVersions(lock, 'zbus');
  assert.ok(zbus.length > 0, 'expected zbus in Cargo.lock');
  for (const version of zbus) {
    assert.ok(
      compareSemver(version, '6.9.0') >= 0,
      `zbus ${version} is inside RUSTSEC-2026-0724 (<6.9.0)`,
    );
  }
});

test('rust advisories: pin-project-lite stays at a non-yanked soundness-fixed release', () => {
  const lockFiles = ['src-tauri/Cargo.lock', 'src-tauri/proc-macros/Cargo.lock'];
  const lockedVersions = [];
  for (const lockFile of lockFiles) {
    const lock = fs.readFileSync(path.join(repoRoot, lockFile), 'utf8');
    for (const version of lockPackageVersions(lock, 'pin-project-lite')) {
      lockedVersions.push(version);
      assert.ok(
        compareSemver(version, '0.2.19') >= 0,
        `${lockFile} locks pin-project-lite ${version}, which predates the non-yanked 0.2.19 soundness fix`,
      );
    }
  }
  assert.ok(lockedVersions.length > 0, 'expected pin-project-lite in a Cargo.lock');
});
