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
});

export function uiShotScenario(name) {
  return UI_SHOT_SCENARIOS[name];
}

export function uiShotScenarioNames() {
  return Object.keys(UI_SHOT_SCENARIOS);
}
