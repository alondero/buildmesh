import type { MeshOverlapReport } from '../types/generated/MeshOverlapReport';
import type { NodeOverlapStatus } from '../types/generated/NodeOverlapStatus';
import type { OverlapFile } from '../types/generated/OverlapFile';
import type { OverlapPair } from '../types/generated/OverlapPair';

export function isMeshOverlapReport(value: unknown): value is MeshOverlapReport {
  if (value === null || typeof value !== 'object') return false;
  const report = value as Partial<MeshOverlapReport>;
  return Array.isArray(report.nodes)
    && Array.isArray(report.files)
    && Array.isArray(report.pairs)
    && typeof report.base_ref === 'string';
}

export function nodeOverlapStatus(
  report: MeshOverlapReport | null,
  nodeId: number,
): NodeOverlapStatus | null {
  return report?.nodes.find(node => node.node_id === nodeId) ?? null;
}

export function nodeOverlapMarker(
  report: MeshOverlapReport | null,
  nodeId: number,
  nodeStatus: string,
): string | null {
  const status = nodeOverlapStatus(report, nodeId);
  if (!report || !status) return null;
  const readyToLand = nodeStatus === 'ready' || nodeStatus === 'completed';
  if (status.conflicts_with_base && readyToLand) {
    return `Conflicts with ${report.base_ref}`;
  }
  return null;
}

export function nodeNamesById(report: MeshOverlapReport): Map<number, string> {
  return new Map(report.nodes.map(node => [node.node_id, node.node_name]));
}

export function fileNodeNames(
  report: MeshOverlapReport,
  file: OverlapFile,
): string[] {
  const names = nodeNamesById(report);
  return file.node_ids.map(id => names.get(id) ?? `agent ${id}`);
}

export function pairNodeNames(
  report: MeshOverlapReport,
  pair: OverlapPair,
): [string, string] {
  const names = nodeNamesById(report);
  return [
    names.get(pair.node_a_id) ?? `agent ${pair.node_a_id}`,
    names.get(pair.node_b_id) ?? `agent ${pair.node_b_id}`,
  ];
}

export function nodeStatusLabel(status: NodeOverlapStatus): string {
  if (status.error) return `Unavailable: ${status.error}`;
  if (status.changed_files === 0) return 'No changed files';
  if (status.window_truncated) {
    return `Showing first ${status.listed_files} of ${status.changed_files} changed files`;
  }
  return `${status.changed_files} changed ${status.changed_files === 1 ? 'file' : 'files'}`;
}
