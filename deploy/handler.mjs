import { accessConfig, authenticatedRequest, authenticatedReadiness } from './access.mjs';
import { edgeGuard, usageGuard, bodyGuard, refusal, routePath } from './security.mjs';
import { captchaPage } from './captcha.mjs';
import { drainBoundedBody } from '../lib/request-origin.ts';

const NO_STORE = { 'cache-control': 'no-store' };
const isRead = (request) => request.method === 'GET' || request.method === 'HEAD';
// Only known static paths bypass durable usage accounting. An asset miss
// still passes through the same guard as every page/API, including new routes.
const isStaticPath = (pathname) =>
  /^\/(?:_next\/static\/|assets\/)/.test(pathname) || pathname === '/favicon.ico';
const AUTH_REDIRECTS = new Map([
  ['/signout-with-chatgpt', '/cdn-cgi/access/logout'],
  ['/signin-with-chatgpt', '/'],
  ['/callback', '/'],
]);
const READINESS_SQL =
  'SELECT (SELECT 1 FROM jobs LIMIT 1), (SELECT 1 FROM security_counters LIMIT 1), (SELECT 1 FROM security_clearances LIMIT 1)';

async function readiness(request, env, keyResolver) {
  try {
    await authenticatedReadiness(request, env, keyResolver);
  } catch {
    return new Response('Unauthorized', { status: 401 });
  }
  try {
    if (!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET_KEY) throw new Error('Verification unavailable');
    await env.DB.prepare(READINESS_SQL).all();
    return Response.json({ status: 'ready', release: env.RELEASE_SHA }, { headers: NO_STORE });
  } catch {
    return new Response('Service unavailable', { status: 503, headers: NO_STORE });
  }
}

function probe(url, request, env, keyResolver) {
  if (request.method !== 'GET') return null;
  if (url.pathname === '/healthz')
    return Response.json({ status: 'ok', release: env.RELEASE_SHA }, { headers: NO_STORE });
  if (url.pathname === '/readyz') return readiness(request, env, keyResolver);
  return null;
}

async function asset(request, env) {
  const found = await env.ASSETS.fetch(request);
  return found.status === 404 ? null : found;
}

/** Usage quotas, CAPTCHA page and body bounds. Returns a refusal or the bounded request. */
async function guarded(request, env) {
  try {
    const denied = await usageGuard(request, env);
    if (denied) return denied;
    if (routePath(request) === '/security/check') return await captchaPage(request, env);
    return await bodyGuard(request, env);
  } catch (error) {
    if (error instanceof URIError) return refusal(400, 'invalid_path', 'Invalid request path.');
    return refusal(503, 'security_unavailable', 'Service unavailable', 60);
  }
}

// The production entry supplies no keyResolver: only the configured Access JWKS is trusted.
// The local integration fixture supplies a generated public key without adding a runtime bypass.
export async function handleRequest(request, env, context, app, keyResolver) {
  const url = new URL(request.url);
  const deny = async (response) => {
    await drainBoundedBody(request);
    return response;
  };
  try { accessConfig(env); } catch {
    return deny(new Response('Service unavailable', { status: 503 }));
  }
  const edgeDenied = await edgeGuard(request, env);
  if (edgeDenied) return deny(edgeDenied);
  const probed = probe(url, request, env, keyResolver);
  if (probed) return probed;
  try {
    request = await authenticatedRequest(request, env, keyResolver);
  } catch {
    return deny(new Response('Unauthorized', { status: 401, headers: NO_STORE }));
  }
  const redirect = AUTH_REDIRECTS.get(url.pathname);
  if (redirect) return deny(Response.redirect(`${url.origin}${redirect}`, 302));
  const staticPath = isStaticPath(url.pathname);
  const staticAsset = isRead(request) && staticPath ? await asset(request, env) : null;
  if (staticAsset) return staticAsset;
  const bounded = await guarded(request, env);
  if (bounded instanceof Response) return deny(bounded);
  request = bounded;
  const page = isRead(request) && !staticPath ? await asset(request, env) : null;
  return page ?? app.fetch(request, env, context);
}
