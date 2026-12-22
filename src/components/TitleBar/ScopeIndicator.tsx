import { useLayoutEffect, useRef } from 'react';

import { useMeshStore } from '../../stores/meshStore';
import { enterMesh } from '../../lib/navigation';
import { useUIStore } from '../../stores/uiStore';
import { type DerivedScope } from '../../lib/viewModes';
import { useScope } from '../../hooks/useScope';
import type { AgentNode } from '../../types/generated/AgentNode';
import type { Mesh } from '../../types/generated/Mesh';

interface IconProps {
  className?: string;
}

function Svg({ className, children }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

/** Lucide `check` — marks the picker's current Mesh. A glyph, not just the
 *  accent colour (colour is never the only signal). */
export function CheckGlyph({ className }: IconProps) {
  return (
    <Svg className={className}>
      <path d="M20 6 9 17l-5-5" />
    </Svg>
  );
}

function nodeCount(count: number): string {
  return `${count} ${count === 1 ? 'node' : 'nodes'}`;
}

export interface ScopeLabel {
  /** The scope half of the compact `ViewSelector` label (#2421), which names
   *  the View Mode itself, so this part omits it: a Mesh, a node, or
   *  "all meshes" plus the count — cross-Mesh scope stays explicit. */
  detail: string;
  /** The tooltip, which spells the long form while the label is collapsed. */
  tooltip: string;
}

/**
 * The one place the rendered label is decided. Every value it needs comes
 * from the derived scope; the two lookups it does itself are node/Mesh
 * *identity* (the soloed node's own name, its parent Mesh's name), not a
 * second scope derivation — `deriveScope` resolves names out of the same
 * loaded Mesh list for the same reason.
 */
function scopeLabel(scope: DerivedScope, soloNode: AgentNode | null, meshes: Mesh[]): ScopeLabel {
  // Single is checked before the Mesh-scoped branch on purpose: the canvas
  // shows ONE node in Single mode, so naming the grid's Mesh would name a
  // scope the user is not looking at.
  if (scope.viewMode === 'single') {
    if (soloNode === null) {
      return {
        detail: 'no agent node',
        tooltip: 'Single: no agent node to solo',
      };
    }
    // `focusedNodeMesh` only covers the focused node, and Single can solo a
    // fallback node when nothing is focused — so the parent Mesh is looked up
    // from the soloed node itself, which is honest in every case.
    const meshName = meshes.find(m => m.id === soloNode.mesh_id)?.name ?? null;
    return {
      detail: meshName === null ? soloNode.name : `${soloNode.name} · ${meshName}`,
      tooltip: meshName === null
        ? `Single: ${soloNode.name}`
        : `Single: ${soloNode.name} in ${meshName}`,
    };
  }

  if (scope.isMeshScoped) {
    // `mesh` is non-null whenever `isMeshScoped` is true. A null name is a
    // Mesh this surface has never seen (deleted mid-session, or still
    // loading) — show the id rather than invent a label.
    const mesh = scope.mesh!;
    const name = mesh.name ?? `Mesh #${mesh.id}`;
    return {
      detail: name,
      tooltip: scope.viewMode === 'chat'
        ? `Channel in ${name}. Choose another Mesh here.`
        : `Mesh scope: ${name} — ${nodeCount(scope.visibleNodeCount)} in this Mesh. Choose another Mesh here.`,
    };
  }

  if (scope.gridMode === 'mesh') {
    // Mesh Grid with no Mesh selected. Since #2071 that is a real state with
    // its own empty state, not a gap to paper over — and #2076 owns what
    // entering it from the switcher should do.
    return {
      detail: 'no mesh selected',
      tooltip: scope.viewMode === 'chat'
        ? 'Choose a Mesh to open its chat'
        : 'Mesh Grid with no Mesh selected — choose one here',
    };
  }

  const count = nodeCount(scope.visibleNodeCount);
  switch (scope.gridMode) {
    case 'all':
      return {
        detail: `all meshes · ${count}`,
        tooltip: `All Nodes across every Mesh — ${count}`,
      };
    case 'pinned':
      return {
        detail: `all meshes · ${count}`,
        tooltip: `Pinned across every Mesh — ${count}`,
      };
  }
}

export function useScopeLabel(): ScopeLabel & { meshes: Mesh[]; selectedMeshId: number | null } {
  const scope = useScope({ meshNames: true });
  const meshes = useMeshStore(s => s.meshes);
  return { ...scopeLabel(scope, scope.currentNode, meshes), meshes, selectedMeshId: scope.selectedMeshId };
}

/** Lucide `chevron-down` — marks a trigger as a dropdown, so the scope
 *  control cannot read as one more View Mode segment (#2421). */
export function ChevronGlyph({ className }: IconProps) {
  return (
    <Svg className={className}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  );
}

/**
 * The Mesh rows both pickers render. Choosing a row is `enterMesh` and
 * nothing else (see "The picker" above); the caller closes its own panel.
 */
export function MeshPickerRows({ meshes, selectedMeshId, onPicked }: {
  meshes: Mesh[];
  selectedMeshId: number | null;
  onPicked: () => void;
}) {
  if (meshes.length === 0) {
    return <p className="px-2 py-2 text-micro text-text-muted">No meshes yet</p>;
  }
  return (
    <>
      {meshes.map((mesh) => {
        const current = mesh.id === selectedMeshId;
        return (
          <button
            key={mesh.id}
            type="button"
            onClick={() => {
              enterMesh(mesh.id);
              onPicked();
            }}
            data-testid={`scope-picker-mesh-${mesh.id}`}
            aria-current={current ? 'true' : undefined}
            className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-meta transition-colors hover:bg-bg-overlay ${
              current ? 'text-accent-cyan' : 'text-text-primary'
            }`}
          >
            <CheckGlyph className={`h-4 w-4 shrink-0 ${current ? '' : 'invisible'}`} />
            <span className="min-w-0 truncate font-medium">{mesh.name}</span>
          </button>
        );
      })}
    </>
  );
}

/**
 * Open a Mesh picker on every Mesh Grid request (#2076) made while it is
 * mounted. The request is a monotonically increasing counter
 * (`openScopePickerRequest`) the Mesh Grid segment bumps, read through the
 * store like everything else here. Only a change AFTER mount opens the panel:
 * the title bar mounts a different picker per width tier (#2421), so one can
 * mount long after the last request was answered, and a cold start must not
 * pop a panel nobody asked for either. `useLayoutEffect` so the panel mounts
 * before paint — the search-focus request in `GridControls` has the same
 * timing — and the picker's own focus move lands in that commit.
 */
export function useOpenOnPickerRequest(open: (value: true) => void): void {
  const request = useUIStore(s => s.openScopePickerRequest);
  const answered = useRef(request);
  useLayoutEffect(() => {
    if (request === answered.current) return;
    answered.current = request;
    open(true);
  }, [request, open]);
}
