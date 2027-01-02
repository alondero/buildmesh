import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const integrationTest = (name) => resolve(repoRoot, 'tests', 'integration', name);

export const UI_SHOT_SCENARIOS = Object.freeze({
  'idle-animation': Object.freeze({
    summary: 'Decorative animations pause while the window is unfocused and resume when focus returns (issue #2599).',
    passOutput: 'PASS: the idle gate pauses the infinite animations',
    mock: true,
    serve: true,
    steps: integrationTest('ui-shot-idle-animation.steps.mjs'),
    output: resolve(repoRoot, '.tmp', 'ui-shot-scenarios', 'idle-animation.png'),
  }),
  'help-support': Object.freeze({
    summary: 'Help & Support discovery, reviewed diagnostic summary, opener links and focus return at 900px / 150% text (issue #2802).',
    passOutput: 'PASS: Help & Support discovery, reviewed summary copy, distinct bug/security links, no GitHub writes, and focus return verified.',
    mock: true,
    serve: true,
    viewport: '900x700',
    selector: '[aria-labelledby="help-support-title"]',
    steps: integrationTest('ui-shot-help-support.steps.mjs'),
    output: resolve(repoRoot, '.tmp', 'ui-shot-scenarios', 'help-support.png'),
  }),
  uplink: Object.freeze({
    summary: 'Uplink and Terminal on one Agent Node: steps, file names, commands, the terminal panel, queued prompt, handover and the out-of-sync strip (issue #3552).',
    passOutput: 'PASS: the Uplink shows the conversation over a terminal that stays mounted, and hands back to it.',
    mock: true,
    serve: true,
    steps: integrationTest('ui-shot-uplink.steps.mjs'),
    output: resolve(repoRoot, '.tmp', 'ui-shot-scenarios', 'uplink.png'),
  }),
  'mobile-uplink': Object.freeze({
    summary: 'Uplink on a 390px phone: 44px targets, no sideways scroll, file names, commands, the terminal panel, Stop, permission and one-tap Terminal (issue #3552).',
    passOutput: 'PASS: a projected agent opens in the Uplink, a terminal-only agent does not, and Terminal is one tap away.',
    mock: true,
    serve: true,
    viewport: '390x844',
    steps: integrationTest('ui-shot-mobile-uplink.steps.mjs'),
    output: resolve(repoRoot, '.tmp', 'ui-shot-scenarios', 'mobile-uplink.png'),
  }),
});

export function uiShotScenario(name) {
  return UI_SHOT_SCENARIOS[name];
}

export function uiShotScenarioNames() {
  return Object.keys(UI_SHOT_SCENARIOS);
}
