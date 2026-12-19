

export const REPOSITORY_URL = 'https://github.com/alondero/buildmesh';
export const USER_GUIDE_URL = `${REPOSITORY_URL}/blob/main/docs/user-guide.md`;
export const TROUBLESHOOTING_URL = `${REPOSITORY_URL}/blob/main/docs/troubleshooting.md`;

export const SECURITY_ADVISORY_URL = `${REPOSITORY_URL}/security/advisories/new`;
export const BUG_REPORT_TEMPLATE = 'bug.md';

const BUG_REPORT_BASE_URL = `${REPOSITORY_URL}/issues/new`;

export const MAX_DIAGNOSTIC_SUMMARY_CHARS = 1200;
export const MAX_REPORT_BODY_CHARS = 2200;
const MAX_REPORT_SUMMARY_CHARS = 1200;
const MAX_VERSION_CHARS = 48;
const MAX_PROFILE_CHARS = 80;
const MAX_RUNTIME_CHARS = 96;
const MAX_PATH_CHARS = 160;

const TRUNCATED_SUFFIX = '… (truncated)';

export type DiagnosticMissingField = 'version' | 'profile' | 'paths';

export type HelpSupportFocus = 'general' | 'report';

export interface DiagnosticPathLocations {
  profile_dir?: string | null;
  log_dir?: string | null;
  main_log?: string | null;
  panic_log?: string | null;
}

export interface DiagnosticSummaryInput {
  version: string | null | undefined;
  profile: string | null | undefined;
  paths: DiagnosticPathLocations | null | undefined;
  runtime: string;
}

export interface DiagnosticSummaryResult {
  summary: string;
  missing: DiagnosticMissingField[];
}

function truncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATED_SUFFIX.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - TRUNCATED_SUFFIX.length).trimEnd()}${TRUNCATED_SUFFIX}`;
}

function cleanLine(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? truncate(text, maxChars) : '';
}

export function describeOsRuntime(userAgent: string, platform = ''): string {
  const ua = typeof userAgent === 'string' ? userAgent.slice(0, 512) : '';
  const platformLabel = cleanLine(platform, 40);

  let os = '';
  if (/Windows/i.test(ua)) os = 'Windows 10/11';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Linux/i.test(ua)) os = 'Linux';
  else os = platformLabel || 'Unknown OS';

  const arch = /arm64|aarch64/i.test(ua)
    ? 'ARM64'
    : /x86_64|Win64|x64/i.test(ua)
      ? 'x64'
      : /WOW64/i.test(ua)
        ? 'x86'
        : '';

  const edge = /(?:^|[\s;(])Edg\/([\d.]+)/i.exec(ua);
  const chrome = /(?:^|[\s;(])(?:HeadlessChrome|Chrome)\/([\d.]+)/i.exec(ua);
  const webkit = /(?:^|[\s;(])Version\/([\d.]+)(?=.*Safari)/i.exec(ua);
  let runtime = 'WebView';
  if (edge) runtime = `WebView2 ${truncate(edge[1], 24)}`;
  else if (chrome) runtime = `Chromium ${truncate(chrome[1], 24)}`;
  else if (webkit) runtime = `WebKit ${truncate(webkit[1], 24)}`;
  else if (/Safari/i.test(ua)) runtime = 'WebKit';

  return [os, arch, runtime].filter(Boolean).join(' · ').slice(0, 120);
}

export function buildDiagnosticSummary(input: DiagnosticSummaryInput): DiagnosticSummaryResult {
  const missing: DiagnosticMissingField[] = [];
  const version = cleanLine(input.version, MAX_VERSION_CHARS);
  if (!version) missing.push('version');
  const profile = cleanLine(input.profile, MAX_PROFILE_CHARS);
  if (!profile) missing.push('profile');
  const runtime = cleanLine(input.runtime, MAX_RUNTIME_CHARS) || 'unavailable';

  const lines = [
    'Buildmesh diagnostic summary',
    version
      ? `App version: ${version}`
      : 'App version: unavailable (check Settings → General → About or the installer filename).',
    profile ? `Profile: ${profile}` : 'Profile: unavailable.',
    `OS / runtime: ${runtime}`,
  ];

  const paths = input.paths;
  const pathLines: string[] = [];
  const addPath = (label: string, value: unknown) => {
    const clean = cleanLine(value, MAX_PATH_CHARS);
    if (clean) pathLines.push(`${label}: ${clean}`);
  };
  if (paths) {
    addPath('Data folder', paths.profile_dir);
    addPath('Logs folder', paths.log_dir);
    addPath('Main log', paths.main_log);
    addPath('Panic log', paths.panic_log);
  }
  if (pathLines.length === 0) {
    missing.push('paths');
    lines.push('Diagnostic locations: unavailable (open Settings → Data & Diagnostics → Open data folder).');
  } else {
    lines.push(...pathLines);
  }

  lines.push('No keys, tokens, prompts, repository contents or terminal output are included.');
  return {
    summary: truncate(lines.join('\n'), MAX_DIAGNOSTIC_SUMMARY_CHARS),
    missing,
  };
}

export function buildBugReportBody(summary: string): string {
  const boundedSummary = truncate(
    (typeof summary === 'string' ? summary : '').replace(/\r\n/g, '\n').trim(),
    MAX_REPORT_SUMMARY_CHARS,
  );
  const body = [
    '## What happened',
    '',
    '<!-- Describe the symptom in a sentence or two. -->',
    '',
    '## Steps to reproduce',
    '',
    '1. ',
    '2. ',
    '3. ',
    '',
    '## Expected',
    '',
    '## Actual',
    '',
    '## Environment',
    '',
    '```text',
    boundedSummary,
    '```',
    '',
    '## Logs / screenshots',
    '',
    '<!-- Attach relevant log lines and screenshots after removing keys, tokens and personal data. -->',
    '',
    '## Workaround',
    '',
    '<!-- Optional: anything that lets you keep working until this is fixed. -->',
    '',
  ].join('\n');
  return truncate(body, MAX_REPORT_BODY_CHARS);
}

export function buildBugReportUrl(summary: string): string {
  const params = new URLSearchParams();
  params.set('template', BUG_REPORT_TEMPLATE);
  params.set('body', buildBugReportBody(summary));
  return `${BUG_REPORT_BASE_URL}?${params.toString()}`;
}
