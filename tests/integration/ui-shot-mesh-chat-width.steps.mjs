import assert from 'node:assert/strict';

export default async function ({ page }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Open mesh chat for buildmesh', exact: true }).click();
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
    const section = document.querySelector('section[aria-label="Mesh Chat"]');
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
    `Mesh Chat messages width ${geometry.messages.width} did not fill log content width ${geometry.logAvailableWidth}`);
  assert.ok(closeEnough(geometry.headerContent.width, geometry.headerAvailableWidth),
    `Mesh Chat header width ${geometry.headerContent.width} did not fill header content width ${geometry.headerAvailableWidth}`);
  assert.ok(closeEnough(geometry.composerContent.width, geometry.composerAvailableWidth),
    `Mesh Chat composer width ${geometry.composerContent.width} did not fill composer content width ${geometry.composerAvailableWidth}`);
  assert.ok(closeEnough(geometry.form.width, geometry.composerContent.width),
    `Mesh Chat form width ${geometry.form.width} did not fill its composer width ${geometry.composerContent.width}`);

  console.log(`PASS: Mesh Chat transcript, header and composer fill the workspace content width: ${JSON.stringify(geometry)}`);
}
