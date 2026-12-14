import { useEffect } from 'react';
import { create } from 'zustand';
import { getNodeStatusConfig, nodeInputRequest } from '../lib/status';
import { useAgentNodeStore } from './agentNodeStore';
import { useMeshStore } from './meshStore';
import { useCompanionStore } from './companionStore';
import type { CompanionTask } from '../types/generated/CompanionTask';
import type { OpenPr } from '../lib/tauri/github';
import type { AgentNode } from '../types/generated/AgentNode';

export type RoomEvent = 'status' | 'question' | 'pr' | 'transcript' | 'circuit';

export interface RoomPullRequest {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'merged' | 'closed';
  draft?: boolean;
}

export interface RoomCircuitRun {
  runId: number;
  name: string;
  state: string;
}

export interface RoomMessage {
  id: string;
  author: string;
  kind: 'node' | 'user' | 'assistant' | 'system';
  text: string;
  at: number;
  nodeId?: number;
  recipient?: string;
  recipientNodeId?: number;
  receipt?: string;
  event?: RoomEvent;
  status?: string;
  choices?: string[];
  requestKey?: string;
  pr?: RoomPullRequest;
  circuit?: RoomCircuitRun;
}

export function messageEvent(message: Pick<RoomMessage, 'id' | 'event'>): RoomEvent | undefined {
  if (message.event) return message.event;
  if (message.id.startsWith('status/')) return message.id.endsWith('/awaiting_input') ? 'question' : 'status';
  if (message.id.startsWith('transcript/')) return 'transcript';
  if (message.id.startsWith('pr/') || message.id.startsWith('pr-merged/') || message.id.startsWith('pr-closed/')) return 'pr';
  if (message.id.startsWith('circuit/')) return 'circuit';
  return undefined;
}

type Room = { messages: RoomMessage[]; storageError?: string };
const emptyRoom: Room = { messages: [] };
const storageKey = (meshId: number) => `buildmesh.mesh-chat.v1.${meshId}`;
const nodeNamesKey = 'buildmesh.mesh-chat.names.v1';
const readAtKey = 'buildmesh.mesh-chat.read.v1';

function readNumberRecord(key: string): Record<number, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record: Record<number, number> = {};
    for (const [id, value] of Object.entries(parsed)) {
      const meshId = Number(id);
      if (Number.isInteger(meshId) && typeof value === 'number' && Number.isFinite(value)) record[meshId] = value;
    }
    return record;
  } catch {
    return {};
  }
}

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
      typeof m.text === 'string' && Number.isFinite(m.at) && ['node', 'assistant', 'user', 'system'].includes(m.kind)) };
  } catch {
    return { messages: [], storageError: 'Saved chat history could not be read.' };
  }
}

export const useMeshRooms = create<{
  rooms: Record<number, Room>;
  nodeNames: Record<number, string>;
  readAt: Record<number, number>;
  openPrs: Record<number, RoomPullRequest | null>;
}>(() => ({ rooms: {}, nodeNames: readNodeNames(), readAt: readNumberRecord(readAtKey), openPrs: {} }));

export function markRoomRead(meshId: number, at: number = Date.now()): void {
  const current = useMeshRooms.getState().readAt[meshId];
  if (current !== undefined && current >= at) return;
  const readAt = { ...useMeshRooms.getState().readAt, [meshId]: at };
  useMeshRooms.setState({ readAt });
  try {
    localStorage.setItem(readAtKey, JSON.stringify(readAt));
  } catch {
    return;
  }
}

export function isNewsworthy(message: RoomMessage): boolean {
  return message.kind !== 'user' && messageEvent(message) !== 'status';
}

export function unreadCount(messages: RoomMessage[], readAt: number | undefined): number {
  if (readAt === undefined) return 0;
  let count = 0;
  for (const message of messages) if (message.at > readAt && isNewsworthy(message)) count += 1;
  return count;
}

export function useUnreadCount(meshId: number): number {
  useEffect(() => { loadRoom(meshId); }, [meshId]);
  return useMeshRooms(s => unreadCount(s.rooms[meshId]?.messages ?? emptyRoom.messages, s.readAt[meshId]));
}

const emptyComposer = { draft: '', sending: false, error: '' };
type Composer = typeof emptyComposer;
const useComposers = create<{ byMesh: Record<number, Composer> }>(() => ({ byMesh: {} }));
export const useComposer = (meshId: number) => useComposers(s => s.byMesh[meshId] ?? emptyComposer);
export function updateComposer(meshId: number, patch: Partial<Composer>) {
  useComposers.setState(s => ({ byMesh: { ...s.byMesh, [meshId]: { ...emptyComposer, ...s.byMesh[meshId], ...patch } } }));
}

