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
): string | null {
  const status = nodeOverlapStatus(report, nodeId);
  if (!report || !status) return null;
  const reasons: string[] = [];
  if (status.overlaps) {
    const files = report.files.filter(file => file.node_ids.includes(nodeId));
    const peers = new Set<number>();
    for (const file of files) {
      for (const id of file.node_ids) {
        if (id !== nodeId) peers.add(id);
      }
    }
    const peerNames = [...peers]
      .map(id => report.nodes.find(node => node.node_id === id)?.node_name ?? `agent ${id}`)
      .sort();
    const count = files.length;
    reasons.push(
      `Overlaps with ${peerNames.join(', ')} on ${count} ${count === 1 ? 'file' : 'files'}`,
    );
  }
  if (status.stale_base) {
    const commits = status.base_commits_behind;
    reasons.push(
      `Stale base: ${commits} ${commits === 1 ? 'commit' : 'commits'} behind ${report.base_ref}`,
    );
  }
  if (status.conflicts_with_base) {
    reasons.push(`Conflicts with ${report.base_ref}`);
  }
  return reasons.length > 0 ? reasons.join('; ') : null;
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
