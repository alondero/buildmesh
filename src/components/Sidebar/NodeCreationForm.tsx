import type { Mesh } from '../../stores/meshStore';
import { formatError } from '../../lib/errorUtils';
import { addToast } from '../../stores/toastStore';
import { type SpawnOption } from '../../lib/groups';
import { dropdownId } from '../../lib/dropdownId';
import { isMac } from '../../lib/platform';
import { SpawnButtonCluster } from './SpawnButtonCluster';
import { enterMesh } from '../../lib/navigation';

interface NodeCreationFormProps {
  mesh: Mesh;
  isDropdownOpen: boolean;
  /** A spawn for this mesh is in flight — forwarded to the cluster so the
   *  `+` shows "Spawning…" and both buttons disable (guards double-spawn). */
  isSpawning?: boolean;
  providers: SpawnOption[];
  onToggleDropdown: (mesh: Mesh) => void;
  onSelectProvider: (mesh: Mesh, providerId: string, useWorktree?: boolean, configurationId?: string, loginId?: string) => void;
  getDefaultProvider: (meshId: number) => Promise<string>;
}

/**
 * Sidebar mesh-row wrapper around the canonical `SpawnButtonCluster`
 * (ADR-0016 §2). Keeps the mesh-specific surface here — `Mesh` prop,
 * alt-click-to-spawn-in-mesh-root override, the `getDefaultProvider`
 * mesh-scope — and delegates the visual + dropdown wiring to the cluster
 * so the Issues / PRs probe rows can render the same `+ ▾` pair.
 */
export function NodeCreationForm({
  mesh,
  isDropdownOpen,
  isSpawning,
  providers,
  onToggleDropdown,
  onSelectProvider,
  getDefaultProvider,
}: NodeCreationFormProps) {
  // Pass `undefined` on a normal click so the backend falls back to
  // mesh.use_worktree (the authoritative DB column on the mesh row).
  // Alt-click is the explicit override to spawn the node in the mesh root,
  // regardless of the mesh default.
  const handleSpawnDefault = async (altKey: boolean) => {
    let defaultProvider: string;
    try {
      defaultProvider = await getDefaultProvider(mesh.id);
    } catch (e) {
      // Issue #3052 — the store no longer substitutes a provider when the
      // default lookup fails, so say so instead of spawning through a harness
      // the user never chose.
      addToast('Spawn', formatError(e), 'error');
      return;
    }
    onSelectProvider(mesh, defaultProvider, altKey ? false : undefined);
  };

  // Modifier-click spawns in the mesh root, bypassing the per-mesh
  // `use_worktree` default — but only when the mesh actually uses a
  // worktree. The key label follows the platform (Option glyph on macOS).
  const modifierKey = isMac ? '⌥-click' : 'Alt-click';

  return (
    <SpawnButtonCluster
      providers={providers}
      // Issue #1264 — surface prefix keeps this menu's
      // `data-dropdown-for` from colliding with a node- or
      // terminal-keyed menu on the same numeric id.
      dropdownKey={dropdownId('mesh', mesh.id)}
      isOpen={isDropdownOpen}
      isSpawning={isSpawning}
      menuFooter={mesh.use_worktree ? `${modifierKey} spawns in mesh root` : undefined}
      menuLeadingAction={{ id: `prompt-library-${mesh.id}`, label: 'Choose a prompt…', onSelect: () => {
        onToggleDropdown(mesh);
        enterMesh(mesh.id, { probeTab: 'prompts' });
      } }}
      onToggleDropdown={() => onToggleDropdown(mesh)}
      onSpawnDefault={handleSpawnDefault}
      onSelectProvider={(providerId, altKey, configurationId, loginId) =>
        onSelectProvider(mesh, providerId, altKey ? false : undefined, configurationId, loginId)
      }
      getDefaultProvider={() => getDefaultProvider(mesh.id)}
    />
  );
}
