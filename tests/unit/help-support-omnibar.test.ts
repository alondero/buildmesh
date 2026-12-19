import { beforeEach, describe, expect, it, vi } from 'vitest';
import { searchItems } from '../../src/lib/omnibar/fuzzySearch';
import { APP_COMMANDS, indexCommands } from '../../src/lib/omnibar/indexers';
import { runOmnibarCommand, type OmnibarActionContext } from '../../src/components/CommandOmnibar/omnibarActions';
import { TROUBLESHOOTING_URL, USER_GUIDE_URL } from '../../src/lib/helpSupport';
import { useUIStore } from '../../src/stores/uiStore';

const mocks = vi.hoisted(() => ({
  openUrl: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: mocks.openUrl }));

function context(): OmnibarActionContext {
  return {
    meshes: [],
    spawnOptions: [],
    setViewMode: vi.fn(),
    openProbeTab: vi.fn(),
  };
}

beforeEach(() => {
  mocks.openUrl.mockReset().mockResolvedValue(undefined);
  useUIStore.setState({
    helpSupportOpen: false,
    helpSupportFocus: 'general',
    cheatsheetOpen: false,
    appSettingsOpen: false,
  });
});

describe('Help & Support omnibar discovery', () => {
  const commands = indexCommands(APP_COMMANDS);
  const topIdFor = (query: string) => searchItems(commands, query)[0]?.item.id;

  it('ships help, guide, troubleshooting and report commands', () => {
    const ids = APP_COMMANDS.map((command) => command.id);
    expect(ids).toEqual(expect.arrayContaining([
      'open-help-support',
      'open-user-guide',
      'open-troubleshooting',
      'report-problem',
      'show-cheatsheet',
    ]));
  });

  it.each([
    ['user guide', 'command:open-user-guide'],
    ['how to use', 'command:open-user-guide'],
    ['troubleshooting', 'command:open-troubleshooting'],
    ['not working', 'command:open-troubleshooting'],
    ['report bug', 'command:report-problem'],
    ['report a problem', 'command:report-problem'],
    ['help', 'command:open-help-support'],
    ['bug report', 'command:report-problem'],
  ])('finds %s through plain-language search', (query, expected) => {
    expect(topIdFor(query)).toBe(expected);
  });

  it('opens the Help & Support surface without auto-opening or submitting a report', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(runOmnibarCommand('open-help-support', context())).toBe(true);
    expect(useUIStore.getState()).toMatchObject({ helpSupportOpen: true, helpSupportFocus: 'general' });
    expect(mocks.openUrl).not.toHaveBeenCalled();
    expect(runOmnibarCommand('report-problem', context())).toBe(true);
    expect(useUIStore.getState()).toMatchObject({ helpSupportOpen: true, helpSupportFocus: 'report' });
    expect(mocks.openUrl).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('opens the guide and troubleshooting links directly through the Tauri opener', () => {
    expect(runOmnibarCommand('open-user-guide', context())).toBe(true);
    expect(runOmnibarCommand('open-troubleshooting', context())).toBe(true);
    expect(mocks.openUrl).toHaveBeenNthCalledWith(1, USER_GUIDE_URL);
    expect(mocks.openUrl).toHaveBeenNthCalledWith(2, TROUBLESHOOTING_URL);
  });
});
