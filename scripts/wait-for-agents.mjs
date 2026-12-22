#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export const MID_TURN_STATUSES = ['running', 'awaiting_input', 'pending', 'spawning'];

const POLL_MS = 2000;

export async function readMidTurnAgents(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    const marks = MID_TURN_STATUSES.map(() => '?').join(', ');
    return db
      .prepare(
        `SELECT name, status FROM agent_nodes
         WHERE status IN (${marks})
           AND provider <> 'terminal' AND provider NOT LIKE 'terminal:%'
         ORDER BY name`,
      )
      .all(...MID_TURN_STATUSES)
      .map(({ name, status }) => ({ name, status }));
  } finally {
    db.close();
  }
}

const describe = agents =>
  agents
    .map(({ name, status }) => (status === 'awaiting_input' ? `${name} (needs your input)` : name))
    .join(', ');

export async function waitForAgents({ read, minutes, log, pollMs = POLL_MS, now = Date.now, pause = sleep }) {
  const deadline = now() + minutes * 60_000;
  let last = null;
  for (;;) {
    let state;
    try {
      const agents = await read();
      if (agents.length === 0) {
        log('No agent is mid-turn.');
        return true;
      }
      state = `Waiting for ${agents.length} agent(s) to finish: ${describe(agents)}`;
    } catch (error) {
      state = `Could not read agent status: ${error.message}`;
    }
    if (state !== last) log(state);
    last = state;
    if (now() >= deadline) return false;
    await pause(pollMs);
  }
}

async function main(argv) {
  let db;
  let minutes = 30;
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--db') db = argv[i + 1];
    else if (argv[i] === '--minutes') minutes = Number(argv[i + 1]);
    else return 2;
  }
  if (!db || !Number.isFinite(minutes) || minutes < 0) return 2;
  if (!existsSync(db)) {
    console.log(`No database at ${db}, so agent status is unknown.`);
    return 1;
  }
  const idle = await waitForAgents({
    read: () => readMidTurnAgents(db),
    minutes,
    log: line => console.log(line),
  });
  return idle ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
  if (process.exitCode === 2) {
    console.error('Usage: node scripts/wait-for-agents.mjs --db <path> [--minutes <n>]');
  }
}
