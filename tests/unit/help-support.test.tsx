import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  SECURITY_ADVISORY_URL,
  TROUBLESHOOTING_URL,
  USER_GUIDE_URL,
  buildBugReportUrl,
} from '../../src/lib/helpSupport';
import { HelpSupportModal } from '../../src/components/HelpSupport/HelpSupportModal';
import { HelpSupportEntry } from '../../src/components/AppSettings/HelpSupportEntry';
import { ShortcutCheatsheet } from '../../src/components/ShortcutCheatsheet/ShortcutCheatsheet';
import { useUIStore } from '../../src/stores/uiStore';

const mocks = vi.hoisted(() => ({
  getVersion: vi.fn(),
  getAppIdentifier: vi.fn(),
  getDiagnosticPaths: vi.fn(),
  openUrl: vi.fn(),
}));

vi.mock('@tauri-apps/api/app', () => ({ getVersion: mocks.getVersion }));
vi.mock('../../src/lib/tauri/app', () => ({
  getAppIdentifier: mocks.getAppIdentifier,
  getDiagnosticPaths: mocks.getDiagnosticPaths,
}));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: mocks.openUrl }));

const PATHS = {
  profile_dir: 'C:\\Users\\tester\\AppData\\Roaming\\com.alond.buildmesh.dev',
  log_dir: 'C:\\Users\\tester\\AppData\\Roaming\\com.alond.buildmesh.dev\\logs',
  main_log: 'C:\\Users\\tester\\AppData\\Roaming\\com.alond.buildmesh.dev\\logs\\buildmesh.log',
  panic_log: 'C:\\Users\\tester\\AppData\\Roaming\\com.alond.buildmesh.dev\\logs\\panic.log',
};

const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.86';

function setClipboard(writeText: ReturnType<typeof vi.fn>) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

function resetStore() {
  useUIStore.setState({
    helpSupportOpen: false,
    helpSupportFocus: 'general',
    cheatsheetOpen: false,
  });
}

function ModalHarness() {
  const helpOpen = useUIStore((state) => state.helpSupportOpen);
  const helpFocus = useUIStore((state) => state.helpSupportFocus);
  const cheatsheetOpen = useUIStore((state) => state.cheatsheetOpen);
  return (
    <>
      <button
        type="button"
        data-testid="open-help-trigger"
        onClick={(event) => {
          event.currentTarget.focus();
          useUIStore.getState().openHelpSupport();
        }}
      >
        Open help
      </button>
      {helpOpen && (
        <HelpSupportModal
          open={helpOpen}
          focus={helpFocus}
          onClose={() => useUIStore.getState().closeHelpSupport()}
        />
      )}
      {cheatsheetOpen && (
        <ShortcutCheatsheet
          open={cheatsheetOpen}
          onClose={() => useUIStore.getState().closeCheatsheet()}
        />
      )}
    </>
  );
}

beforeEach(() => {
  resetStore();
  localStorage.clear();
  mocks.getVersion.mockReset().mockResolvedValue('1.10.0-0');
  mocks.getAppIdentifier.mockReset().mockResolvedValue('com.alond.buildmesh.dev');
  mocks.getDiagnosticPaths.mockReset().mockResolvedValue(PATHS);
  mocks.openUrl.mockReset().mockResolvedValue(undefined);
  setClipboard(vi.fn().mockResolvedValue(undefined));
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(WINDOWS_UA);
});

afterEach(() => {
  cleanup();
  resetStore();
  vi.restoreAllMocks();
});

