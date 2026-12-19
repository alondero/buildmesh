import assert from 'node:assert/strict';

export default async function ({ page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const mock = window.__BUILDMESH_MOCK__;
    if (!mock) return;
    const rooms = new Map();
    const emitRoom = (meshId, message, dropped) => mock.emit('mesh-room-message', { meshId, message, dropped });
    const postRoom = (meshId, message, replace, dropIds) => {
      const messages = rooms.get(meshId) ?? [];
      const known = !replace && messages.some(m => m.id === message.id);
      const dropped = [];
      for (const id of dropIds ?? []) {
        const index = messages.findIndex(m => m.id === id);
        if (index === -1) continue;
        messages.splice(index, 1);
        dropped.push(id);
      }
      if (known) {
        rooms.set(meshId, messages);
        if (dropped.length > 0) emitRoom(meshId, message, dropped);
        return { changed: dropped.length > 0, dropped };
      }
      const existing = messages.findIndex(m => m.id === message.id);
      if (existing !== -1) messages.splice(existing, 1);
      messages.push(message);
      rooms.set(meshId, messages);
      emitRoom(meshId, message, dropped);
      return { changed: true, dropped };
    };
    mock.on('mesh_room_list', ({ meshId }) => [...(rooms.get(meshId) ?? [])].sort((a, b) => a.at - b.at));
    mock.on('mesh_room_post', ({ meshId, message, replace, dropIds }) => postRoom(meshId, message, replace, dropIds));
    mock.on('mesh_room_send', () => ({ failures: [] }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Open the Channel for buildmesh', exact: true }).click();
  const transcript = page.getByRole('log', { name: 'buildmesh messages' });
  await transcript.waitFor();
  await transcript.getByText('Running', { exact: true }).waitFor();

  const geometry = await page.evaluate(() => {
    const contentBoxWidth = (element) => {
      const style = getComputedStyle(element);
      return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    };
    const box = (element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, width: rect.width, right: rect.right };
    };
    const section = document.querySelector('section[aria-label="Mesh Channel"]');
    const log = section.querySelector('[role="log"]');
    const header = section.querySelector('header');
    const composer = section.querySelector('form')?.parentElement?.parentElement;
    return {
      logAvailableWidth: contentBoxWidth(log),
      headerAvailableWidth: contentBoxWidth(header),
      composerAvailableWidth: contentBoxWidth(composer.parentElement),
      messages: box(log.firstElementChild),
      headerContent: box(header.firstElementChild),
      composerContent: box(composer),
      form: box(section.querySelector('form')),
    };
  });

  const closeEnough = (actual, expected) => Math.abs(actual - expected) <= 1;
  assert.ok(closeEnough(geometry.messages.width, geometry.logAvailableWidth),
    `Mesh Channel messages width ${geometry.messages.width} did not fill log content width ${geometry.logAvailableWidth}`);
  assert.ok(closeEnough(geometry.headerContent.width, geometry.headerAvailableWidth),
    `Mesh Channel header width ${geometry.headerContent.width} did not fill header content width ${geometry.headerAvailableWidth}`);
  assert.ok(closeEnough(geometry.composerContent.width, geometry.composerAvailableWidth),
    `Mesh Channel composer width ${geometry.composerContent.width} did not fill composer content width ${geometry.composerAvailableWidth}`);
  assert.ok(closeEnough(geometry.form.width, geometry.composerContent.width),
    `Mesh Channel form width ${geometry.form.width} did not fill its composer width ${geometry.composerContent.width}`);

  console.log(`PASS: Mesh Channel transcript, header and composer fill the workspace content width: ${JSON.stringify(geometry)}`);
}
