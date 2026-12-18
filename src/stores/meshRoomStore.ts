import { useEffect } from 'react';
import { create } from 'zustand';
import { formatError } from '../lib/errorUtils';
import { getNodeStatusConfig, nodeInputRequest } from '../lib/status';
import { listen } from '../lib/tauri/eventListen';
import * as roomApi from '../lib/tauri/meshRoom';
import { useAgentNodeStore } from './agentNodeStore';
import { useMeshStore } from './meshStore';
import type { AgentNode } from '../types/generated/AgentNode';
import type { MeshRoomMessageEvent } from '../types/generated/MeshRoomMessageEvent';
import type { OpenPr } from '../lib/tauri/github';
import type { RoomCircuitRun } from '../types/generated/RoomCircuitRun';
import type { RoomEvent } from '../types/generated/RoomEvent';
import type { RoomMessage } from '../types/generated/RoomMessage';
import type { RoomPullRequest } from '../types/generated/RoomPullRequest';

export type { RoomCircuitRun, RoomEvent, RoomMessage, RoomPullRequest };

const ROOM_RETENTION = 300;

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
const readAtKey = 'buildmesh.mesh-chat.read.v1';
const memberReadAtKey = 'buildmesh.mesh-chat.member-read.v1';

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

function readMemberReadAt(): Record<number, Record<string, number>> {
  try {
    const parsed = JSON.parse(localStorage.getItem(memberReadAtKey) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record: Record<number, Record<string, number>> = {};
    for (const [id, value] of Object.entries(parsed)) {
      const meshId = Number(id);
      if (!Number.isInteger(meshId) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const members: Record<string, number> = {};
      for (const [key, at] of Object.entries(value)) {
        if (typeof at === 'number' && Number.isFinite(at)) members[key] = at;
      }
      record[meshId] = members;
    }
    return record;
  } catch {
    return {};
  }
}

function readLegacyRoom(meshId: number): RoomMessage[] {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(meshId)) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.filter(m => m && typeof m.id === 'string' && typeof m.author === 'string' &&
      typeof m.text === 'string' && Number.isFinite(m.at) && ['node', 'assistant', 'user', 'system'].includes(m.kind));
  } catch {
    return [];
  }
}

export const COMPANION_MEMBER_KEY = 'assistant';
export const memberReadKey = (nodeId: number) => String(nodeId);

export const useMeshRooms = create<{
  rooms: Record<number, Room>;
  readAt: Record<number, number>;
  memberReadAt: Record<number, Record<string, number>>;
  openPrs: Record<number, RoomPullRequest | null>;
}>(() => ({
  rooms: {},
  readAt: readNumberRecord(readAtKey),
  memberReadAt: readMemberReadAt(),
  openPrs: {},
}));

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

export function markMembersRead(meshId: number, keys: string[], at: number = Date.now()): void {
  const state = useMeshRooms.getState();
  const currentMesh = state.memberReadAt[meshId] ?? {};
  let changed = false;
  const nextMesh = { ...currentMesh };
  for (const key of keys) {
    const current = nextMesh[key];
    if (current !== undefined && current >= at) continue;
    nextMesh[key] = at;
    changed = true;
  }
  if (!changed) return;
  const memberReadAt = { ...state.memberReadAt, [meshId]: nextMesh };
  useMeshRooms.setState({ memberReadAt });
  try {
    localStorage.setItem(memberReadAtKey, JSON.stringify(memberReadAt));
  } catch {
    return;
  }
}

export function markMemberRead(meshId: number, key: string, at: number = Date.now()): void {
  markMembersRead(meshId, [key], at);
}

