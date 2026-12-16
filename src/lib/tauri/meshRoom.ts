import { _invoke } from './_invoke';
import type { RoomMessage } from '../../types/generated/RoomMessage';
import type { RoomPostOutcome } from '../../types/generated/RoomPostOutcome';
import type { RoomRecipient } from '../../types/generated/RoomRecipient';
import type { RoomSendOutcome } from '../../types/generated/RoomSendOutcome';

export const listRoomMessages = (meshId: number) =>
  _invoke<RoomMessage[]>('mesh_room_list', { meshId });

export const postRoomMessage = (
  meshId: number,
  message: RoomMessage,
  replace: boolean,
  dropIds: string[],
) => _invoke<RoomPostOutcome>('mesh_room_post', { meshId, message, replace, dropIds });

export const sendRoomMessage = (
  meshId: number,
  text: string,
  recipients: RoomRecipient[],
) => _invoke<RoomSendOutcome>('mesh_room_send', { meshId, text, recipients });
