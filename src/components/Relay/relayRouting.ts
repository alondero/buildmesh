import type { RelayTarget } from '../../types/generated/RelayTarget';

export interface RoutingMesh {
  id: number;
  name: string;
}

export interface RoutingNode {
  id: number;
  meshId: number;
  name: string;
}

export interface RoutingWorld {
  meshes: RoutingMesh[];
  nodes: RoutingNode[];
}

export type RelayCommand =
  | { name: 'open'; meshId: number; nodeId?: number }
  | { name: 'channel'; meshId: number }
  | { name: 'spawn'; meshId: number; prompt?: string }
  | { name: 'workspace' }
  | { name: 'help' };

export type ComposerRoute =
  | { kind: 'empty' }
  | { kind: 'companion'; body: string; meshId?: number; meshName?: string; targets: RelayTarget[] }
  | { kind: 'nodes'; body: string; labels: string[]; targets: RelayTarget[] }
  | { kind: 'command'; command: RelayCommand }
  | { kind: 'error'; message: string };

export const RELAY_COMMANDS: { usage: string; does: string }[] = [
  { usage: '/open @mesh or /open @mesh/node', does: 'Open that Mesh or node in Workspace' },
  { usage: '/channel @mesh', does: "Open that Mesh's Channel" },
  { usage: '/spawn @mesh [first prompt]', does: 'Start a new node in that Mesh' },
  { usage: '/workspace', does: 'Switch to Workspace' },
  { usage: '/help', does: 'List these commands' },
];

export const MAX_DIRECT_TARGETS = 32;

interface Mention {
  start: number;
  end: number;
  mesh: RoutingMesh;
  node?: RoutingNode;
}

type Scan = { mentions: Mention[]; unknown?: string };

const boundary = (char: string | undefined) => char === undefined || /[\s,.;:!?)]/.test(char);

function longestFirst<T extends { name: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => b.name.length - a.name.length);
}

function matchAt<T extends { name: string }>(text: string, at: number, items: T[], after: (char: string | undefined) => boolean): T | undefined {
  const rest = text.slice(at).toLowerCase();
  return longestFirst(items).find(item =>
    item.name !== '' && rest.startsWith(item.name.toLowerCase()) && after(text[at + item.name.length]));
}

function scan(text: string, world: RoutingWorld): Scan {
  const mentions: Mention[] = [];
  for (let at = 0; at < text.length; at += 1) {
    if (text[at] !== '@') continue;
    if (at > 0 && !/\s/.test(text[at - 1])) continue;
    const mesh = matchAt(text, at + 1, world.meshes, char => char === '/' || boundary(char));
    if (!mesh) {
      const word = text.slice(at).split(/\s/)[0];
      return { mentions, unknown: word };
    }
    const afterMesh = at + 1 + mesh.name.length;
    if (text[afterMesh] !== '/') {
      mentions.push({ start: at, end: afterMesh, mesh });
      at = afterMesh - 1;
      continue;
    }
    const node = matchAt(text, afterMesh + 1, world.nodes.filter(n => n.meshId === mesh.id), boundary);
    if (!node) {
      const word = text.slice(at).split(/\s/)[0];
      return { mentions, unknown: word };
    }
    const end = afterMesh + 1 + node.name.length;
    mentions.push({ start: at, end, mesh, node });
    at = end - 1;
  }
  return { mentions };
}

function withoutMentions(text: string, mentions: Mention[]): string {
  let body = '';
  let from = 0;
  for (const mention of mentions) {
    body += text.slice(from, mention.start);
    from = mention.end;
  }
  body += text.slice(from);
  return body.replace(/\\@/g, '@').replace(/[ \t]{2,}/g, ' ').replace(/^[ \t,]+|[ \t]+$/gm, '').trim();
}

const unknownMessage = (word: string) =>
  `No Mesh or node matches ${word}. Pick one from the list, or write \\@ to send a plain @.`;

function command(text: string, world: RoutingWorld): ComposerRoute {
  const [word, ...restWords] = text.slice(1).split(/\s+/);
  const rest = restWords.join(' ');
  const name = word.toLowerCase();
  if (name === 'help') return { kind: 'command', command: { name: 'help' } };
  if (name === 'workspace') return { kind: 'command', command: { name: 'workspace' } };
  if (name !== 'open' && name !== 'channel' && name !== 'spawn') {
    return { kind: 'error', message: `/${word} is not a Relay command. Type /help to list them.` };
  }
  const { mentions, unknown } = scan(rest, world);
  if (unknown) return { kind: 'error', message: unknownMessage(unknown) };
  if (mentions.length !== 1) {
    return { kind: 'error', message: `/${name} needs exactly one target, for example /${name} @${world.meshes[0]?.name ?? 'mesh'}.` };
  }
  const [target] = mentions;
  if (name === 'open') {
    return { kind: 'command', command: { name: 'open', meshId: target.mesh.id, ...(target.node ? { nodeId: target.node.id } : {}) } };
  }
  if (target.node) {
    return { kind: 'error', message: `/${name} takes a Mesh, for example /${name} @${target.mesh.name}.` };
  }
  if (name === 'channel') return { kind: 'command', command: { name: 'channel', meshId: target.mesh.id } };
  const prompt = withoutMentions(rest, mentions);
  return { kind: 'command', command: { name: 'spawn', meshId: target.mesh.id, ...(prompt ? { prompt } : {}) } };
}

