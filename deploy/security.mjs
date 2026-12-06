// Limits are shared by every production route. D1 reservations are atomic;
// edge limits only shed bursts and are not used for accounting.
const COUNTER_SQL = `INSERT INTO security_counters (scope, period, used)
  SELECT ?1, ?2, ?3 WHERE ?3 <= ?4
  ON CONFLICT(scope) DO UPDATE SET period = excluded.period,
    used = CASE WHEN security_counters.period = excluded.period
      THEN security_counters.used + excluded.used ELSE excluded.used END
  WHERE excluded.period >= security_counters.period AND (CASE WHEN security_counters.period = excluded.period
    THEN security_counters.used ELSE 0 END) + excluded.used <= ?4
  RETURNING used`;

export function refusal(status, code, error, retryAfter) {
  return Response.json(
    {
      error,
      code,
      ...(code === 'verification_required'
        ? { verification_url: '/security/check' }
        : {}),
    },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}),
      },
    },
  );
}

export async function reserve(db, scope, period, amount, limit) {
  return db.prepare(COUNTER_SQL).bind(scope, period, amount, limit).first();
}

export async function edgeGuard(request, env) {
  // CF-Connecting-IP is trusted only on the Cloudflare gateway, never a
  // forwarded/client identity header. Missing addresses share a bucket.
  const key = request.headers.get('cf-connecting-ip') || 'unknown';
  try {
    const result = await env.EDGE_RATE_LIMITER.limit({ key });
    if (!result.success)
      return refusal(
        429,
        'rate_limited',
        'Too many requests. Try again shortly.',
        60,
      );
  } catch {
    return refusal(503, 'security_unavailable', 'Service unavailable', 60);
  }
  return null;
}

export async function principalKey(request) {
  const owner = request.headers.get('oai-authenticated-user-id');
  if (!owner) throw new Error('Missing verified identity');
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(owner),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export function routePath(request) {
  // Match encoded/trailing-slash aliases before assigning a resource policy.
  return (
    decodeURIComponent(new URL(request.url).pathname)
      .replace(/\/{2,}/g, '/')
      .replace(/\/$/, '') || '/'
  );
}

async function applicationsArm(request, path) {
  if (path !== '/api/applications' || request.method !== 'POST') return false;
  const length = Number(request.headers.get('content-length'));
  if (!Number.isFinite(length) || length <= 0 || length > 4096) return false;
  let body;
  try {
    body = await boundedBody(request.clone(), 256_000);
  } catch (error) {
    return refusal(
      error instanceof RangeError ? 413 : 408,
      'invalid_body',
      'Request is too large or took too long.',
    );
  }
  try {
    return JSON.parse(new TextDecoder().decode(body))?.action === 'arm';
  } catch {
    return false;
  }
}

async function reserveBudgets(db, budgets) {
  for (const [scope, period, amount, limit, retry] of budgets) {
    if (!(await reserve(db, scope, String(period), amount, limit))) {
      return refusal(
        429,
        'usage_limit',
        'Relay usage limit reached. Please try after the reset.',
        retry,
      );
    }
  }
  return null;
}

function pauseRefusal(env, write) {
  const paused =
    env.RELAY_PAUSE === 'all' || (write && env.RELAY_PAUSE === 'writes');
  if (!paused) return null;
  return refusal(
    503,
    'service_paused',
    'Relay is temporarily paused. Please try later.',
    300,
  );
}

/** Day/month work budgets as [scope, period, limit, retryAfterSeconds]. */
function workBudgets(user, now) {
  const day = Math.floor(now / 86_400_000);
  const dayRetry = 86_400 - (Math.floor(now / 1000) % 86_400);
  const date = new Date(now);
  const monthRetry = Math.ceil(
    (Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) - now) / 1000,
  );
  return [
    [`${user}:day`, day, 3_000, dayRetry],
    ['global:day', day, 100_000, dayRetry],
    ['global:month', date.toISOString().slice(0, 7), 2_000_000, monthRetry],
  ];
}

const charge = (budgets, amount) =>
  budgets.map(([scope, period, limit, retry]) => [
    scope,
    period,
    amount,
    limit,
    retry,
  ]);

/** Per-minute route limits plus the remaining work charge after admission. */
function routeBudgets({ user, minute, write, arm, path, work }) {
  const plan = path === '/api/plan';
  const budgets = [];
  if (write && !arm) budgets.push([`${user}:write-minute`, minute, 1, 20, 60]);
  if (plan) budgets.push([`${user}:plan-minute`, minute, 1, 6, 60]);
  if (arm) budgets.push([`${user}:arm-minute`, minute, 1, 6, 60]);
  // Successful mutations/planning reserve nine more work units.
  if (!arm && (write || plan)) budgets.push(...charge(work, 9));
  return budgets;
}

// Human verification is a step-up for sustained writes, not a quota bypass.
async function verificationRefusal(db, user, now) {
  const count = await reserve(
    db,
    `${user}:challenge-hour`,
    String(Math.floor(now / 3_600_000)),
    1,
    1_000_000,
  );
  if (count && count.used <= 20) return null;
  const clearance = await db
    .prepare('SELECT expires FROM security_clearances WHERE owner = ?')
    .bind(user)
    .first();
  if (clearance && clearance.expires > now) return null;
  return refusal(
    403,
    'verification_required',
    'Complete verification at /security/check, then retry your action. Your unsaved work has not been submitted.',
  );
}

export async function usageGuard(request, env, now = Date.now()) {
  const user = await principalKey(request);
  const path = routePath(request);
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  const paused = pauseRefusal(env, write);
  if (paused) return paused;
  const minute = Math.floor(now / 60_000);
  const work = workBudgets(user, now);
  // Admit even classification work before reading a body. Refusals retain this
  // minimum charge.
  const admission = await reserveBudgets(env.DB, [
    [`${user}:minute`, minute, 1, 120, 60],
    ...charge(work, 1),
  ]);
  if (admission) return admission;
  const arm = await applicationsArm(request, path);
  if (arm instanceof Response) return arm;
  const denied = await reserveBudgets(
    env.DB,
    routeBudgets({ user, minute, write, arm, path, work }),
  );
  if (denied) return denied;
  const mutation = write && !arm;
  if (!mutation || path === '/security/check') return null;
  return verificationRefusal(env.DB, user, now);
}

// Read the actual byte stream before parsing; Content-Length alone is not a limit.
export async function boundedBody(request, limit) {
  // Consume up to the actual byte boundary even when Content-Length already
  // proves excess: leaving the upload unread can stall a subsequent request
  // through Wrangler's local proxy. Never trust the declared length alone.
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Body timeout')), 10_000);
  });
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new RangeError('Body too large');
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function bodyGuard(request, env) {
  if (['GET', 'HEAD'].includes(request.method)) return request;
  const limit = routePath(request) === '/api/workspace' ? 2_000_000 : 256_000;
  let body;
  try {
    body = await boundedBody(request, limit);
  } catch (error) {
    return refusal(
      error instanceof RangeError ? 413 : 408,
      'invalid_body',
      'Request is too large or took too long.',
    );
  }
  const user = await principalKey(request);
  // Lifetime input budget also bounds accumulated large text, even across resets.
  if (
    !(await reserve(
      env.DB,
      `${user}:bytes`,
      'lifetime',
      body.byteLength,
      100_000_000,
    ))
  ) {
    return refusal(
      429,
      'storage_limit',
      'Workspace input quota reached. Contact support before importing more data.',
    );
  }
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  return new Request(request, { method: request.method, headers, body });
}
