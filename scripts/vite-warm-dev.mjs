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

async function waitForDependencyOptimization(environment) {
  const optimizer = environment.depsOptimizer;
  if (!optimizer) return;
  for (;;) {
    if (optimizer.scanProcessing) {
      await optimizer.scanProcessing;
      continue;
    }
    const pending = Object.values(optimizer.metadata.discovered)
      .map(dep => dep.processing)
      .filter(Boolean);
    if (pending.length === 0) return;
    await Promise.all(pending);
  }
}

const port = Number(process.env.BUILDMESH_E2E_PORT) || null;
const vite = await createServer({ root, clearScreen: false, plugins: [holdUntilWarm], ...(port ? { server: { port, strictPort: true } } : {}) });

await vite.listen();
await vite.environments.client.warmupRequest('/src/main.tsx');
await vite.environments.client.waitForRequestsIdle();
await waitForDependencyOptimization(vite.environments.client);
warmed = true;
for (const next of heldRequests.splice(0)) next();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await vite.close();
    process.exit(0);
  });
}
