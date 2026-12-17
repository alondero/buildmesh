import { readFileSync } from 'node:fs';

const PNG = 'docs/pr-screenshots/zippy-dimpled-mast/circuit-recovery-after.png';
const SOURCE = [
  "import { useEffect, useState } from 'react';",
  "import { openUrl } from '@tauri-apps/plugin-opener';",
  "import { Modal, ModalCloseButton } from '../../shared/Modal';",
  '',
  'export interface ChatFileSource {',
  '  meshId: number;',
  '  nodeId: number | null;',
  '}',
  '',
  "const THUMBNAIL = 'my-1 block max-w-full overflow-hidden rounded-md';",
  '',
  'export function LocalImage({ source, path, alt }: Props) {',
  '  const state = useChatImage(source, path);',
  '  return <Thumbnail src={state.url} alt={alt} />;',
  '}',
].join('\n');

export async function openChatWithMedia(page) {
  const png = readFileSync(PNG).toString('base64');
  await page.evaluate(({ png, source }) => {
    const mock = window.__BUILDMESH_MOCK__;
    mock.on('read_chat_image', (args) => args.path.includes('before')
      ? { status: 'missing', mime: null, data: null, size: null }
      : { status: 'ok', mime: 'image/png', data: png, size: png.length });
    mock.on('read_chat_file_preview', () => ({ status: 'ok', content: source, size: source.length }));
    mock.on('open_chat_file_in_editor', () => {
      throw 'No External editor is set. Choose one in Settings → General to open files from chat.';
    });
  }, { png, source: SOURCE });
  await page.getByRole('button', { name: 'Open mesh chat for buildmesh' }).first().click();
  const log = page.getByRole('log').first();
  await log.getByRole('img', { name: 'after' }).waitFor({ state: 'visible', timeout: 10_000 });
  await log.getByRole('button', { name: /Show full message/ }).first().click();
  await log.getByText('(not in this checkout)').waitFor({ state: 'visible', timeout: 5_000 });
  await log.getByRole('button', { name: 'scripts/run.ps1' }).waitFor({ state: 'visible', timeout: 5_000 });
  const overflow = await log.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const wide = [...element.querySelectorAll('img, button, code, span')]
      .filter((child) => child.getBoundingClientRect().right > box.right + 1);
    return { scroll: element.scrollWidth - element.clientWidth, wide: wide.length };
  });
  if (overflow.scroll > 0 || overflow.wide > 0) {
    throw new Error(`Chat overflows horizontally: ${JSON.stringify(overflow)}`);
  }
  return log;
}
