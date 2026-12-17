import { openChatWithMedia } from './chat-media.shared.mjs';

export default async function ({ page }) {
  await openChatWithMedia(page);
}
