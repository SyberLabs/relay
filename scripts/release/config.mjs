import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { accessConfig } from '../../deploy/access.mjs';

const LIVE_MODEL = 'gpt-6-astra';
const oneOf = (values) => (value) => values.includes(value ?? '');
const matches = (expression) => (value) => expression.test(value ?? '');

// Checked in order; the first failing rule names the release variable.
const ENV_RULES = [
  [
    'TURNSTILE_SITE_KEY',
    matches(/^[a-zA-Z0-9_-]{3,100}$/),
    'Invalid or missing TURNSTILE_SITE_KEY',
  ],
  ['RELAY_PAUSE', oneOf(['', 'writes', 'all']), 'Invalid RELAY_PAUSE'],
  [
    'RELAY_AGENTS',
    oneOf(['', 'off', 'memory', 'live']),
    'Invalid RELAY_AGENTS',
  ],
];

const ID_RULES = {
  CLOUDFLARE_ACCOUNT_ID: /^[a-f0-9]{32}$/,
  D1_DATABASE_ID:
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,
  WORKER_NAME: /^relay-(staging|production)$/,
  RELEASE_SHA: /^[a-f0-9]{40}$/,
};

function agentsRefusal(env) {
  const live = env.RELAY_AGENTS === 'live';
  if (live && env.RELAY_AGENTS_LIVE !== '1')
    return 'RELAY_AGENTS=live requires RELAY_AGENTS_LIVE=1';
  const model = env.RELAY_AGENTS_MODEL;
  if (model && ![LIVE_MODEL, 'relay-memory'].includes(model))
    return 'Invalid RELAY_AGENTS_MODEL';
  if (live && (model ?? LIVE_MODEL) !== LIVE_MODEL)
    return `Live Agents API allows only ${LIVE_MODEL}`;
  return null;
}

function requireValidEnv(env) {
  accessConfig(env);
  for (const [name, valid, message] of ENV_RULES)
    if (!valid(env[name])) throw new Error(message);
  const agents = agentsRefusal(env);
  if (agents) throw new Error(agents);
  for (const [name, expression] of Object.entries(ID_RULES))
    if (!expression.test(env[name] ?? ''))
      throw new Error(`Invalid or missing ${name}`);
  if (env.D1_DATABASE_ID === '00000000-0000-4000-8000-000000000000')
    throw new Error('Placeholder database forbidden');
}

const isBareHttpsOrigin = (url) =>
  url.protocol === 'https:' &&
  url.pathname === '/' &&
  !url.username &&
  !url.password &&
  !url.port &&
  !url.search &&
  !url.hash &&
  !url.hostname.endsWith('.');

/** @returns {{ hostname: string, workersDev: boolean }} */
function deployTarget(env) {
  const origin = new URL(env.DEPLOY_URL);
  if (!isBareHttpsOrigin(origin))
    throw new Error('DEPLOY_URL must be an HTTPS origin');
  const { hostname } = origin;
  const workersDev =
    hostname === 'workers.dev' || hostname.endsWith('.workers.dev');
  if (!workersDev) return { hostname, workersDev };
  const subdomain = env.WORKERS_DEV_SUBDOMAIN ?? '';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(subdomain))
    throw new Error('Invalid or missing WORKERS_DEV_SUBDOMAIN');
  if (hostname !== `${env.WORKER_NAME}.${subdomain.toLowerCase()}.workers.dev`)
    throw new Error('DEPLOY_URL must be the exact workers.dev origin');
  return { hostname, workersDev };
}

export function releaseConfig(env, build, { bundled = true } = {}) {
  requireValidEnv(env);
  const { hostname, workersDev } = deployTarget(env);
  return {
    name: env.WORKER_NAME,
    account_id: env.CLOUDFLARE_ACCOUNT_ID,
    main: bundled ? './dist/gateway/worker.js' : './deploy/worker.mjs',
    no_bundle: bundled,
    compatibility_date: build.compatibility_date ?? '2026-09-05',
    compatibility_flags: build.compatibility_flags ?? ['nodejs_compat'],
    workers_dev: workersDev,
    preview_urls: false,
    ratelimits: [
      {
        name: 'EDGE_RATE_LIMITER',
        namespace_id: env.WORKER_NAME === 'relay-production' ? '1002' : '1001',
        simple: { limit: 300, period: 60 },
      },
    ],
    ...(workersDev
      ? {}
      : { routes: [{ pattern: hostname, custom_domain: true }] }),
    assets: {
      directory: './dist/client',
      binding: 'ASSETS',
      run_worker_first: true,
    },
    rules: build.rules,
    d1_databases: [
      {
        binding: 'DB',
        database_name: env.WORKER_NAME,
        database_id: env.D1_DATABASE_ID,
        migrations_dir: './drizzle',
      },
    ],
    vars: {
      ACCESS_ISSUER: env.ACCESS_ISSUER,
      ACCESS_AUD: env.ACCESS_AUD,
      RELEASE_SHA: env.RELEASE_SHA,
      TURNSTILE_SITE_KEY: env.TURNSTILE_SITE_KEY ?? '',
      TURNSTILE_HOSTNAME: hostname,
      RELAY_PAUSE: env.RELAY_PAUSE ?? '',
      RELAY_AGENTS: env.RELAY_AGENTS ?? '',
      RELAY_AGENTS_LIVE: env.RELAY_AGENTS_LIVE ?? '',
      RELAY_AGENTS_MODEL: env.RELAY_AGENTS_MODEL ?? LIVE_MODEL,
    },
    observability: { enabled: true, head_sampling_rate: 0.1 },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const build = JSON.parse(readFileSync('dist/server/wrangler.json', 'utf8'));
  writeFileSync(
    'wrangler.release.json',
    JSON.stringify(releaseConfig(process.env, build), null, 2) + '\n',
  );
}
