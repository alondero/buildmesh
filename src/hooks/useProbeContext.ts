import { useMemo } from 'react';
import { useMeshStore } from '../stores/meshStore';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useUIStore } from '../stores/uiStore';
import {
  resolveProbeContext,
  type ProbeContext,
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
  const meshesById = useMeshStore((s) => s.meshesById);
  const activeNodeId = useAgentNodeStore((s) => s.activeNodeId);
  const nodesById = useAgentNodeStore((s) => s.nodesById);
  const viewMode = useUIStore((s) => s.viewMode);
  const probeTab = useUIStore((s) => s.probeTab);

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
