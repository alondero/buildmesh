import { beforeEach, describe, expect, it, vi } from 'vitest';
import { searchItems } from '../../src/lib/omnibar/fuzzySearch';
import { APP_COMMANDS, indexCommands } from '../../src/lib/omnibar/indexers';
import { runOmnibarCommand, type OmnibarActionContext } from '../../src/components/CommandOmnibar/omnibarActions';
import { SHORTCUT_ACTIONS, shortcutBindings } from '../../src/lib/shortcutDispatch';
import { useUIStore } from '../../src/stores/uiStore';

function context(): OmnibarActionContext {
  return { meshes: [], spawnOptions: [], setViewMode: vi.fn(), openProbeTab: vi.fn() };
}

beforeEach(() => {
  useUIStore.setState({ shellMode: 'workspace', cameFromRelay: false, relaySidebarOpen: false });
});

describe('Shell Mode', () => {
  it('starts a dive from Relay in Workspace and remembers the way back', () => {
    useUIStore.getState().setShellMode('relay');
    useUIStore.getState().diveFromRelay();
    expect(useUIStore.getState()).toMatchObject({ shellMode: 'workspace', cameFromRelay: true });

    useUIStore.getState().setShellMode('relay');
    expect(useUIStore.getState()).toMatchObject({ shellMode: 'relay', cameFromRelay: false });
  });

  it('leaves Workspace navigation alone when the user was not in Relay', () => {
    useUIStore.getState().diveFromRelay();
    expect(useUIStore.getState()).toMatchObject({ shellMode: 'workspace', cameFromRelay: false });
  });

  it('forgets the way back once the user picks Workspace themselves', () => {
    useUIStore.getState().setShellMode('relay');
    useUIStore.getState().diveFromRelay();
    useUIStore.getState().setShellMode('workspace');
    expect(useUIStore.getState().cameFromRelay).toBe(false);
  });

  it('toggles from the keyboard', () => {
    const spec = SHORTCUT_ACTIONS.find(shortcut => shortcut.action === 'toggle-relay');
    expect(spec?.catalog?.group).toBe('app');
    for (const mac of [false, true]) {
      const owners = shortcutBindings(mac).filter(binding => binding.key === 'CommandOrControl+Alt+R');
      expect(owners.map(binding => binding.action)).toEqual(['toggle-relay']);
    }
    spec?.run({});
    expect(useUIStore.getState().shellMode).toBe('relay');
    spec?.run({});
    expect(useUIStore.getState().shellMode).toBe('workspace');
  });

  it('is reachable from the Omnibar by plain words', () => {
    const commands = indexCommands(APP_COMMANDS);
    expect(searchItems(commands, 'relay')[0]?.item.id).toBe('command:shell-relay');
    expect(searchItems(commands, 'workspace')[0]?.item.id).toBe('command:shell-workspace');

    expect(runOmnibarCommand('shell-relay', context())).toBe(true);
    expect(useUIStore.getState().shellMode).toBe('relay');
    expect(runOmnibarCommand('shell-workspace', context())).toBe(true);
    expect(useUIStore.getState().shellMode).toBe('workspace');
  });

  it('leaves Relay when an Omnibar view command is run', () => {
    useUIStore.getState().setShellMode('relay');
    const ctx = context();
    runOmnibarCommand('view-all', ctx);
    expect(ctx.setViewMode).toHaveBeenCalledWith('all');
    expect(useUIStore.getState()).toMatchObject({ shellMode: 'workspace', cameFromRelay: true });
  });
});
