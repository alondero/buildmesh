import { create } from 'zustand';
import { getNodeStatusConfig } from '../lib/status';
import { useAgentNodeStore, type AgentNode } from './agentNodeStore';
import { useMeshStore } from './meshStore';
import { useCompanionStore } from './companionStore';
import type { CompanionTask } from '../types/generated/CompanionTask';
import type { OpenPr } from '../lib/tauri/github';

export interface RoomMessage {
  id: string;
  author: string;
  kind: 'node' | 'user' | 'assistant';
  text: string;
  at: number;
  nodeId?: number;
  recipient?: string;
  recipientNodeId?: number;
  receipt?: string;
}

type Room = { messages: RoomMessage[]; storageError?: string };
const emptyRoom: Room = { messages: [] };
const storageKey = (meshId: number) => `buildmesh.mesh-chat.v1.${meshId}`;
const nodeNamesKey = 'buildmesh.mesh-chat.names.v1';

function readNodeNames(): Record<number, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(nodeNamesKey) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const names: Record<number, string> = {};
    for (const [id, name] of Object.entries(parsed)) {
      const nodeId = Number(id);
      if (Number.isInteger(nodeId) && typeof name === 'string') names[nodeId] = name;
    }
    return names;
  } catch {
    return {};
  }
}

function persistNodeNames(nodeNames: Record<number, string>) {
  try {
    localStorage.setItem(nodeNamesKey, JSON.stringify(nodeNames));
  } catch {
    return;
  }
}

function readRoom(meshId: number): Room {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(meshId)) ?? '[]');
    if (!Array.isArray(saved)) throw new Error();
    return { messages: saved.filter(m => m && typeof m.id === 'string' && typeof m.author === 'string' &&
      typeof m.text === 'string' && Number.isFinite(m.at) && ['node', 'assistant', 'user'].includes(m.kind)) };
  } catch {
    return { messages: [], storageError: 'Saved chat history could not be read.' };
  }
}

export const useMeshRooms = create<{
  rooms: Record<number, Room>;
  nodeNames: Record<number, string>;
}>(() => ({ rooms: {}, nodeNames: readNodeNames() }));

const emptyComposer = { draft: '', sending: false, error: '' };
type Composer = typeof emptyComposer;
const useComposers = create<{ byMesh: Record<number, Composer> }>(() => ({ byMesh: {} }));
export const useComposer = (meshId: number) => useComposers(s => s.byMesh[meshId] ?? emptyComposer);
export function updateComposer(meshId: number, patch: Partial<Composer>) {
  useComposers.setState(s => ({ byMesh: { ...s.byMesh, [meshId]: { ...emptyComposer, ...s.byMesh[meshId], ...patch } } }));
}

export function loadRoom(meshId: number) {
  if (!useMeshRooms.getState().rooms[meshId]) {
    const room = readRoom(meshId);
    useMeshRooms.setState(s => ({ rooms: { ...s.rooms, [meshId]: room } }));
  }
}
export function useRoom(meshId: number) {
  return useMeshRooms(s => s.rooms[meshId] ?? emptyRoom);
}

export function postMessage(meshId: number, message: RoomMessage) {
  const room = useMeshRooms.getState().rooms[meshId] ?? readRoom(meshId);
  if (room.messages.some(m => m.id === message.id)) return;
  const messages = [...room.messages, message].sort((a, b) => a.at - b.at).slice(-300);
  let storageError: string | undefined;
  try {
    localStorage.setItem(storageKey(meshId), JSON.stringify(messages));
  } catch {
    storageError = 'Chat history could not be saved on this device.';
  }
  useMeshRooms.setState(s => ({ rooms: { ...s.rooms, [meshId]: { messages, storageError } } }));
}

/**
 * Announce a pull request opened by one of a mesh's Agent Nodes in its room.
 *
 * The message id is keyed by node + PR number, so the slow poll that finds
 * the same PR again does nothing, a remount does not repeat the line, and
 * the next PR on the same node is still reported. The wording stays true
 * when the room is opened after the PR was created: the line reports that
 * the PR is open, not that this poll watched it happen.
 */
