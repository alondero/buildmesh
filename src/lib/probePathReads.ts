import { getGitStatus, getMeshOverlapReport, nodeChangedFiles } from './tauri/git';
import { getNodeRunRecord } from './tauri/agentNode';
import type { ProbeLoadContext } from './probeResource';

// These reads are shared with path-invalidated clients. They must not import
// tab bodies: sidebar/file-tree consumers use the same cache before Probe opens.
export async function readProjectFiles({ activePath }: ProbeLoadContext) {
  return activePath ? getGitStatus(activePath) : null;
}

export async function readAgentChanges({ nodeId }: ProbeLoadContext) {
  return nodeId == null ? null : nodeChangedFiles(nodeId);
}

export async function readAgentRunRecord({ nodeId }: ProbeLoadContext) {
  return nodeId == null ? null : getNodeRunRecord(nodeId);
}

export async function readMeshOverlap({ meshId }: ProbeLoadContext) {
  return meshId == null ? null : getMeshOverlapReport(meshId);
}
