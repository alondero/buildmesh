import { useMemo } from 'react';
import { useMeshStore } from '../stores/meshStore';
import { useAgentNodeStore, useAllAgentNodes } from '../stores/agentNodeStore';
import { useUIStore } from '../stores/uiStore';
import {
  deriveScope,
  resolveSingleNode,
  type DerivedScope,
  type FilterControls,
  type ScopeInput,
} from '../lib/viewModes';
import type { Mesh } from '../types/generated/Mesh';
import type { AgentNode } from '../types/generated/AgentNode';

const NO_MESH_NAMES: readonly Mesh[] = [];

export interface Scope extends DerivedScope {
  scopeMeshId: number | null;
  scopedNodes: readonly AgentNode[];
  currentNodeId: number | null;
  currentNode: AgentNode | null;
  selectedMeshId: number | null;
  activeNodeId: number | null;
}

export interface ScopeReadOptions {
  meshNames?: boolean;
}

function assembleScope(input: ScopeInput): Scope {
  const derived = deriveScope(input);
  const currentNode = input.viewMode === 'single'
    ? resolveSingleNode(
      input.agentNodes,
      input.activeNodeId,
      input.lastNonSingleMode,
      input.selectedMeshId,
      input.controls,
    )
    : null;
  return {
    ...derived,
    scopeMeshId: derived.mesh?.id ?? null,
    scopedNodes: derived.visibleNodes,
    currentNode,
    currentNodeId: currentNode?.id ?? null,
    selectedMeshId: input.selectedMeshId,
    activeNodeId: input.activeNodeId,
  };
}

function controlsFrom(ui: {
  gridSearchQuery: string;
  gridProviderFilter: FilterControls['gridProviderFilter'];
  gridStatusFilter: FilterControls['gridStatusFilter'];
}): FilterControls {
  return {
    gridSearchQuery: ui.gridSearchQuery,
    gridProviderFilter: ui.gridProviderFilter,
    gridStatusFilter: ui.gridStatusFilter,
  };
}

export function readScope(options?: ScopeReadOptions): Scope {
  const ui = useUIStore.getState();
  const mesh = useMeshStore.getState();
  const nodes = useAgentNodeStore.getState();
  return assembleScope({
    viewMode: ui.viewMode,
    lastNonSingleMode: ui.lastNonSingleMode,
    agentNodes: nodes.getAgentNodes(),
    selectedMeshId: mesh.selectedMeshId,
    activeNodeId: nodes.activeNodeId,
    meshes: options?.meshNames ? mesh.meshes : undefined,
    controls: controlsFrom(ui),
  });
}

export function useScope(options?: ScopeReadOptions): Scope {
  const meshNames = options?.meshNames ?? false;
  const selectedMeshId = useMeshStore((s) => s.selectedMeshId);
  const meshes = useMeshStore((s) => (meshNames ? s.meshes : NO_MESH_NAMES));
  const activeNodeId = useAgentNodeStore((s) => s.activeNodeId);
  const agentNodes = useAllAgentNodes();
  const viewMode = useUIStore((s) => s.viewMode);
  const lastNonSingleMode = useUIStore((s) => s.lastNonSingleMode);
  const gridSearchQuery = useUIStore((s) => s.gridSearchQuery);
  const gridProviderFilter = useUIStore((s) => s.gridProviderFilter);
  const gridStatusFilter = useUIStore((s) => s.gridStatusFilter);

  return useMemo(
    () => assembleScope({
      viewMode,
      lastNonSingleMode,
      agentNodes,
      selectedMeshId,
      activeNodeId,
      meshes: meshNames ? meshes : undefined,
      controls: { gridSearchQuery, gridProviderFilter, gridStatusFilter },
    }),
    [
      viewMode,
      lastNonSingleMode,
      agentNodes,
      selectedMeshId,
      activeNodeId,
      meshNames,
      meshes,
      gridSearchQuery,
      gridProviderFilter,
      gridStatusFilter,
    ],
  );
}

export function diffLensDiverged(
  scope: Pick<Scope, 'activeNodeId' | 'selectedMeshId'>,
  captured: { nodeId: number | null; meshId: number },
): boolean {
  const nodeChanged = captured.nodeId !== null && scope.activeNodeId !== captured.nodeId;
  const meshChanged = scope.selectedMeshId !== null && scope.selectedMeshId !== captured.meshId;
  return nodeChanged || meshChanged;
}

export function selectedActivityMember(
  members: readonly { id: number }[],
  activeNodeId: number | null,
  selectionNodeId: number | null | undefined,
  rootId: number,
): number {
  return members.find((member) => member.id === activeNodeId)?.id
    ?? members.find((member) => member.id === selectionNodeId)?.id
    ?? rootId;
}
