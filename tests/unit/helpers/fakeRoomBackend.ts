import { useAgentNodeStore } from '../../../src/stores/agentNodeStore';
import type { CompanionTask } from '../../../src/types/generated/CompanionTask';
import type { MeshRoomMessageEvent } from '../../../src/types/generated/MeshRoomMessageEvent';
import type { RoomMessage } from '../../../src/types/generated/RoomMessage';
import type { RoomPostOutcome } from '../../../src/types/generated/RoomPostOutcome';
import type { RoomRecipient } from '../../../src/types/generated/RoomRecipient';
import type { RoomSendFailure } from '../../../src/types/generated/RoomSendFailure';
import type { RoomSendOutcome } from '../../../src/types/generated/RoomSendOutcome';

export const ROOM_RETENTION = 2000;

type Listener = (event: { payload: unknown }) => void;
type CompanionOverrides = Partial<CompanionTask> | ((prompt: string, meshId: number) => Partial<CompanionTask>);

export interface FakeRoomBackend {
  listRoomMessages(meshId: number): Promise<RoomMessage[]>;
  postRoomMessage(meshId: number, message: RoomMessage, replace: boolean, dropIds: string[]): Promise<RoomPostOutcome>;
  sendRoomMessage(meshId: number, text: string, recipients: RoomRecipient[]): Promise<RoomSendOutcome>;
  listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>;
  emit<T>(event: string, payload: T): void;
  failNode(nodeId: number, message: string, target?: string): void;
  failAssistant(message: string): void;
  clearFailures(): void;
  refusePost(messageId: string): void;
  clearPostRefusals(): void;
  setCompanion(overrides: CompanionOverrides | null): void;
  holdNextSend(): () => void;
}

type Entry = { seq: number; message: RoomMessage };
type RoomState = { entries: Entry[]; nextSeq: number };