export function seedMemberReads(meshId: number, keys: string[], at: number | undefined): void {
  if (at === undefined) return;
  const state = useMeshRooms.getState();
  const currentMesh = state.memberReadAt[meshId] ?? {};
  let changed = false;
  const nextMesh = { ...currentMesh };
  for (const key of keys) {
    if (nextMesh[key] !== undefined) continue;
    nextMesh[key] = at;
    changed = true;
  }
  if (!changed) return;
  const memberReadAt = { ...state.memberReadAt, [meshId]: nextMesh };
  useMeshRooms.setState({ memberReadAt });
  try {
    localStorage.setItem(memberReadAtKey, JSON.stringify(memberReadAt));
  } catch {
    return;
  }
}

export function memberUnreadCount(
  messages: RoomMessage[],
  readAt: number | undefined,
  matches: (message: RoomMessage) => boolean,
): number {
  if (readAt === undefined) return 0;
  let count = 0;
  for (const message of messages) {
    if (message.at > readAt && isNewsworthy(message) && matches(message)) count += 1;
  }
  return count;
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

function setRoom(meshId: number, room: Room) {
  useMeshRooms.setState(s => ({ rooms: { ...s.rooms, [meshId]: room } }));
}

function mergeRoomChange(messages: RoomMessage[], message: RoomMessage, dropped: string[]): RoomMessage[] {
  const displaced = new Set(dropped);
  return [...messages.filter(m => m.id !== message.id && !displaced.has(m.id)), message]
    .sort((a, b) => a.at - b.at).slice(-ROOM_RETENTION);
}

const loads = new Map<number, Promise<RoomMessage[] | null>>();
const failedLoads = new Set<number>();
const pendingChanges = new Map<number, { message: RoomMessage; dropped: string[] }[]>();
const pendingSeeds = new Set<number>();

function applyRoomChange(meshId: number, message: RoomMessage, dropped: string[]) {
  if (loads.has(meshId)) {
    pendingChanges.set(meshId, [...(pendingChanges.get(meshId) ?? []), { message, dropped }]);
    return;
  }
  const room = useMeshRooms.getState().rooms[meshId];
  if (!room) return;
  setRoom(meshId, { ...room, storageError: undefined, messages: mergeRoomChange(room.messages, message, dropped) });
}

async function readRoom(meshId: number): Promise<Room> {
  const stored = await roomApi.listRoomMessages(meshId);
  const legacy = readLegacyRoom(meshId);
  if (legacy.length === 0) {
    pendingSeeds.delete(meshId);
    return { messages: stored };
  }
  const known = new Set(stored.map(m => m.id));
  const unstored = new Set<string>();
  for (const message of legacy) {
    if (known.has(message.id)) continue;
    try {
      await roomApi.postRoomMessage(meshId, message, false, []);
      known.add(message.id);
    } catch {
      unstored.add(message.id);
    }
  }
  if (unstored.size === 0) {
    pendingSeeds.delete(meshId);
    try {
      localStorage.removeItem(storageKey(meshId));
    } catch {
    }
  } else {
    pendingSeeds.add(meshId);
  }
  const messages = await roomApi.listRoomMessages(meshId);
  return unstored.size === 0
    ? { messages }
    : {
      messages,
      storageError: `${unstored.size} older message${unstored.size === 1 ? '' : 's'} from this device could not be moved into the room yet.`,
    };
}

export function ensureRoom(meshId: number): Promise<RoomMessage[] | null> {
  const loaded = useMeshRooms.getState().rooms[meshId];
  if (loaded && !failedLoads.has(meshId) && !pendingSeeds.has(meshId)) return Promise.resolve(loaded.messages);
  const pending = loads.get(meshId);
  if (pending) return pending;
  const request = (async () => {
    try {
      const room = await readRoom(meshId);
      failedLoads.delete(meshId);
      const queued = pendingChanges.get(meshId) ?? [];
      pendingChanges.delete(meshId);
      const messages = queued.reduce((current, change) => mergeRoomChange(current, change.message, change.dropped), room.messages);
      setRoom(meshId, { ...room, messages });
      return messages;
    } catch (error) {
      failedLoads.add(meshId);
      const current = useMeshRooms.getState().rooms[meshId];
      setRoom(meshId, { messages: current?.messages ?? [], storageError: formatError(error) });
      return current?.messages ?? null;
    } finally {
      loads.delete(meshId);
    }
  })();
  loads.set(meshId, request);
  return request;
}

export function loadRoom(meshId: number) {
  void ensureRoom(meshId);
}

export function useRoom(meshId: number) {
  return useMeshRooms(s => s.rooms[meshId] ?? emptyRoom);
}

export interface PostOptions {
  replace?: boolean;
  drop?: (id: string) => boolean;
}

async function postNow(meshId: number, room: RoomMessage[], message: RoomMessage, options: PostOptions): Promise<void> {
  const known = !options.replace && room.some(m => m.id === message.id);
  const dropped = options.drop ? room.filter(m => options.drop?.(m.id)).map(m => m.id) : [];
  if (known && dropped.length === 0) return;
  try {
    const outcome = await roomApi.postRoomMessage(meshId, message, options.replace ?? false, dropped);
    if (outcome.changed) applyRoomChange(meshId, message, outcome.dropped);
  } catch (error) {
    const current = useMeshRooms.getState().rooms[meshId];
    if (current) setRoom(meshId, { ...current, storageError: formatError(error) });
  }
}

const chains = new Map<number, Promise<void>>();

export function inRoom(
  meshId: number,
  write: (room: RoomMessage[], post: (message: RoomMessage, options?: PostOptions) => Promise<void>) => Promise<void> | void,
): Promise<void> {
  const previous = chains.get(meshId) ?? Promise.resolve();
  const next = previous.then(async () => {
    const room = await ensureRoom(meshId);
    if (!room) return;
    await write(room, (message, options = {}) => postNow(meshId, room, message, options));
  }).catch(error => {
    const current = useMeshRooms.getState().rooms[meshId];
    if (current) setRoom(meshId, { ...current, storageError: formatError(error) });
  });
  chains.set(meshId, next);
  return next;
}

export function postMessage(meshId: number, message: RoomMessage, options: PostOptions = {}): Promise<void> {
  return inRoom(meshId, (_room, post) => post(message, options));
}

export function reportPullRequest(node: AgentNode, pr: OpenPr): Promise<void> {
  const summary: RoomPullRequest = { number: pr.number, url: pr.url, title: pr.title, state: 'open', draft: pr.draft };
  noteOpenPr(node.id, summary);
  return inRoom(node.mesh_id, (room, post) => {
    const id = `pr/${node.id}/${pr.number}`;
    if (room.some(m => m.id === `pr-merged/${pr.number}` || m.id === `pr-closed/${pr.number}`)) return;
    const existing = room.find(m => m.id === id);
    if (existing?.pr && existing.pr.draft === pr.draft && existing.pr.title === pr.title) return;
    return post({
      id,
      at: existing?.at ?? Date.now(),
      author: node.name,
      nodeId: node.id,
      kind: 'node',
      event: 'pr',
      pr: summary,
      text: `Pull request #${pr.number} is open${pr.draft ? ' (draft)' : ''}: ${pr.title} — ${pr.url}`,
    }, { replace: true });
  });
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

export function reportClosedPullRequest(meshId: number, pr: ClosedPullRequest, observedAt: number = Date.now()): Promise<void> {
  const openCard = (id: string) => /^pr\/\d+\/\d+$/.test(id) && id.endsWith(`/${pr.number}`);
  return inRoom(meshId, (room, post) => {
    const opened = room.find(m => m.nodeId !== undefined && openCard(m.id));
    const merged = pr.mergedAt !== null;
    if (!merged && !opened) return;
    const mergedAt = merged ? Date.parse(pr.mergedAt as string) : Number.NaN;
    const state = merged ? 'merged' : 'closed';
    if (opened?.nodeId !== undefined && useMeshRooms.getState().openPrs[opened.nodeId]?.number === pr.number) noteOpenPr(opened.nodeId, null);
    return post({
      id: `pr-${state}/${pr.number}`,
      at: Number.isFinite(mergedAt) ? mergedAt : observedAt,
      author: opened?.author ?? (pr.author || 'GitHub'),
      nodeId: opened?.nodeId,
      kind: opened ? 'node' : 'system',
      event: 'pr',
      pr: { number: pr.number, url: pr.url, title: pr.title, state },
      text: `Pull request #${pr.number} ${merged ? 'merged' : 'closed without merging'}: ${pr.title} — ${pr.url}`,
    }, { drop: openCard });
  });
}

export function reportCircuitRun(meshId: number, run: RoomCircuitRun, at: number): Promise<void> {
  const outcome = run.state === 'completed' ? 'completed' : run.state === 'failed' ? 'failed' : run.state;
  return inRoom(meshId, (_room, post) => post({
    id: `circuit/${run.runId}/${run.state}`,
    at,
    author: 'Circuits',
    kind: 'system',
    event: 'circuit',
    circuit: run,
    text: `Circuit run #${run.runId} ${outcome}: ${run.name}`,
  }));
}

function reportNode(node: AgentNode, previous?: AgentNode): Promise<void> {
  const event = node.lifecycle?.status === node.status ? node.lifecycle : undefined;
  const previousEvent = previous?.lifecycle;
  if (previous?.status === node.status && (!event || previousEvent?.timestamp === event.timestamp)) return Promise.resolve();
  return inRoom(node.mesh_id, (room, post) => {
    const body = event?.semantic_turn?.description || event?.message || getNodeStatusConfig(node).label;
    const choices = event?.request?.choices;
    const text = choices?.length ? [body, ...choices.map(choice => `- ${choice}`)].join('\n') : body;
    const latest = [...room].reverse().find(m => m.nodeId === node.id && m.id.startsWith('status/'));
    if (!event && latest?.id.endsWith(`/${node.status}`)) return;
    const at = event ? Date.parse(event.timestamp) : Date.now();
    const request = nodeInputRequest(node);
    return post({
      id: `status/${node.id}/${event?.timestamp ?? crypto.randomUUID()}/${node.status}`,
      at: Number.isFinite(at) ? at : Date.now(), author: node.name, nodeId: node.id, kind: 'node', text,
      event: request ? 'question' : 'status', status: node.status,
      ...(request ? { requestKey: request.key, ...(request.choices.length ? { choices: request.choices } : {}) } : {}),
    });
  });
}

export function watchMeshRooms() {
  const watchNodes = (nodes: Record<number, AgentNode>, previous: Record<number, AgentNode>) => {
    if (nodes === previous) return;
    for (const node of Object.values(nodes)) {
      if (previous[node.id] !== node) void reportNode(node, previous[node.id]);
    }
  };
  watchNodes(useAgentNodeStore.getState().nodesById, {});
  const nodes = useAgentNodeStore.subscribe((s, p) => watchNodes(s.nodesById, p.nodesById));
  let stopEvents: (() => void) | undefined;
  let disposed = false;
  void listen<MeshRoomMessageEvent>('mesh-room-message', ({ payload }) => {
    applyRoomChange(payload.meshId, payload.message, payload.dropped);
  }).then(stop => {
    if (disposed) stop(); else stopEvents = stop;
  }).catch(() => undefined);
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
      const memberReadAt = { ...useMeshRooms.getState().memberReadAt };
      delete memberReadAt[mesh.id];
      useMeshRooms.setState({ memberReadAt });
      chains.delete(mesh.id);
      loads.delete(mesh.id);
      failedLoads.delete(mesh.id);
      pendingChanges.delete(mesh.id);
      pendingSeeds.delete(mesh.id);
      try {
        localStorage.removeItem(storageKey(mesh.id));
        localStorage.setItem(readAtKey, JSON.stringify(readAt));
        localStorage.setItem(memberReadAtKey, JSON.stringify(memberReadAt));
      } catch { continue; }
    }
  });
  return () => { disposed = true; stopEvents?.(); nodes(); meshes(); };
}
