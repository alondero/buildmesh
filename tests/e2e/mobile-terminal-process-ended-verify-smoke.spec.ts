import { readFileSync } from 'node:fs';
import { test, expect, type Locator, type WebSocketRoute } from '@playwright/test';

const WIDTH = 320;
test.use({ viewport: { width: WIDTH, height: 640 }, hasTouch: true, isMobile: true });

const wire = (name: string) => JSON.parse(readFileSync(
  new URL(`../../android/app/src/test/resources/mobile-wire/${name}.json`, import.meta.url), 'utf8',
));
const agent = { ...wire('nodes')[0], cli_session_id: 'session-1' };
const running = { ...agent, status: 'ready', process_running: true };
const starting = { ...agent, status: 'spawning', process_running: false };
const ended = { ...agent, status: 'idle', process_running: false };
const exit = {
  type: 'agent-lifecycle', session_id: agent.id, provider: null, kind: 'session_exited', status: 'idle',
  message: 'agent process exited cleanly', provider_event: null, provider_session_id: null, completion_reason: null,
  transcript_path: null, timestamp: '2026-06-11T00:00:00Z', signal_health: 'ok', semantic_turn: null,
};
const TEXT = 'Run the tests and fix what fails';

async function expectNothingCutOff(target: Locator) {
  await target.evaluate(async () => {
    await Promise.allSettled(document.getAnimations()
      .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
      .map(animation => animation.finished));
  });
  const parts = await target.evaluate(root => [root, ...root.querySelectorAll('*')].map(element => {
    const { left, right } = element.getBoundingClientRect();
    return { left, right, hidden: element.scrollWidth - element.clientWidth, name: element.textContent };
  }));
  for (const part of parts) {
    expect(part.left, `${part.name} starts on screen`).toBeGreaterThanOrEqual(0);
    expect(part.right, `${part.name} ends on screen`).toBeLessThanOrEqual(WIDTH);
    expect(part.hidden, `${part.name} fits its box`).toBeLessThanOrEqual(0);
  }
}

test('the terminal of an ended agent keeps the composed text and sends it after a resume', async ({ page }) => {
  let row = running;
  let events: WebSocketRoute | undefined;
  let terminals = 0;
  let finishStart = () => {};
  const frames: string[] = [];
  const typed = () => frames.filter(frame => !frame.startsWith('{"type":"resize"'));
  const sizes = () => frames.filter(frame => frame.startsWith('{"type":"resize"'));

  await page.routeWebSocket(/\/ws\/events/, socket => { events = socket; });
  await page.routeWebSocket(/\/ws\/terminal\//, socket => {
    terminals += 1;
    socket.onMessage(message => { frames.push(String(message)); });
    socket.send('Ready for your next task.\r\n> ');
  });
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const { pathname } = new URL(route.request().url());
    switch (pathname) {
      case '/api/session': return route.fulfill({ status: 204 });
      case '/api/ws-ticket': return route.fulfill({ json: wire('ws_ticket') });
      case '/api/meshes': return route.fulfill({ json: wire('meshes') });
      case '/api/providers': return route.fulfill({ json: wire('providers') });
      case '/api/nodes': return route.fulfill({ json: [row] });
      case `/api/nodes/${agent.id}/restart`:
        row = starting;
        await new Promise<void>(resolve => { finishStart = resolve; });
        row = { ...starting, process_running: true };
        return route.fulfill({ json: row });
      default: return route.fulfill({ json: [] });
    }
  });

  await page.goto('/tests/e2e/fixtures/mobile-app.html');
  await page.getByTestId(`node-${agent.id}`).click();
  events = undefined;
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect.poll(() => sizes().length, 'the terminal sends its size when it connects').toBeGreaterThan(0);
  await expect.poll(() => events, 'the open terminal listens for live events').toBeTruthy();

  await page.getByTestId('terminal-compose').click();
  const text = page.getByTestId('terminal-compose-text');
  await text.fill(TEXT);
  row = ended;
  events!.send(JSON.stringify(exit));

  const notice = page.getByTestId('no-process-notice');
  await expect(notice).toHaveCount(2);
  const inSheet = page.getByTestId('terminal-compose-sheet').getByTestId('no-process-notice');
  await expect(inSheet).toContainText("This agent's process is not running.");
  await expect(inSheet.getByRole('button', { name: 'Resume agent' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId('terminal-compose-send')).toBeDisabled();
  await expect(page.getByTestId('terminal-compose-insert')).toBeDisabled();
  await expect(text).toHaveValue(TEXT);
  await expectNothingCutOff(inSheet);

  await page.getByTestId('terminal-compose-sheet-backdrop').click({ position: { x: 10, y: 10 } });
  await expect(notice).toHaveCount(1);
  await expect(notice.getByRole('button', { name: 'Resume agent' })).toBeInViewport({ ratio: 1 });
  await expectNothingCutOff(notice);
  await page.getByTestId('qk-esc').click();
  expect(typed()).toEqual([]);

  await page.getByTestId('terminal-compose').click();
  await expect(text).toHaveValue(TEXT);
  const sent = sizes().length;
  await inSheet.getByRole('button', { name: 'Resume agent' }).click();
  await expect(notice).toHaveText(Array(2).fill("This agent's process is not running yet."));
  await expect(page.getByTestId('terminal-compose-send')).toBeDisabled();
  await expect(text).toHaveValue(TEXT);
  await expectNothingCutOff(inSheet);
  expect(typed()).toEqual([]);
  finishStart();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => sizes().length, 'the new process gets the size').toBeGreaterThan(sent);
  await page.getByTestId('terminal-compose-send').click();
  await expect.poll(typed).toEqual([TEXT, '\r']);
  expect(terminals, 'the socket stays the same').toBe(1);
});
