import { useMemo } from 'react';
import { useMeshStore } from '../stores/meshStore';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useUIStore } from '../stores/uiStore';
import { selectionMeshId } from '../lib/viewModes';
import {
  resolveProbeContext,
  type ProbeContext,
  type ProbeContextMesh,
  type ProbeContextNode,
} from '../lib/probeContext';

export type {
  ProbeBaseline,
  ProbeContext,
  ProbeContextMesh,
  ProbeContextMode,
  ProbeContextNode,
  ProbeLens,
  ProbeSubject,
  ProbeTabDefinition,
} from '../lib/probeContext';
export {
  PROBE_TAB_DEFINITIONS,
  PROBE_TAB_ORDER,
  formatProbeSubject,
  resolveProbeContext,
} from '../lib/probeContext';

export function useProbeContext(): ProbeContext {
  const selectedMeshId = useMeshStore((s) => s.selectedMeshId);
  const activeNodeId = useAgentNodeStore((s) => s.activeNodeId);
  const activeNode = useAgentNodeStore((s) =>
    s.activeNodeId === null ? null : (s.nodesById[s.activeNodeId] ?? null));
  const viewMode = useUIStore((s) => s.viewMode);
  const probeTab = useUIStore((s) => s.probeTab);

  const targetMeshId = selectionMeshId(viewMode, selectedMeshId, activeNode?.mesh_id ?? null);
  const targetMesh = useMeshStore((s) => (targetMeshId === null ? undefined : s.meshesById.get(targetMeshId)));
  const nodeMeshId = activeNode?.mesh_id ?? null;
  const nodeMesh = useMeshStore((s) => (nodeMeshId === null ? undefined : s.meshesById.get(nodeMeshId)));

  const meshesById = useMemo(() => {
    const meshes = new Map<number, ProbeContextMesh>();
    if (targetMesh) meshes.set(targetMesh.id, targetMesh);
    if (nodeMesh) meshes.set(nodeMesh.id, nodeMesh);
    return meshes;
  }, [targetMesh, nodeMesh]);

  const nodesById = useMemo(() => {
    const nodes: Record<number, ProbeContextNode | undefined> = {};
    if (activeNode) nodes[activeNode.id] = activeNode;
    return nodes;
  }, [activeNode]);

  return useMemo(
    () => resolveProbeContext({
      tab: probeTab,
      selectedMeshId,
      meshesById,
      activeNodeId,
      nodesById,
      viewMode,
    }),
    [
      selectedMeshId,
      meshesById,
      activeNodeId,
      nodesById,
      viewMode,
      probeTab,
    ],
  );
}
