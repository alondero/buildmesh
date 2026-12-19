import { _invoke } from './_invoke';
import type { FleetRollup } from '../../types/generated/FleetRollup';
import type { RelayDigest } from '../../types/generated/RelayDigest';
import type { RelaySendOutcome } from '../../types/generated/RelaySendOutcome';
import type { RelayStreamPage } from '../../types/generated/RelayStreamPage';
import type { RelayTarget } from '../../types/generated/RelayTarget';
import type { RelayUnread } from '../../types/generated/RelayUnread';
import type { RoomPage } from '../../types/generated/RoomPage';

export const relayStream = (after?: number, limit?: number) =>
  _invoke<RelayStreamPage>('relay_stream', { after, limit });

export const relayRollup = () => _invoke<FleetRollup>('relay_rollup');

export const relayDigest = (meshId: number) => _invoke<RelayDigest>('relay_digest', { meshId });

export const relayUnread = () => _invoke<RelayUnread>('relay_unread');

export const relayMarkRead = (readAt: number, meshId?: number) =>
  _invoke<void>('relay_mark_read', { readAt, ...(meshId === undefined ? {} : { meshId }) });

export const relaySend = (text: string, targets: RelayTarget[]) =>
  _invoke<RelaySendOutcome>('relay_send', { text, targets });

export const relayCheckIn = (meshId: number, text: string, nodeId?: number) =>
  _invoke<void>('relay_check_in', { meshId, text, ...(nodeId === undefined ? {} : { nodeId }) });

export const roomPage = (meshId: number, after?: number) =>
  _invoke<RoomPage>('mesh_room_page', { meshId, after });

export const openCompanionTaskInRelay = (taskId: string) =>
  _invoke<void>('companion_open_in_relay', { taskId });
