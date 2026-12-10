import { mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { browserPlaywrightPlan } from './browser-playwright-plan.mjs';
import {
  finishProductionServer,
  freePort,
  packageBin,
  runNode,
  startServer as startNodeServer,
  waitReady,
} from './production-diagnostics.mjs';

const nodeSuites = {
  api: 'tests/api.test.mjs',
  calibration: 'tests/calibration.test.mjs',
  orchestration: 'tests/orchestration.test.mjs',
  cli: 'tests/cli-live.test.mjs',
};
const suite = process.argv[2];
if (!(suite in nodeSuites) && suite !== 'browser')
  throw Error('Choose api, calibration, orchestration, cli, or browser.');
const root = process.cwd();
await mkdir(resolve(root, '.wrangler'), { recursive: true });
const state = await mkdtemp(resolve(root, '.wrangler', `ci-${suite}-`));
await mkdir(resolve(root, 'outputs', 'ci'), { recursive: true });
const log = createWriteStream(
  resolve(root, 'outputs', 'ci', `${suite}-server.log`),
);
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const env = {
  ...process.env,
  RELAY_CI_STATE: state,
  RELAY_TEST_URL: base,
  WRANGLER_SEND_METRICS: 'false',
  WRANGLER_WRITE_LOGS: 'false',
};

const bin = (name, command) => packageBin(root, name, command);
const run = (args) =>
  runNode(args, { root, env, label: `Command failed: ${args.join(' ')}` });

async function migrate(persistTo) {
  const wrangler = await bin('wrangler');
  const migrations = (await readdir(resolve(root, 'drizzle')))
    .filter((name) => name.endsWith('.sql'))
    .sort();
  if (!migrations.length) throw Error('No database migrations found.');
  for (const migration of migrations) {
    await run([
      wrangler,
      'd1',
      'execute',
      'DB',
      '--local',
      '--config',
      'dist/server/wrangler.json',
      '--persist-to',
      persistTo,
      '--file',
      `drizzle/${migration}`,
    ]);
  }
}

async function startServer() {
  const args = ['dev', '--hostname', '127.0.0.1', '--port', String(port)];
  const server = startNodeServer([await bin('vinext'), ...args], { root, env, log });
  try {
    // A real unauthenticated API response proves both worker startup and routing.
    const ready = await waitReady(server, {
      url: `${base}/api/workspace`,
      status: 401,
      exited: `Development server exited. See outputs/ci/${suite}-server.log.`,
    });
    if (!ready)
      throw Error(
        `Development server did not become ready. See outputs/ci/${suite}-server.log.`,
      );
    return server;
  } catch (error) {
    await stopServer(server);
    throw error;
  }
}

async function waitUntilPortIdle() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const probe = createServer();
    const free = await new Promise((accept) => {
      probe.once('error', () => accept(false));
      probe.listen(port, '127.0.0.1', () => accept(true));
    });
    await new Promise((accept, reject) =>
      probe.close((error) => (error ? reject(error) : accept())),
    );
    if (free) return;
    await delay(50);
  }
  throw Error(`Port ${port} stayed bound after the test server stopped.`);
}

async function stopServer(server) {
  await finishProductionServer(server, null, { timeoutMs: 20_000 });
  await waitUntilPortIdle();
}

async function withFreshDatabase(persistTo, work) {
  env.RELAY_CI_STATE = persistTo;
  await migrate(persistTo);
  const server = await startServer();
  try {
    await work();
  } finally {
    await stopServer(server);
  }
}

const extraArgs = process.argv.slice(3).filter((arg) => arg !== '--');
try {
  if (suite === 'browser') {
    // Operative send consumes one of the ten application starts per owner per
    // UTC day and leaves jobs on D1. A second persist-to keeps the rest of
    // the browser suite's empty-workspace and remaining-capacity assumptions.
    const playwright = await bin('@playwright/test', 'playwright');
    const operativeState =
      extraArgs.length === 0
        ? await mkdtemp(resolve(root, '.wrangler', 'ci-browser-operative-'))
        : state;
    for (const step of browserPlaywrightPlan({
      extraArgs,
      operativeState,
      mainState: state,
    })) {
      if (step.skipOperative) env.RELAY_E2E_SKIP_OPERATIVE = '1';
      else delete env.RELAY_E2E_SKIP_OPERATIVE;
      await withFreshDatabase(step.persistTo, () =>
        run([playwright, 'test', ...step.args]),
      );
    }
  } else {
    await withFreshDatabase(state, () => run([nodeSuites[suite]]));
  }
} finally {
  log.end();
}