export function readComposer(meshId: number) {
  return useComposers.getState().byMesh[meshId] ?? emptyComposer;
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

export function postMessage(meshId: number, message: RoomMessage, options: { replace?: boolean; drop?: (id: string) => boolean } = {}) {
  const room = useMeshRooms.getState().rooms[meshId] ?? readRoom(meshId);
  const known = !options.replace && room.messages.some(m => m.id === message.id);
  const kept = room.messages.filter(m => (known || m.id !== message.id) && !options.drop?.(m.id));
  if (known && kept.length === room.messages.length) return;
  const messages = (known ? kept : [...kept, message]).sort((a, b) => a.at - b.at).slice(-300);
  let storageError: string | undefined;
  try {
    localStorage.setItem(storageKey(meshId), JSON.stringify(messages));
  } catch {
    storageError = 'Chat history could not be saved on this device.';
  }
  useMeshRooms.setState(s => ({ rooms: { ...s.rooms, [meshId]: { messages, storageError } } }));
}

export function reportPullRequest(node: AgentNode, pr: OpenPr): void {
  const summary: RoomPullRequest = { number: pr.number, url: pr.url, title: pr.title, state: 'open', draft: pr.draft };
  noteOpenPr(node.id, summary);
  const id = `pr/${node.id}/${pr.number}`;
  const room = useMeshRooms.getState().rooms[node.mesh_id] ?? readRoom(node.mesh_id);
  if (room.messages.some(m => m.id === `pr-merged/${pr.number}` || m.id === `pr-closed/${pr.number}`)) return;
  const existing = room.messages.find(m => m.id === id);
  if (existing?.pr && existing.pr.draft === pr.draft && existing.pr.title === pr.title) return;
  postMessage(node.mesh_id, {
    id,
    at: existing?.at ?? Date.now(),
    author: node.name,
    nodeId: node.id,
    kind: 'node',
    event: 'pr',
    pr: summary,
    text: `Pull request #${pr.number} is open${pr.draft ? ' (draft)' : ''}: ${pr.title} — ${pr.url}`,
  }, { replace: true });
}

export function noteOpenPr(nodeId: number, pr: RoomPullRequest | null): void {
  const current = useMeshRooms.getState().openPrs[nodeId];
  if (current === pr || (current && pr && current.number === pr.number && current.draft === pr.draft && current.title === pr.title)) return;
  if (current === null && pr === null) return;
  useMeshRooms.setState(s => ({ openPrs: { ...s.openPrs, [nodeId]: pr } }));
}

export interface ClosedPullRequest {
  number: number;
  url: string;
  title: string;
  author: string;
  mergedAt: string | null;
}

export function reportClosedPullRequest(meshId: number, pr: ClosedPullRequest, observedAt: number = Date.now()): void {
  const room = useMeshRooms.getState().rooms[meshId] ?? readRoom(meshId);
  const openCard = (id: string) => /^pr\/\d+\/\d+$/.test(id) && id.endsWith(`/${pr.number}`);
  const opened = room.messages.find(m => m.nodeId !== undefined && openCard(m.id));
  const merged = pr.mergedAt !== null;
  if (!merged && !opened) return;
  const mergedAt = merged ? Date.parse(pr.mergedAt as string) : Number.NaN;
  const state = merged ? 'merged' : 'closed';
  if (opened?.nodeId !== undefined && useMeshRooms.getState().openPrs[opened.nodeId]?.number === pr.number) noteOpenPr(opened.nodeId, null);
  postMessage(meshId, {
    id: `pr-${state}/${pr.number}`,
    at: Number.isFinite(mergedAt) ? mergedAt : observedAt,
    author: opened?.author ?? (pr.author || 'GitHub'),
    nodeId: opened?.nodeId,
    kind: opened ? 'node' : 'system',
    event: 'pr',
    pr: { number: pr.number, url: pr.url, title: pr.title, state },
    text: `Pull request #${pr.number} ${merged ? 'merged' : 'closed without merging'}: ${pr.title} — ${pr.url}`,
  }, { drop: openCard });
}

export function reportCircuitRun(meshId: number, run: RoomCircuitRun, at: number): void {
  const outcome = run.state === 'completed' ? 'completed' : run.state === 'failed' ? 'failed' : run.state;
  postMessage(meshId, {
    id: `circuit/${run.runId}/${run.state}`,
    at,
    author: 'Circuits',
    kind: 'system',
    event: 'circuit',
    circuit: run,
    text: `Circuit run #${run.runId} ${outcome}: ${run.name}`,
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
  const request = nodeInputRequest(node);
  postMessage(node.mesh_id, { id: `status/${node.id}/${event?.timestamp ?? crypto.randomUUID()}/${node.status}`,
    at: Number.isFinite(at) ? at : Date.now(), author: node.name, nodeId: node.id, kind: 'node', text,
    event: request ? 'question' : 'status', status: node.status,
    ...(request ? { requestKey: request.key, ...(request.choices.length ? { choices: request.choices } : {}) } : {}) });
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
      const readAt = { ...useMeshRooms.getState().readAt };
      delete readAt[mesh.id];
      useMeshRooms.setState({ readAt });
      try {
        localStorage.removeItem(storageKey(mesh.id));
        localStorage.setItem(readAtKey, JSON.stringify(readAt));
      } catch { continue; }
    }
  });
  return () => { nodes(); tasks(); meshes(); };
}