export function routeComposer(text: string, world: RoutingWorld): ComposerRoute {
  const trimmed = text.trim();
  if (trimmed === '') return { kind: 'empty' };
  if (trimmed.startsWith('/')) return command(trimmed, world);
  const { mentions, unknown } = scan(text, world);
  if (unknown) return { kind: 'error', message: unknownMessage(unknown) };
  const body = withoutMentions(text, mentions);
  if (body === '') return { kind: 'error', message: 'Write a message after the mention.' };
  const nodeMentions = mentions.filter(m => m.node);
  const meshMentions = mentions.filter(m => !m.node);
  if (nodeMentions.length > 0 && meshMentions.length > 0) {
    return { kind: 'error', message: 'Address nodes (@mesh/node) or one Mesh (@mesh) in a message, not both.' };
  }
  if (nodeMentions.length > 0) {
    const seen = new Set<number>();
    const unique = nodeMentions.filter(m => !seen.has(m.node!.id) && seen.add(m.node!.id));
    if (unique.length > MAX_DIRECT_TARGETS) {
      return { kind: 'error', message: `A direct message reaches at most ${MAX_DIRECT_TARGETS} nodes. Ask Companion to message a larger group.` };
    }
    return {
      kind: 'nodes',
      body,
      labels: unique.map(m => `${m.mesh.name} / ${m.node!.name}`),
      targets: unique.map(m => ({ kind: 'node' as const, meshId: m.mesh.id, nodeId: m.node!.id })),
    };
  }
  const meshIds = [...new Set(meshMentions.map(m => m.mesh.id))];
  if (meshIds.length > 1) {
    return { kind: 'error', message: 'Companion works in one Mesh at a time when you name one. Send without a mention to ask across every Mesh.' };
  }
  if (meshIds.length === 1) {
    const mesh = meshMentions[0].mesh;
    return { kind: 'companion', body, meshId: mesh.id, meshName: mesh.name, targets: [{ kind: 'mesh', meshId: mesh.id }] };
  }
  return { kind: 'companion', body, targets: [] };
}

export interface MentionOption {
  key: string;
  label: string;
  insert: string;
  meshId: number;
  nodeId?: number;
}

export function mentionOptions(query: string, world: RoutingWorld, limit = 8): MentionOption[] {
  const q = query.toLowerCase();
  const slash = q.indexOf('/');
  const ranked: { option: MentionOption; rank: number; order: number }[] = [];
  const rankOf = (name: string, needle: string) => {
    const lower = name.toLowerCase();
    if (needle === '') return 1;
    if (lower.startsWith(needle)) return 0;
    return lower.includes(needle) ? 2 : -1;
  };
  let order = 0;
  if (slash === -1) {
    for (const mesh of world.meshes) {
      const rank = rankOf(mesh.name, q);
      if (rank >= 0) ranked.push({ option: { key: `mesh/${mesh.id}`, label: mesh.name, insert: `@${mesh.name}`, meshId: mesh.id }, rank, order: order++ });
    }
  }
  const meshQuery = slash === -1 ? '' : q.slice(0, slash);
  const nodeQuery = slash === -1 ? q : q.slice(slash + 1);
  for (const node of world.nodes) {
    const mesh = world.meshes.find(m => m.id === node.meshId);
    if (!mesh) continue;
    if (slash !== -1 && !mesh.name.toLowerCase().startsWith(meshQuery)) continue;
    const rank = rankOf(node.name, nodeQuery);
    if (rank < 0 || (slash === -1 && q === '')) continue;
    ranked.push({
      option: { key: `node/${node.id}`, label: `${mesh.name} / ${node.name}`, insert: `@${mesh.name}/${node.name}`, meshId: mesh.id, nodeId: node.id },
      rank: slash === -1 ? rank + 3 : rank,
      order: order++,
    });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return ranked.slice(0, limit).map(entry => entry.option);
}

export function addressNode(draft: string, nodeId: number, world: RoutingWorld): string | undefined {
  const node = world.nodes.find(n => n.id === nodeId);
  const mesh = world.meshes.find(m => m.id === node?.meshId);
  if (!node || !mesh) return undefined;
  const tag = `@${mesh.name}/${node.name}`;
  const [resolved] = scan(tag, world).mentions;
  if (resolved?.node?.id !== nodeId || resolved.end !== tag.length) return undefined;
  const { mentions } = scan(draft, world);
  if (mentions.some(m => m.node?.id === nodeId)) return draft;
  const leading: string[] = [];
  let from = 0;
  for (const mention of mentions) {
    if (!/^[\s,]*$/.test(draft.slice(from, mention.start))) break;
    if (mention.node) leading.push(draft.slice(mention.start, mention.end));
    from = mention.end;
  }
  return `${[...leading, tag].join(' ')} ${draft.slice(from).replace(/^[\s,]+/, '')}`;
}

export function escapeDraft(text: string): string {
  return text.replace(/(^|\s)@/g, '$1\\@');
}
