import { describe, expect, it } from 'vitest';

import { AgentNodeView } from '../../src/components/AgentNodeView/AgentNodeView';
import { CanvasSpawnMenu } from '../../src/components/AgentNodeView/CanvasSpawnMenu';
import { AppSettingsModal } from '../../src/components/AppSettings/AppSettingsModal';
import { CircuitEditorOverlay } from '../../src/components/Circuits/CircuitEditorOverlay';
import { CommandOmnibar } from '../../src/components/CommandOmnibar/CommandOmnibar';
import { CloneProgressModal } from '../../src/components/Mesh/CloneProgressModal';
import { MeshCreateModal } from '../../src/components/Mesh/MeshCreateModal';
import { ProbePanel } from '../../src/components/Probe/ProbePanel';
import { RemoteAccessModal } from '../../src/components/RemoteAccess/RemoteAccessModal';
import { ShortcutCheatsheet } from '../../src/components/ShortcutCheatsheet/ShortcutCheatsheet';
import { HelpSupportModal } from '../../src/components/HelpSupport/HelpSupportModal';
import {
  LAZY_SURFACE_LOADERS,
  loadAgentNodeView,
  loadAppSettingsModal,
  loadCanvasSpawnMenu,
  loadCircuitEditorOverlay,
  loadCloneProgressModal,
  loadCommandOmnibar,
  loadHelpSupportModal,
  loadMeshCreateModal,
  loadProbePanel,
  loadRemoteAccessModal,
  loadShortcutCheatsheet,
  preloadLazySurfaces,
} from '../../src/components/lazySurfaces';

/**
 * The lazy surfaces own their own chunk, so the only thing that can break
 * quietly is the loader: a renamed export resolves to `undefined` and the
 * surface renders nothing, with no failure until a user opens it. Each loader
 * must therefore resolve to exactly the component the eager import would have
 * given.
 */
describe('lazy surfaces', () => {
  it('resolves the circuit editor overlay to its exported component', async () => {
    await expect(loadCircuitEditorOverlay()).resolves.toEqual({
      default: CircuitEditorOverlay,
    });
  });

  it('resolves the settings modal to its exported component', async () => {
    await expect(loadAppSettingsModal()).resolves.toEqual({
      default: AppSettingsModal,
    });
  });

  it('resolves the remote-access modal to its exported component', async () => {
    await expect(loadRemoteAccessModal()).resolves.toEqual({
      default: RemoteAccessModal,
    });
  });

  it('resolves the App-level surfaces to their exported components', async () => {
    await expect(loadAgentNodeView()).resolves.toEqual({ default: AgentNodeView });
    await expect(loadProbePanel()).resolves.toEqual({ default: ProbePanel });
    await expect(loadCommandOmnibar()).resolves.toEqual({ default: CommandOmnibar });
    await expect(loadMeshCreateModal()).resolves.toEqual({ default: MeshCreateModal });
    await expect(loadCloneProgressModal()).resolves.toEqual({ default: CloneProgressModal });
    await expect(loadCanvasSpawnMenu()).resolves.toEqual({ default: CanvasSpawnMenu });
    await expect(loadShortcutCheatsheet()).resolves.toEqual({ default: ShortcutCheatsheet });
    await expect(loadHelpSupportModal()).resolves.toEqual({ default: HelpSupportModal });
  });

  it('maps each surface name to that surface’s loader', () => {
    expect(LAZY_SURFACE_LOADERS.circuitEditor).toBe(loadCircuitEditorOverlay);
    expect(LAZY_SURFACE_LOADERS.appSettings).toBe(loadAppSettingsModal);
    expect(LAZY_SURFACE_LOADERS.remoteAccess).toBe(loadRemoteAccessModal);
    expect(LAZY_SURFACE_LOADERS.agentNodeView).toBe(loadAgentNodeView);
    expect(LAZY_SURFACE_LOADERS.probePanel).toBe(loadProbePanel);
    expect(LAZY_SURFACE_LOADERS.commandOmnibar).toBe(loadCommandOmnibar);
    expect(LAZY_SURFACE_LOADERS.meshCreateModal).toBe(loadMeshCreateModal);
    expect(LAZY_SURFACE_LOADERS.cloneProgressModal).toBe(loadCloneProgressModal);
    expect(LAZY_SURFACE_LOADERS.canvasSpawnMenu).toBe(loadCanvasSpawnMenu);
    expect(LAZY_SURFACE_LOADERS.shortcutCheatsheet).toBe(loadShortcutCheatsheet);
    expect(LAZY_SURFACE_LOADERS.helpSupportModal).toBe(loadHelpSupportModal);
  });

  it('preloads the named surfaces', async () => {
    await expect(preloadLazySurfaces('appSettings', 'remoteAccess')).resolves.toBeDefined();
  });
});