describe('HelpSupportModal', () => {
  it('shows the four support choices and routes documentation links through the opener', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    render(<HelpSupportModal open onClose={vi.fn()} />);

    expect(screen.getByRole('heading', { level: 2, name: 'Help & Support' })).toBeTruthy();
    const guide = screen.getByRole('link', { name: /User guide/i });
    const troubleshooting = screen.getByRole('link', { name: /Troubleshooting/i });
    const shortcuts = screen.getByRole('button', { name: /Keyboard shortcuts/i });
    const report = await screen.findByRole('link', { name: /Open bug report in browser/i });
    expect(guide.getAttribute('href')).toBe(USER_GUIDE_URL);
    expect(troubleshooting.getAttribute('href')).toBe(TROUBLESHOOTING_URL);
    expect(shortcuts).toBeTruthy();
    expect(report).toBeTruthy();

    fireEvent.click(guide);
    fireEvent.click(troubleshooting);
    expect(mocks.openUrl).toHaveBeenNthCalledWith(1, USER_GUIDE_URL);
    expect(mocks.openUrl).toHaveBeenNthCalledWith(2, TROUBLESHOOTING_URL);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('shows the exact bounded diagnostic summary and copies the same text without seeded secrets', async () => {
    const secrets = ['sk-ant-seeded-secret-123', 'ghp_seededToken456', 'prompt-secret-fixture', 'terminal-output-secret'];
    localStorage.setItem('buildmesh.seeded-secret', secrets[0]);
    localStorage.setItem('provider-token', secrets[1]);
    document.body.setAttribute('data-seeded-secret', secrets[2]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);

    render(<HelpSupportModal open onClose={vi.fn()} />);
    const summary = (await screen.findByTestId('help-support-summary')).textContent ?? '';
    expect(summary).toContain('Buildmesh diagnostic summary');
    expect(summary).toContain('App version: 1.10.0-0');
    expect(summary).toContain('Profile: com.alond.buildmesh.dev');
    expect(summary).toContain('OS / runtime: Windows 10/11 · x64 · WebView2 131.0.2903.86');
    expect(summary).toContain(`Main log: ${PATHS.main_log}`);
    expect(summary).toContain('No keys, tokens, prompts, repository contents or terminal output are included.');
    for (const secret of secrets) expect(summary).not.toContain(secret);

    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostic summary' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toBe(summary);
    expect((await screen.findByTestId('help-support-copy-status')).textContent).toContain('Copied diagnostic summary.');
  });

  it('keeps bounded fallback text and documentation links usable when version and diagnostics retrieval fail', async () => {
    mocks.getVersion.mockRejectedValue(new Error('version unavailable'));
    mocks.getAppIdentifier.mockRejectedValue(new Error('identifier unavailable'));
    mocks.getDiagnosticPaths.mockRejectedValue(new Error('paths unavailable'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);

    render(<HelpSupportModal open onClose={vi.fn()} />);
    const summary = (await screen.findByTestId('help-support-summary')).textContent ?? '';
    expect(summary).toContain('App version: unavailable');
    expect(summary).toContain('Settings → General → About');
    expect(summary).toContain('Profile: unavailable');
    expect(summary).toContain('Diagnostic locations: unavailable');
    expect(summary).toContain('Settings → Data & Diagnostics → Open data folder');
    expect(screen.getByTestId('help-support-summary-note').textContent).toMatch(/could not be read/i);

    const guide = screen.getByRole('link', { name: /User guide/i });
    fireEvent.click(guide);
    expect(mocks.openUrl).toHaveBeenCalledWith(USER_GUIDE_URL);

    const report = screen.getByRole('link', { name: /Open bug report in browser/i });
    expect(report.getAttribute('href')).toBe(buildBugReportUrl(summary));

    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostic summary' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(summary));
  });

  it('keeps documentation links working while diagnostic details are still loading', async () => {
    mocks.getVersion.mockReturnValue(new Promise(() => {}));
    mocks.getAppIdentifier.mockReturnValue(new Promise(() => {}));
    mocks.getDiagnosticPaths.mockReturnValue(new Promise(() => {}));
    render(<HelpSupportModal open onClose={vi.fn()} />);
    expect(screen.getByTestId('help-support-summary-loading')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Copy diagnostic summary' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('link', { name: /User guide/i }));
    expect(mocks.openUrl).toHaveBeenCalledWith(USER_GUIDE_URL);
  });

  it('opens the GitHub bug template with the reviewed summary and keeps security reporting separate', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    render(<HelpSupportModal open onClose={vi.fn()} />);
    const summary = (await screen.findByTestId('help-support-summary')).textContent ?? '';
    const report = screen.getByRole('link', { name: /Open bug report in browser/i });
    const reportUrl = buildBugReportUrl(summary);
    expect(report.getAttribute('href')).toBe(reportUrl);
    expect(mocks.openUrl).not.toHaveBeenCalled();

    fireEvent.click(report);
    expect(mocks.openUrl).toHaveBeenNthCalledWith(1, reportUrl);
    const parsed = new URL(reportUrl);
    expect(parsed.searchParams.get('template')).toBe('bug.md');
    expect(parsed.searchParams.get('body')).toContain(summary);

    const security = screen.getByRole('link', { name: /Report a security vulnerability privately/i });
    expect(security.getAttribute('href')).toBe(SECURITY_ADVISORY_URL);
    expect(security.getAttribute('href')).not.toContain('template=bug.md');
    expect(security.getAttribute('href')).not.toContain(encodeURIComponent('Buildmesh diagnostic summary'));
    fireEvent.click(security);
    expect(mocks.openUrl).toHaveBeenNthCalledWith(2, SECURITY_ADVISORY_URL);
    expect(screen.getByTestId('help-support-report').textContent).toMatch(/do not open a public issue/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('opens on the report section for report preparation and returns focus to its trigger on Escape', async () => {
    render(<ModalHarness />);
    const trigger = screen.getByTestId('open-help-trigger');
    trigger.focus();
    act(() => useUIStore.getState().openHelpSupport('report'));
    const reportSection = await screen.findByTestId('help-support-report');
    expect(document.activeElement).toBe(reportSection);
    expect(reportSection.textContent).toMatch(/Report a problem/i);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Help & Support' })).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it('closes from the trigger path and returns focus to the trigger', async () => {
    render(<ModalHarness />);
    const trigger = screen.getByTestId('open-help-trigger');
    fireEvent.click(trigger);
    expect(await screen.findByRole('dialog', { name: 'Help & Support' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Help & Support' })).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it('hands Keyboard shortcuts to the cheatsheet and restores focus to the original trigger after both close', async () => {
    render(<ModalHarness />);
    const trigger = screen.getByTestId('open-help-trigger');
    fireEvent.click(trigger);
    await screen.findByRole('dialog', { name: 'Help & Support' });
    fireEvent.click(screen.getByRole('button', { name: /Keyboard shortcuts/i }));

    const cheatsheet = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(screen.queryByRole('dialog', { name: 'Help & Support' })).toBeNull();
    expect(document.activeElement).toBe(within(cheatsheet).getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});

describe('HelpSupportEntry in Settings', () => {
  it('opens the shared Help & Support surface from a labelled Settings button', () => {
    render(<HelpSupportEntry />);
    const button = screen.getByRole('button', { name: 'Open Help & Support' });
    button.focus();
    fireEvent.click(button);
    expect(useUIStore.getState()).toMatchObject({ helpSupportOpen: true, helpSupportFocus: 'general' });
  });
});
