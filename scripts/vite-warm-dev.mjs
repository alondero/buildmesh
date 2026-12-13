#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let warmed = false;
const heldRequests = [];
const holdUntilWarm = {
  name: 'buildmesh-hold-requests-until-warm',
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (warmed) {
        next();
      } else {
        heldRequests.push(next);
      }
    });
  },
};

const vite = await createServer({ root, clearScreen: false, plugins: [holdUntilWarm] });

await vite.listen();
await vite.environments.client.warmupRequest('/src/main.tsx');
await vite.environments.client.waitForRequestsIdle();
warmed = true;
for (const next of heldRequests.splice(0)) next();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await vite.close();
    process.exit(0);
  });
}
