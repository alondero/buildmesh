import { searchItems, type FieldWeight, type IndexedField, type IndexedItem } from '../lib/omnibar/fuzzySearch';
import type { AgentNode, Mesh } from './api';
import type { GitHubIssue } from '../types/generated/GitHubIssue';
import type { GitHubPullRequest } from '../types/generated/GitHubPullRequest';

export type JumpCategory = 'mesh' | 'issue' | 'pull' | 'node';

export type JumpIndexInput = {
  meshes: readonly Mesh[];
  nodes: readonly AgentNode[];
  issues: readonly { meshId: number; items: readonly GitHubIssue[] }[];
  pullRequests: readonly { meshId: number; items: readonly GitHubPullRequest[] }[];
};

function field(text: string, weight: FieldWeight): IndexedField {
  return { text, foldedText: text.toLowerCase(), weight };
}

export function buildJumpIndex(input: JumpIndexInput): IndexedItem[] {
  const meshNameById = new Map(input.meshes.map((mesh) => [mesh.id, mesh.name]));
  const items: IndexedItem[] = [];

  for (const mesh of input.meshes) {
    items.push({
      id: `mesh:${mesh.id}`,
      category: 'mesh',
      label: mesh.name,
      subtitle: mesh.path,
      icon: 'mesh',
      fields: [
        field(mesh.name, 'primary'),
        field(mesh.path, 'secondary'),
        field(mesh.base_ref ?? '', 'secondary'),
      ],
    });
  }

  for (const node of input.nodes) {
    if (node.status === 'archived') continue;
    const meshName = meshNameById.get(node.mesh_id) ?? '';
    items.push({
      id: `node:${node.id}`,
      category: 'node',
      label: node.name,
      subtitle: [meshName, node.branch].filter(Boolean).join(' · '),
      icon: 'node',
      fields: [
        field(node.name, 'primary'),
        field(node.branch ?? '', 'secondary'),
        field(node.provider, 'secondary'),
        field(meshName, 'secondary'),
      ],
    });
  }

  for (const { meshId, items: issues } of input.issues) {
    const meshName = meshNameById.get(meshId) ?? '';
    for (const issue of issues) {
      items.push({
        id: `issue:${meshId}:${issue.number}`,
        category: 'issue',
        label: `#${issue.number} ${issue.title}`,
        subtitle: meshName,
        icon: 'issue',
        fields: [
          field(issue.title, 'primary'),
          field(`#${issue.number}`, 'secondary'),
          field(String(issue.number), 'secondary'),
          field(issue.labels.join(' '), 'secondary'),
          field(meshName, 'secondary'),
        ],
      });
    }
  }

  for (const { meshId, items: pulls } of input.pullRequests) {
    const meshName = meshNameById.get(meshId) ?? '';
    for (const pull of pulls) {
      items.push({
        id: `pull:${meshId}:${pull.number}`,
        category: 'pull',
        label: `#${pull.number} ${pull.title}`,
        subtitle: meshName,
        icon: 'pull',
        fields: [
          field(pull.title, 'primary'),
          field(`#${pull.number}`, 'secondary'),
          field(String(pull.number), 'secondary'),
          field(pull.head_ref, 'secondary'),
          field(meshName, 'secondary'),
        ],
      });
    }
  }

  return items;
}

export function searchJump(index: readonly IndexedItem[], query: string, limit = 40): IndexedItem[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  return searchItems(index, trimmed, { limit }).map((result) => result.item);
}

export function parseJumpId(id: string):
  | { kind: 'mesh'; meshId: number }
  | { kind: 'node'; nodeId: number }
  | { kind: 'issue'; meshId: number; number: number }
  | { kind: 'pull'; meshId: number; number: number }
  | null {
  const parts = id.split(':');
  const toNumber = (value: string | undefined) => {
    if (value === undefined) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  };
  if (parts[0] === 'mesh') {
    const meshId = toNumber(parts[1]);
    return meshId === null ? null : { kind: 'mesh', meshId };
  }
  if (parts[0] === 'node') {
    const nodeId = toNumber(parts[1]);
    return nodeId === null ? null : { kind: 'node', nodeId };
  }
  if (parts[0] === 'issue' || parts[0] === 'pull') {
    const meshId = toNumber(parts[1]);
    const number = toNumber(parts[2]);
    if (meshId === null || number === null) return null;
    return { kind: parts[0], meshId, number };
  }
  return null;
}