export function createFakeRoomBackend(): FakeRoomBackend {
  const rooms = new Map<number, RoomState>();
  const listeners = new Map<string, Set<Listener>>();
  const nodeFailures = new Map<number, { message: string; target?: string }>();
  const refusedPosts = new Set<string>();
  let assistantFailure: string | null = null;
  let companionOverrides: CompanionOverrides | null = null;
  let taskSeq = 0;
  let messageSeq = 0;
  let sendGate: { promise: Promise<void>; release: () => void } | null = null;

  const roomOf = (meshId: number): RoomState => {
    let room = rooms.get(meshId);
    if (!room) {
      room = { entries: [], nextSeq: 0 };
      rooms.set(meshId, room);
    }
    return room;
  };

  const emit: FakeRoomBackend['emit'] = (event, payload) => {
    const handlers = listeners.get(event);
    if (!handlers) return;
    for (const handler of [...handlers]) handler({ payload });
  };

  const announce = (meshId: number, message: RoomMessage, dropped: string[]) => {
    const event: MeshRoomMessageEvent = { meshId, message, dropped };
    emit('mesh-room-message', event);
  };

  const listRoomMessages = async (meshId: number): Promise<RoomMessage[]> =>
    [...(rooms.get(meshId)?.entries ?? [])]
      .sort((a, b) => a.message.at - b.message.at || a.seq - b.seq)
      .map(entry => ({ ...entry.message }));

  const postRoomMessage = async (
    meshId: number,
    message: RoomMessage,
    replace: boolean,
    dropIds: string[],
  ): Promise<RoomPostOutcome> => {
    if (refusedPosts.has(message.id)) throw new Error('The room refused this message.');
    const room = roomOf(meshId);
    const known = !replace && room.entries.some(entry => entry.message.id === message.id);
    const dropped: string[] = [];
    for (const id of dropIds) {
      const index = room.entries.findIndex(entry => entry.message.id === id);
      if (index === -1) continue;
      room.entries.splice(index, 1);
      dropped.push(id);
    }
    if (known) {
      const changed = dropped.length > 0;
      if (changed) announce(meshId, message, dropped);
      return { changed, dropped };
    }
    const existing = room.entries.findIndex(entry => entry.message.id === message.id);
    if (existing !== -1) room.entries.splice(existing, 1);
    room.entries.push({ seq: ++room.nextSeq, message });
    if (room.entries.length > ROOM_RETENTION) {
      const keep = new Set(
        [...room.entries]
          .sort((a, b) => b.message.at - a.message.at || b.seq - a.seq)
          .slice(0, ROOM_RETENTION),
      );
      room.entries = room.entries.filter(entry => keep.has(entry));
    }
    announce(meshId, message, dropped);
    return { changed: true, dropped };
  };

  const createCompanionTask = (prompt: string, meshId: number): CompanionTask => {
    const overrides = typeof companionOverrides === 'function'
      ? companionOverrides(prompt, meshId)
      : companionOverrides ?? {};
    return {
      id: overrides.id ?? `task-${++taskSeq}`,
      revision: 1,
      generation: 1,
      prompt,
      status: 'completed',
      steps: [],
      confirmation: null,
      response: null,
      error: null,
      navigation: null,
      mesh_id: meshId,
      ...overrides,
    };
  };

  const sendRoomMessage = async (
    meshId: number,
    text: string,
    recipients: RoomRecipient[],
  ): Promise<RoomSendOutcome> => {
    if (sendGate) {
      const held = sendGate;
      sendGate = null;
      await held.promise;
    }
    const body = text.trim();
    if (!body) throw new Error('Enter a message first.');
    if (recipients.length === 0) throw new Error('Choose who the message goes to.');
    const sentAt = Date.now();
    const failures: RoomSendFailure[] = [];
    let companionTask: CompanionTask | undefined;
    for (const recipient of recipients) {
      if (recipient.kind === 'assistant') {
        if (assistantFailure !== null) {
          failures.push({ target: 'Companion', message: assistantFailure });
          continue;
        }
        const task = createCompanionTask(body, meshId);
        companionTask = task;
        await postRoomMessage(meshId, {
          id: `prompt/${task.id}`,
          at: Date.now(),
          author: 'You',
          kind: 'user',
          text: task.prompt,
          recipient: 'Companion',
        }, false, []);
        const spoken = task.response
          ?? task.error
          ?? (task.status === 'cancelled' ? 'Task cancelled.' : task.confirmation);
        if (spoken !== null && spoken !== undefined) {
          await postRoomMessage(meshId, {
            id: `companion/${task.id}/${task.revision}`,
            at: Date.now(),
            author: 'Companion',
            kind: 'assistant',
            text: spoken,
          }, false, []);
        }
        continue;
      }
      if (recipient.nodeId === undefined) {
        failures.push({ target: 'Agent Node', message: 'Choose an Agent Node to receive the message.' });
        continue;
      }
      const nodeId = recipient.nodeId;
      const node = useAgentNodeStore.getState().nodesById[nodeId];
      const inMesh = node && node.mesh_id === meshId ? node : undefined;
      const configured = nodeFailures.get(nodeId);
      if (configured) {
        failures.push({
          target: configured.target ?? inMesh?.name ?? node?.name ?? `Node ${nodeId}`,
          nodeId,
          message: configured.message,
        });
        continue;
      }
      if (!inMesh) {
        failures.push({ target: `Node ${nodeId}`, nodeId, message: 'The selected node is no longer in this mesh.' });
        continue;
      }
      await postRoomMessage(meshId, {
        id: `fake-user-${++messageSeq}`,
        at: sentAt,
        author: 'You',
        kind: 'user',
        text: body,
        recipient: inMesh.name,
        recipientNodeId: nodeId,
      }, false, []);
    }
    return companionTask ? { failures, companionTask } : { failures };
  };

  return {
    listRoomMessages,
    postRoomMessage,
    sendRoomMessage,
    async listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void> {
      const handlers = listeners.get(event) ?? new Set<Listener>();
      listeners.set(event, handlers);
      const entry = handler as Listener;
      handlers.add(entry);
      return () => { handlers.delete(entry); };
    },
    emit,
    failNode(nodeId, message, target) {
      nodeFailures.set(nodeId, target === undefined ? { message } : { message, target });
    },
    failAssistant(message) {
      assistantFailure = message;
    },
    clearFailures() {
      nodeFailures.clear();
      assistantFailure = null;
    },
    refusePost(messageId) {
      refusedPosts.add(messageId);
    },
    clearPostRefusals() {
      refusedPosts.clear();
    },
    setCompanion(overrides) {
      companionOverrides = overrides;
    },
    holdNextSend() {
      let release: () => void = () => {};
      const promise = new Promise<void>(resolve => { release = resolve; });
      const held = { promise, release: () => release() };
      sendGate = held;
      return held.release;
    },
  };
}
