import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const USAGE = 'Usage: node scripts/ci/retry-resource-busy.mjs [--delay-seconds <n>] -- <command> [args...]';
const ATTEMPTS = 4;
const BUSY = 'Resource busy';
const DRAIN_MS = 1000;

function parseArgs(argv) {
  const separator = argv.indexOf('--');
  const options = argv.slice(0, separator);
  const command = argv.slice(separator + 1);
  let delaySeconds = 5;
  if (options.length) delaySeconds = options[0] === '--delay-seconds' && options.length === 2 ? Number(options[1]) : NaN;
  if (separator === -1 || !command.length || !(delaySeconds >= 0)) return null;
  return { delaySeconds, command };
}

function runOnce([executable, ...args]) {
  return new Promise((resolve) => {
    let output = '';
    const child = spawn(executable, args, { stdio: ['inherit', 'pipe', 'pipe'] });
    const closed = new Promise((done) => child.once('close', done));
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8').on('data', (text) => {
        output += text;
        process[name].write(text);
      });
    }
    child.on('error', (error) => {
      console.error(`::error::${executable} could not start: ${error.message}`);
      resolve({ code: 127, busy: false });
    });
    child.on('exit', async (code) => {
      await Promise.race([closed, delay(DRAIN_MS)]);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: code ?? 1, busy: output.includes(BUSY) });
    });
  });
}

const parsed = parseArgs(process.argv.slice(2));
if (!parsed) {
  console.error(USAGE);
  process.exitCode = 2;
} else {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const { code, busy } = await runOnce(parsed.command);
    process.exitCode = code;
    if (code === 0 || !busy || attempt === ATTEMPTS) break;
    const seconds = parsed.delaySeconds * attempt;
    console.log(`::warning::"${BUSY}" on attempt ${attempt} of ${ATTEMPTS}; trying again in ${seconds}s.`);
    await delay(seconds * 1000);
  }
}
