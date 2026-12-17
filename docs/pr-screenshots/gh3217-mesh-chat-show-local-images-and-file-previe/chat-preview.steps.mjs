import { openChatWithMedia } from './chat-media.shared.mjs';

export default async function ({ page }) {
  const log = await openChatWithMedia(page);
  await log.getByRole('button', { name: 'src/components/Mesh/chat/ChatMedia.tsx:12' }).click();
  const preview = page.getByRole('dialog', { name: 'src/components/Mesh/chat/ChatMedia.tsx' });
  const current = preview.locator('[aria-current="true"]');
  await current.waitFor({ state: 'visible', timeout: 5_000 });
  if ((await current.getAttribute('data-line')) !== '12') throw new Error('The preview did not mark line 12');
  await preview.getByRole('button', { name: 'Open in editor' }).click();
  await preview.getByRole('alert').getByText(/No External editor is set/).waitFor({ timeout: 5_000 });
}