export function reportPullRequest(node: AgentNode, pr: OpenPr): void {
  postMessage(node.mesh_id, {
    id: `pr/${node.id}/${pr.number}`,
    at: Date.now(),
    author: node.name,
    nodeId: node.id,
    kind: 'node',
    text: `Pull request #${pr.number} is open${pr.draft ? ' (draft)' : ''}: ${pr.title} — ${pr.url}`,
  });
}

function reportNode(node: AgentNode, previous?: AgentNode) {
  const event = node.lifecycle?.status === node.status ? node.lifecycle : undefined;
  const previousEvent = previous?.lifecycle;
  if (previous?.status === node.status && (!event || previousEvent?.timestamp === event.timestamp)) return;
  const body = event?.semantic_turn?.description || event?.message || getNodeStatusConfig(node).label;
  const choices = event?.request?.choices;
  const text = choices?.length ? [body, ...choices.map(choice => `- ${choice}`)].join('\n') : body;
  const room = useMeshRooms.getState().rooms[node.mesh_id] ?? readRoom(node.mesh_id);
  const latest = [...room.messages].reverse().find(m => m.nodeId === node.id && m.id.startsWith('status/'));
  if (!event && latest?.id.endsWith(`/${node.status}`)) return;
  const at = event ? Date.parse(event.timestamp) : Date.now();
  postMessage(node.mesh_id, { id: `status/${node.id}/${event?.timestamp ?? crypto.randomUUID()}/${node.status}`,
    at: Number.isFinite(at) ? at : Date.now(), author: node.name, nodeId: node.id, kind: 'node', text });
}

function reportCompanion(task: CompanionTask | null) {
  if (task?.mesh_id == null) return;
  const at = Date.now();
  postMessage(task.mesh_id, { id: `prompt/${task.id}`, at, kind: 'user', author: 'You', recipient: 'Companion', text: task.prompt });
  const text = task.response || task.error || (task.status === 'cancelled' ? 'Task cancelled.' : task.confirmation);
  if (text) postMessage(task.mesh_id, { id: `companion/${task.id}/${task.revision}`, at, author: 'Companion', kind: 'assistant', text });
}

function noteNodeName(node: AgentNode) {
  if (useMeshRooms.getState().nodeNames[node.id] === node.name) return;
  const nodeNames = { ...useMeshRooms.getState().nodeNames, [node.id]: node.name };
  useMeshRooms.setState({ nodeNames });
  persistNodeNames(nodeNames);
}

export function watchMeshRooms() {
  const watchNodes = (nodes: Record<number, AgentNode>, previous: Record<number, AgentNode>) => {
    if (nodes === previous) return;
    for (const node of Object.values(nodes)) {
      noteNodeName(node);
      if (previous[node.id] !== node) reportNode(node, previous[node.id]);
    }
  };
  watchNodes(useAgentNodeStore.getState().nodesById, {});
  reportCompanion(useCompanionStore.getState().task);
  const nodes = useAgentNodeStore.subscribe((s, p) => watchNodes(s.nodesById, p.nodesById));
  const tasks = useCompanionStore.subscribe((s, p) => {
    if (s.task !== p.task) reportCompanion(s.task);
  });
  const meshes = useMeshStore.subscribe((s, previous) => {
    if (s.meshes === previous.meshes) return;
    for (const mesh of previous.meshes) {
      if (s.meshesById.has(mesh.id)) continue;
      const { rooms } = useMeshRooms.getState();
      const nextRooms = { ...rooms };
      delete nextRooms[mesh.id];
      useMeshRooms.setState({ rooms: nextRooms });
      const drafts = { ...useComposers.getState().byMesh };
      delete drafts[mesh.id];
      useComposers.setState({ byMesh: drafts });
      try { localStorage.removeItem(storageKey(mesh.id)); } catch { continue; }
    }
  });
  return () => { nodes(); tasks(); meshes(); };
}
