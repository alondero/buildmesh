import { describe, expect, it } from 'vitest';
import {
  BUG_REPORT_TEMPLATE,
  MAX_DIAGNOSTIC_SUMMARY_CHARS,
  MAX_REPORT_BODY_CHARS,
  REPOSITORY_URL,
  SECURITY_ADVISORY_URL,
  TROUBLESHOOTING_URL,
  USER_GUIDE_URL,
  buildBugReportBody,
  buildBugReportUrl,
  buildDiagnosticSummary,
  describeOsRuntime,
} from '../../src/lib/helpSupport';

const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.86';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const PATHS = {
  profile_dir: 'C:\\Users\\tester\\AppData\\Roaming\\com.alond.buildmesh.dev',
  log_dir: 'C:\\Users\\tester\\AppData\\Roaming\\com.alond.buildmesh.dev\\logs',
  main_log: 'C:\\Users\\tester\\AppData\\Roaming\\com.alond.buildmesh.dev\\logs\\buildmesh.log',
  panic_log: 'C:\\Users\\tester\\AppData\\Roaming\\com.alond.buildmesh.dev\\logs\\panic.log',
};

describe('exposed help destinations', () => {
  it('centralizes repository, guide, troubleshooting and security URLs', () => {
    expect(REPOSITORY_URL).toBe('https://github.com/alondero/buildmesh');
    expect(USER_GUIDE_URL).toBe(`${REPOSITORY_URL}/blob/main/docs/user-guide.md`);
    expect(TROUBLESHOOTING_URL).toBe(`${REPOSITORY_URL}/blob/main/docs/troubleshooting.md`);
    expect(SECURITY_ADVISORY_URL).toBe(`${REPOSITORY_URL}/security/advisories/new`);
    expect(BUG_REPORT_TEMPLATE).toBe('bug.md');
  });
});

describe('describeOsRuntime', () => {
  it('names Windows architecture and WebView2 from the edge runtime token', () => {
    expect(describeOsRuntime(WINDOWS_UA)).toBe('Windows 10/11 · x64 · WebView2 131.0.2903.86');
  });

  it('names macOS and the WebKit runtime', () => {
    expect(describeOsRuntime(MAC_UA)).toBe('macOS · WebKit 17.5');
  });

  it('names Linux architecture and Chromium', () => {
    expect(describeOsRuntime(LINUX_UA)).toBe('Linux · x64 · Chromium 120.0.0.0');
    expect(describeOsRuntime(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/144.0.0.0 Safari/537.36',
    )).toBe('Windows 10/11 · x64 · Chromium 144.0.0.0');
  });

  it('falls back to platform when the user agent is empty and bounds huge input', () => {
    expect(describeOsRuntime('', 'Win32')).toBe('Win32 · WebView');
    const huge = `${WINDOWS_UA} ${'x'.repeat(10_000)}`;
    const described = describeOsRuntime(huge);
    expect(described.length).toBeLessThanOrEqual(120);
    expect(described).toContain('Windows 10/11');
  });
});

describe('buildDiagnosticSummary', () => {
  it('includes app version, profile, OS/runtime and safe diagnostic locations', () => {
    const { summary, missing } = buildDiagnosticSummary({
      version: '1.10.0-0',
      profile: 'com.alond.buildmesh.dev',
      paths: PATHS,
      runtime: 'Windows 10/11 · x64 · WebView2 131.0.2903.86',
    });
    expect(missing).toEqual([]);
    expect(summary).toContain('Buildmesh diagnostic summary');
    expect(summary).toContain('App version: 1.10.0-0');
    expect(summary).toContain('Profile: com.alond.buildmesh.dev');
    expect(summary).toContain('OS / runtime: Windows 10/11 · x64 · WebView2 131.0.2903.86');
    expect(summary).toContain(`Data folder: ${PATHS.profile_dir}`);
    expect(summary).toContain(`Logs folder: ${PATHS.log_dir}`);
    expect(summary).toContain(`Main log: ${PATHS.main_log}`);
    expect(summary).toContain(`Panic log: ${PATHS.panic_log}`);
    expect(summary).toContain('No keys, tokens, prompts, repository contents or terminal output are included.');
  });

  it('reports useful fallbacks when version, profile and diagnostic locations fail', () => {
    const { summary, missing } = buildDiagnosticSummary({
      version: null,
      profile: null,
      paths: null,
      runtime: 'Windows 10/11 · x64 · WebView2 131.0.2903.86',
    });
    expect(missing).toEqual(['version', 'profile', 'paths']);
    expect(summary).toContain('App version: unavailable');
    expect(summary).toContain('Settings → General → About');
    expect(summary).toContain('Profile: unavailable');
    expect(summary).toContain('Diagnostic locations: unavailable');
    expect(summary).toContain('Settings → Data & Diagnostics → Open data folder');
    expect(summary).toContain('OS / runtime: Windows 10/11 · x64 · WebView2 131.0.2903.86');
  });

  it('bounds oversized fields on single lines', () => {
    const huge = 'x'.repeat(20_000);
    const { summary } = buildDiagnosticSummary({
      version: `1.0\n${huge}`,
      profile: huge,
      paths: { profile_dir: huge, log_dir: huge, main_log: huge, panic_log: huge },
      runtime: huge,
    });
    expect(summary.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_SUMMARY_CHARS);
    const lines = summary.split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.some((line) => line.includes('truncated'))).toBe(true);
    expect(lines.every((line) => line.length <= 240)).toBe(true);
  });
});

describe('bug report preparation', () => {
  it('targets the bug template with a bounded body carrying the reviewed summary', () => {
    const summary = buildDiagnosticSummary({
      version: '1.10.0-0',
      profile: 'com.alond.buildmesh.dev',
      paths: PATHS,
      runtime: 'Windows 10/11 · x64 · WebView2 131.0.2903.86',
    }).summary;
    const url = buildBugReportUrl(summary);
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${REPOSITORY_URL}/issues/new`);
    expect(parsed.searchParams.get('template')).toBe('bug.md');
    const body = parsed.searchParams.get('body') ?? '';
    expect(body).toBe(buildBugReportBody(summary));
    expect(body).toContain(summary);
    expect(body).toContain('## What happened');
    expect(body).toContain('## Steps to reproduce');
    expect(body).toContain('## Environment');
    expect(body).toContain('## Logs / screenshots');
    expect(url).not.toContain(SECURITY_ADVISORY_URL);
  });

  it('bounds a hostile oversized summary before it reaches the URL', () => {
    const huge = `Buildmesh diagnostic summary\n${'secretish '.repeat(20_000)}`;
    const url = buildBugReportUrl(huge);
    const parsed = new URL(url);
    const body = parsed.searchParams.get('body') ?? '';
    expect(body.length).toBeLessThanOrEqual(MAX_REPORT_BODY_CHARS);
    expect(parsed.searchParams.get('template')).toBe('bug.md');
    expect(url.length).toBeLessThanOrEqual(MAX_REPORT_BODY_CHARS * 3 + 400);
  });
});
