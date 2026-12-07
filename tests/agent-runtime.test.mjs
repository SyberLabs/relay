import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  actOnApplication,
  armPreparation,
  changeApplicationPolicy,
  inspectApplication,
} from '../lib/application-automation.ts';
import {
  AGENT_FUNCTION_TOOLS,
  FORBIDDEN_AGENT_TOOLS,
} from '../lib/agent-runtime-tools.ts';
import { AgentRuntimeRefusal } from '../lib/agent-runtime.ts';
import {
  answerAgentSession,
  cancelAgentSession,
  continueAgentSession,
  getAgentSession,
  startAgentSession,
  syncAgentSession,
} from '../lib/agent-runtime-control.ts';
import {
  assertAgentsUrl,
  openaiSessionBody,
} from '../lib/agent-runtime-openai.ts';
import { createScriptedRuntime } from './fixtures/scripted-agent-runtime.ts';
import { agentParkCopy } from '../lib/agent-runtime-view.ts';

const now = '2026-09-11T12:00:00.000Z';
// Live admission (with a 1-cent turn reservation so caps never bite) plus the
// scripted runtime injected in place of OpenAI.
const scriptedEnv = {
  RELAY_AGENTS: 'live',
  RELAY_AGENTS_LIVE: '1',
  OPENAI_API_KEY: 'sk-fictional-key-1234567890',
  RELAY_AGENTS_RESERVE_CENTS: '1',
};
const scripted = { runtime: createScriptedRuntime };

function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of readdirSync('drizzle')
    .filter((f) => f.endsWith('.sql'))
    .sort())
    sqlite.exec(readFileSync(`drizzle/${f}`, 'utf8'));
  let pending = Promise.resolve();
  const db = {
    sqlite,
    prepare(sql) {
      const s = sqlite.prepare(sql);
      const bound = (args) => {
        const params = sql.includes('?1')
          ? [Object.fromEntries(args.map((v, i) => [String(i + 1), v]))]
          : args;
        return {
          async first() {
            return s.get(...params) || null;
          },
          async all() {
            return { results: s.all(...params) };
          },
          async run() {
            return { meta: s.run(...params) };
          },
        };
      };
      return { bind: (...args) => bound(args), ...bound([]) };
    },
    batch(statements) {
      const work = pending.then(async () => {
        sqlite.exec('BEGIN');
        try {
          const out = [];
          for (const s of statements) out.push(await s.run());
          sqlite.exec('COMMIT');
          return out;
        } catch (e) {
          sqlite.exec('ROLLBACK');
          throw e;
        }
      });
      pending = work.catch(() => {});
      return work;
    },
  };
  for (const owner of ['alice', 'bob'])
    for (let i = 0; i < 12; i++)
      sqlite
        .prepare(
          "INSERT INTO jobs (id,owner,job_key,name,url,status,version,updated) VALUES (?,?,?,?,?,'Held',1,?)",
        )
        .run(
          `${owner}-${i}`,
          owner,
          `job-${i}`,
          `Fictional role ${i}`,
          `https://employer.example/jobs/${i}`,
          now,
        );
  return db;
}

async function policy(db, owner = 'alice') {
  await changeApplicationPolicy(
    db,
    owner,
    {
      version: 0,
      enabled: true,
      review: 'all',
      jobs: Array.from({ length: 12 }, (_, i) => `${owner}-${i}`),
      maximum: 12,
      expires: '2026-10-11T12:00:00.000Z',
    },
    now,
  );
}

function begins(db) {
  return db.sqlite
    .prepare(
      "SELECT COUNT(*) c FROM application_operations WHERE state IN ('executing','submitted')",
    )
    .get().c;
}

void test('forbidden authority tools are never registered', () => {
  const names = AGENT_FUNCTION_TOOLS.map((tool) => tool.name);
  assert.deepEqual(names, [
    'relay_read_job',
    'relay_request_answer',
    'relay_prepare_application',
    'relay_record_progress',
  ]);
  for (const name of FORBIDDEN_AGENT_TOOLS)
    assert.ok(!names.includes(name), name);
  const body = openaiSessionBody({
    model: 'gpt-6-astra',
    text: 'Prepare this job.',
    tools: AGENT_FUNCTION_TOOLS,
  });
  assert.equal(body.environment.type, 'none');
  assert.equal(Object.hasOwn(body, 'stream'), false);
  assert.ok(!JSON.stringify(body).includes('openai_hosted'));
  assert.ok(!JSON.stringify(body).includes('self_hosted'));
  assert.ok(!JSON.stringify(body).includes('web_search'));
  assert.ok(!JSON.stringify(body).includes('"mcp"'));
  assert.ok(
    !body.agent.tools.some((tool) => FORBIDDEN_AGENT_TOOLS.includes(tool.name)),
  );
  assert.throws(
    () => assertAgentsUrl('https://employer.example/apply'),
    /not allowed/,
  );
  assert.throws(
    () =>
      assertAgentsUrl('https://api.openai.com.evil.example/v1/agents/sessions'),
    /not allowed/,
  );
});

void test('kill switch, pause, and live-without-opt-in never call upstream', async () => {
  const db = database();
  let fetches = 0;
  const fetch = async () => {
    fetches += 1;
    return new Response('{}');
  };
  await assert.rejects(
    () =>
      startAgentSession(
        db,
        'alice',
        { job: 'alice-0' },
        { RELAY_AGENTS: '' },
        now,
        { fetch },
      ),
    /off/i,
  );
  await assert.rejects(
    () =>
      startAgentSession(
        db,
        'alice',
        { job: 'alice-0' },
        { RELAY_AGENTS: 'live', OPENAI_API_KEY: 'sk-fictional-key-1234567890' },
        now,
        { fetch },
      ),
    /not enabled/i,
  );
  await assert.rejects(
    () =>
      startAgentSession(
        db,
        'alice',
        { job: 'alice-0' },
        {
          RELAY_AGENTS: 'live',
          RELAY_AGENTS_LIVE: '1',
          OPENAI_API_KEY: 'short',
        },
        now,
        { fetch },
      ),
    /not configured/i,
  );
  await assert.rejects(
    () =>
      startAgentSession(
        db,
        'alice',
        { job: 'alice-0' },
        { ...scriptedEnv, RELAY_PAUSE: 'all' },
        now,
        { fetch },
      ),
    /paused/i,
  );
  assert.equal(fetches, 0);
  assert.equal(
    db.sqlite.prepare('SELECT COUNT(*) c FROM agent_sessions').get().c,
    0,
  );
  db.sqlite.close();
});

void test('the retired memory mode is refused without fetching', async () => {
  const db = database();
  await policy(db);
  let fetches = 0;
  const fetch = async () => {
    fetches += 1;
    return new Response('{}');
  };
  await assert.rejects(
    () =>
      startAgentSession(
        db,
        'alice',
        { job: 'alice-0' },
        { RELAY_AGENTS: 'memory', OPENAI_API_KEY: 'sk-fictional-key-1234567890' },
        now,
        { fetch },
      ),
    /Invalid agent runtime mode/,
  );
  assert.equal(fetches, 0);
  db.sqlite.close();
});

void test('a stored session from the retired memory runtime loads and cancels without a provider call', async () => {
  const db = database();
  await policy(db);
  db.sqlite
    .prepare(
      `INSERT INTO agent_sessions (id,owner,job_id,provider,provider_session_id,status,capabilities,provider_state,turn_id,created,updated)
       VALUES ('legacy-1','alice','alice-0','memory','mem_legacy','in_progress','[]','{"phase":"await_read"}','turn_1',?,?)`,
    )
    .run(now, now);
  let fetches = 0;
  const deps = {
    fetch: async () => {
      fetches += 1;
      return new Response('{}');
    },
  };
  const loaded = await getAgentSession(db, 'alice', 'alice-0', scriptedEnv, now);
  assert.equal(loaded.session.session_id, 'legacy-1');
  assert.equal(loaded.session.provider, 'memory');
  await assert.rejects(
    () => syncAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, deps),
    (err) => err.status === 409 && /retired runtime/.test(err.message),
  );
  const cancelled = await cancelAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    deps,
  );
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(fetches, 0);
  db.sqlite.close();
});

void test('session binds owner and job; other owners cannot read it', async () => {
  const db = database();
  await policy(db);
  const started = await startAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    scripted,
  );
  assert.equal(started.job_id, 'alice-0');
  assert.equal(started.park?.kind, 'answer');
  assert.equal(started.park?.name, 'relay_request_answer');
  assert.equal(started.begin, false);
  await assert.rejects(
    () => startAgentSession(db, 'alice', { job: 'bob-0' }, scriptedEnv, now, scripted),
    (err) => {
      assert.equal(err.status, 404);
      return true;
    },
  );
  await assert.rejects(
    () => getAgentSession(db, 'bob', 'alice-0', scriptedEnv, now, scripted),
    (err) => {
      assert.equal(err.status, 404);
      return true;
    },
  );
  const again = await getAgentSession(db, 'alice', 'alice-0', scriptedEnv, now, scripted);
  assert.equal(again.session.session_id, started.session_id);
  assert.equal(again.session.park.turn_id, started.park.turn_id);
  assert.equal(again.session.park.call_id, started.park.call_id);
  db.sqlite.close();
});

void test('disconnect then human answer resumes the same turn and does not verify', async () => {
  const db = database();
  await policy(db);
  const started = await startAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    scripted,
  );
  const recovered = await getAgentSession(
    db,
    'alice',
    'alice-0',
    scriptedEnv,
    now,
    scripted,
  );
  assert.equal(recovered.session.park.call_id, started.park.call_id);
  await assert.rejects(
    () =>
      answerAgentSession(
        db,
        'alice',
        { job: 'alice-0', answer: 'Yes', remember: true },
        scriptedEnv,
        now,
        scripted,
      ),
    /remember:true/i,
  );
  await assert.rejects(
    () =>
      answerAgentSession(
        db,
        'alice',
        { job: 'alice-0', answer: 'Yes', verify: true },
        scriptedEnv,
        now,
        scripted,
      ),
    /cannot verify/i,
  );
  const answered = await answerAgentSession(
    db,
    'alice',
    { job: 'alice-0', answer: 'Yes, authorized to work in the United States.' },
    scriptedEnv,
    now,
    scripted,
  );
  const fact = db.sqlite
    .prepare(
      "SELECT status,field_key,claim FROM profile_facts WHERE owner='alice'",
    )
    .get();
  assert.equal(fact.status, 'Proposed');
  assert.equal(fact.field_key, 'work_authorization.us');
  assert.ok(!/Verified/.test(fact.status));
  assert.equal(answered.park?.kind, 'authorization');
  assert.equal(answered.begin, false);
  assert.equal(begins(db), 0);
  db.sqlite.close();
});

void test('prepare freezes a digest; continue after Accept does not invalidate begin', async () => {
  const db = database();
  await policy(db);
  await startAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted);
  const parked = await answerAgentSession(
    db,
    'alice',
    { job: 'alice-0', answer: 'Yes, authorized.' },
    scriptedEnv,
    now,
    scripted,
  );
  assert.equal(parked.park?.kind, 'authorization');
  assert.ok(parked.operation_id);
  assert.ok(parked.digest);
  const op = db.sqlite
    .prepare('SELECT state,digest FROM application_operations WHERE id=?')
    .get(parked.operation_id);
  assert.equal(op.state, 'proposed');
  assert.equal(op.digest, parked.digest);
  await assert.rejects(
    () => continueAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted),
    /Human acceptance/i,
  );
  assert.equal(begins(db), 0);
  const inspect = await inspectApplication(db, 'alice', 'alice-0', now);
  await armPreparation(
    db,
    'alice',
    {
      job: 'alice-0',
      id: parked.operation_id,
      actor: 'Fictional applying agent',
      preparation_revision: inspect.preparation_revision,
    },
    now,
  );
  await actOnApplication(
    db,
    'alice',
    { id: parked.operation_id, digest: parked.digest, action: 'approve' },
    now,
  );
  const continued = await continueAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    scripted,
  );
  const job = db.sqlite
    .prepare("SELECT version,blocker FROM jobs WHERE id='alice-0'")
    .get();
  assert.equal(job.version, 1);
  assert.equal(job.blocker, '');
  assert.equal(continued.begin, false);
  assert.equal(continued.park, null);
  assert.equal(continued.status, 'idle');
  assert.equal(begins(db), 0);
  assert.equal(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) c FROM events WHERE owner='alice' AND kind='Agent progress'",
      )
      .get().c,
    1,
  );
  assert.equal(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) c FROM events WHERE owner='alice' AND kind='Progress saved'",
      )
      .get().c,
    0,
  );
  const began = await actOnApplication(
    db,
    'alice',
    { id: parked.operation_id, digest: parked.digest, action: 'begin' },
    now,
  );
  assert.equal(began.operation.state, 'executing');
  assert.equal(began.execute, true);
  assert.equal(begins(db), 1);
  await assert.rejects(
    () =>
      actOnApplication(
        db,
        'alice',
        { id: parked.operation_id, digest: parked.digest, action: 'begin' },
        now,
      ),
    /permission|cannot|already/i,
  );
  assert.equal(begins(db), 1);
  db.sqlite.close();
});

void test('agent progress preserves an existing job blocker', async () => {
  const db = database();
  await policy(db);
  await startAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted);
  const parked = await answerAgentSession(
    db,
    'alice',
    { job: 'alice-0', answer: 'Yes, authorized.' },
    scriptedEnv,
    now,
    scripted,
  );
  const inspect = await inspectApplication(db, 'alice', 'alice-0', now);
  await armPreparation(
    db,
    'alice',
    {
      job: 'alice-0',
      id: parked.operation_id,
      actor: 'Fictional applying agent',
      preparation_revision: inspect.preparation_revision,
    },
    now,
  );
  await actOnApplication(
    db,
    'alice',
    { id: parked.operation_id, digest: parked.digest, action: 'approve' },
    now,
  );
  db.sqlite
    .prepare(
      "UPDATE jobs SET blocker='Waiting on a transcript' WHERE id='alice-0'",
    )
    .run();
  await continueAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted);
  const job = db.sqlite
    .prepare("SELECT version,blocker FROM jobs WHERE id='alice-0'")
    .get();
  assert.equal(job.version, 1);
  assert.equal(job.blocker, 'Waiting on a transcript');
  await assert.rejects(
    () =>
      actOnApplication(
        db,
        'alice',
        { id: parked.operation_id, digest: parked.digest, action: 'begin' },
        now,
      ),
    /permission/i,
  );
  assert.equal(begins(db), 0);
  db.sqlite.close();
});

void test('uncertain prepare does not retry the freeze', async () => {
  const db = database();
  await policy(db);
  await startAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted);
  const parked = await answerAgentSession(
    db,
    'alice',
    { job: 'alice-0', answer: 'Yes' },
    scriptedEnv,
    now,
    scripted,
  );
  db.sqlite
    .prepare(
      "UPDATE agent_tool_calls SET status='uncertain' WHERE owner='alice' AND name='relay_prepare_application'",
    )
    .run();
  const operations = db.sqlite
    .prepare('SELECT COUNT(*) c FROM application_operations')
    .get().c;
  await assert.rejects(
    () => continueAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted),
    /waiting|uncertain|Human/i,
  );
  assert.equal(
    db.sqlite.prepare('SELECT COUNT(*) c FROM application_operations').get().c,
    operations,
  );
  const same = await startAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    scripted,
  );
  assert.equal(same.session_id, parked.session_id);
  assert.equal(
    db.sqlite.prepare('SELECT COUNT(*) c FROM application_operations').get().c,
    operations,
  );
  db.sqlite.close();
});

void test('cancel stops the session; park copy names human work', () => {
  const copy = agentParkCopy(
    {
      session_id: 's',
      job_id: 'alice-0',
      provider: 'openai',
      status: 'requires_action',
      turn_id: 'turn_1',
      park: {
        kind: 'answer',
        turn_id: 'turn_1',
        call_id: 'call_2',
        name: 'relay_request_answer',
        arguments: { question: 'Work authorization?' },
      },
      operation_id: null,
      digest: null,
      authorized: false,
      begin: false,
      capabilities: [],
    },
    'Fictional role 0',
  );
  assert.equal(copy.title, 'Agent needs your answer');
  const ready = agentParkCopy(
    {
      session_id: 's',
      job_id: 'alice-0',
      provider: 'openai',
      status: 'requires_action',
      turn_id: 'turn_1',
      park: {
        kind: 'authorization',
        turn_id: 'turn_1',
        call_id: 'call_3',
        name: 'relay_prepare_application',
        arguments: {},
      },
      operation_id: 'op',
      digest: 'abc',
      authorized: false,
      begin: false,
      capabilities: [],
    },
    'Fictional role 0',
  );
  assert.match(ready.title, /Ready to submit/);
  const working = agentParkCopy(
    {
      session_id: 's',
      job_id: 'alice-0',
      provider: 'openai',
      status: 'in_progress',
      turn_id: 'turn_1',
      park: null,
      operation_id: null,
      digest: null,
      authorized: false,
      begin: false,
      capabilities: [],
    },
    'Fictional role 0',
  );
  assert.equal(working.title, 'Agent is working');
  assert.equal(working.action, 'working');
  const cancelledPark = agentParkCopy(
    {
      session_id: 's',
      job_id: 'alice-0',
      provider: 'openai',
      status: 'cancelled',
      turn_id: 'turn_1',
      park: {
        kind: 'authorization',
        turn_id: 'turn_1',
        call_id: 'call_3',
        name: 'relay_prepare_application',
        arguments: {},
      },
      operation_id: 'op',
      digest: 'abc',
      authorized: true,
      begin: false,
      capabilities: [],
    },
    'Fictional role 0',
  );
  assert.equal(cancelledPark.title, 'Agent session cancelled');
  assert.equal(cancelledPark.action, 'start');
});

void test('cancel is owner-scoped and does not begin', async () => {
  const db = database();
  await policy(db);
  await startAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted);
  const cancelled = await cancelAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    scripted,
  );
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(begins(db), 0);
  db.sqlite.close();
});

void test('cancel closes pending prepare; continue and park copy stay cancelled', async () => {
  const db = database();
  await policy(db);
  await startAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted);
  const parked = await answerAgentSession(
    db,
    'alice',
    { job: 'alice-0', answer: 'Yes, authorized.' },
    scriptedEnv,
    now,
    scripted,
  );
  const inspect = await inspectApplication(db, 'alice', 'alice-0', now);
  await armPreparation(
    db,
    'alice',
    {
      job: 'alice-0',
      id: parked.operation_id,
      actor: 'Fictional applying agent',
      preparation_revision: inspect.preparation_revision,
    },
    now,
  );
  await actOnApplication(
    db,
    'alice',
    { id: parked.operation_id, digest: parked.digest, action: 'approve' },
    now,
  );
  const cancelled = await cancelAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    scripted,
  );
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.park, null);
  assert.equal(agentParkCopy(cancelled, 'Fictional role 0').action, 'start');
  assert.equal(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) c FROM agent_tool_calls WHERE session_id=? AND status='pending'",
      )
      .get(cancelled.session_id).c,
    0,
  );
  await assert.rejects(
    () => continueAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted),
    /cancelled/i,
  );
  assert.equal(begins(db), 0);
  db.sqlite.close();
});

void test('placeholder live session does not fetch on sync or cancel', async () => {
  const db = database();
  await policy(db);
  db.sqlite
    .prepare(
      `INSERT INTO agent_sessions (id,owner,job_id,provider,provider_session_id,status,capabilities,provider_state,turn_id,created,updated)
       VALUES ('s-pending','alice','alice-0','openai','pending_s-pending','queued','[]','','',?,?)`,
    )
    .run(now, now);
  const live = {
    RELAY_AGENTS: 'live',
    RELAY_AGENTS_LIVE: '1',
    OPENAI_API_KEY: 'sk-fictional-key-1234567890',
  };
  let fetches = 0;
  const fetch = async () => {
    fetches += 1;
    return new Response('{}');
  };
  const synced = await syncAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    live,
    now,
    { fetch },
  );
  assert.equal(synced.status, 'queued');
  assert.equal(fetches, 0);
  const cancelled = await cancelAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    live,
    now,
    { fetch },
  );
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(fetches, 0);
  db.sqlite.close();
});

void test('live create persists the provider id before settle failure', async () => {
  const db = database();
  await policy(db);
  const live = {
    RELAY_AGENTS: 'live',
    RELAY_AGENTS_LIVE: '1',
    OPENAI_API_KEY: 'sk-fictional-key-1234567890',
  };
  const fetch = async (url, init) => {
    assertAgentsUrl(typeof url === 'string' ? url : '');
    if (String(init?.method || 'GET').toUpperCase() === 'POST') {
      return new Response(
        JSON.stringify({ id: 'agt_persist', status: 'in_progress' }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('no', { status: 502 });
  };
  await assert.rejects(
    () =>
      startAgentSession(db, 'alice', { job: 'alice-0' }, live, now, {
        fetch,
      }),
    /unavailable/i,
  );
  const row = db.sqlite
    .prepare('SELECT provider_session_id,status FROM agent_sessions')
    .get();
  assert.equal(row.provider_session_id, 'agt_persist');
  assert.equal(row.status, 'failed');
  db.sqlite.close();
});

void test('placeholder cancel survives a late create response', async () => {
  const db = database();
  await policy(db);
  const live = {
    RELAY_AGENTS: 'live',
    RELAY_AGENTS_LIVE: '1',
    OPENAI_API_KEY: 'sk-fictional-key-1234567890',
  };
  let releaseCreate;
  const createHeld = new Promise((resolve) => {
    releaseCreate = resolve;
  });
  let signalCreate;
  const createStarted = new Promise((resolve) => {
    signalCreate = resolve;
  });
  const calls = [];
  const fetch = async (url, init) => {
    const target = String(url);
    const method = String(init?.method || 'GET').toUpperCase();
    assertAgentsUrl(target);
    calls.push({
      url: target,
      method,
      body: init?.body ? JSON.parse(init.body) : null,
    });
    if (method === 'POST' && target.endsWith('/agents/sessions')) {
      signalCreate();
      await createHeld;
      return new Response(JSON.stringify({ id: 'agt_late', status: 'idle' }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'POST' && target.includes('/events')) {
      return new Response(
        JSON.stringify({ id: 'agt_late', status: 'cancelled' }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ id: 'agt_late', status: 'cancelled' }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  const started = startAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    live,
    now,
    { fetch },
  );
  await createStarted;
  const pending = db.sqlite
    .prepare('SELECT status,provider_session_id FROM agent_sessions')
    .get();
  assert.equal(pending.status, 'queued');
  assert.match(pending.provider_session_id, /^pending_/);
  const cancelled = await cancelAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    live,
    now,
    { fetch },
  );
  assert.equal(cancelled.status, 'cancelled');
  releaseCreate();
  const finished = await started;
  assert.equal(finished.status, 'cancelled');
  const row = db.sqlite
    .prepare('SELECT status,provider_session_id FROM agent_sessions')
    .get();
  assert.equal(row.status, 'cancelled');
  assert.equal(row.provider_session_id, 'agt_late');
  assert.equal(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) c FROM agent_sessions WHERE owner='alice' AND status IN ('queued','in_progress')",
      )
      .get().c,
    0,
  );
  const lateCancel = calls.find(
    (c) =>
      c.method === 'POST' &&
      String(c.url).includes('/sessions/agt_late/events') &&
      c.body?.events?.[0]?.type === 'agent.session.input.cancel',
  );
  assert.ok(lateCancel);
  db.sqlite.close();
});

void test('session and tool-call storage caps abort extra inserts', () => {
  const db = database();
  const insertSession = db.sqlite.prepare(
    `INSERT INTO agent_sessions (id,owner,job_id,provider,provider_session_id,status,capabilities,provider_state,turn_id,created,updated)
     VALUES (?,?,?,'openai',?,'idle','[]','','',?,?)`,
  );
  for (let i = 0; i < 50; i++)
    insertSession.run(`s${i}`, 'alice', 'alice-0', `mem-${i}`, now, now);
  assert.throws(
    () => insertSession.run('s50', 'alice', 'alice-0', 'mem-50', now, now),
    /storage limit/i,
  );
  const insertCall = db.sqlite.prepare(
    `INSERT INTO agent_tool_calls (id,owner,session_id,turn_id,call_id,name,arguments,status,result,side_effect,created,updated)
     VALUES (?,?,?,'turn','call-'||?,'relay_read_job','{}','pending','','none',?,?)`,
  );
  for (let i = 0; i < 500; i++)
    insertCall.run(`c${i}`, 'alice', 's0', String(i), now, now);
  assert.throws(
    () => insertCall.run('c500', 'alice', 's0', '500', now, now),
    /storage limit/i,
  );
  db.sqlite.close();
});

void test('one active owner turn is unique; overlapping starts insert once', async () => {
  const db = database();
  const insertQueued = db.sqlite.prepare(
    `INSERT INTO agent_sessions (id,owner,job_id,provider,provider_session_id,status,capabilities,provider_state,turn_id,created,updated)
     VALUES (?,?,?,'openai',?,'queued','[]','','',?,?)`,
  );
  insertQueued.run('q1', 'alice', 'alice-0', 'mem-q1', now, now);
  assert.throws(
    () => insertQueued.run('q2', 'alice', 'alice-1', 'mem-q2', now, now),
    /UNIQUE constraint failed/i,
  );
  insertQueued.run('q-bob', 'bob', 'bob-0', 'mem-bob', now, now);
  db.sqlite
    .prepare("UPDATE agent_sessions SET status='idle' WHERE id='q1'")
    .run();
  insertQueued.run('q3', 'alice', 'alice-1', 'mem-q3', now, now);
  db.sqlite.close();
});

void test('live start reserves maximum cents before fetch; exhausted budget does not fetch', async () => {
  const db = database();
  await policy(db);
  const live = {
    RELAY_AGENTS: 'live',
    RELAY_AGENTS_LIVE: '1',
    OPENAI_API_KEY: 'sk-fictional-key-1234567890',
  };
  let fetches = 0;
  const fetch = async (url) => {
    fetches += 1;
    assertAgentsUrl(typeof url === 'string' ? url : '');
    return new Response(
      JSON.stringify({ id: 'agt_fictional', status: 'idle' }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  await startAgentSession(db, 'alice', { job: 'alice-0' }, live, now, {
    fetch,
  });
  assert.ok(fetches >= 1);
  assert.equal(
    db.sqlite
      .prepare(
        "SELECT used FROM security_counters WHERE scope='agents_usd:global:day'",
      )
      .get().used,
    50,
  );
  const db2 = database();
  await policy(db2);
  const day = String(Math.floor(Date.parse(now) / 86_400_000));
  db2.sqlite
    .prepare(
      "INSERT INTO security_counters (scope,period,used) VALUES ('agents_usd:global:day',?,1000)",
    )
    .run(day);
  let blocked = 0;
  await assert.rejects(
    () =>
      startAgentSession(db2, 'alice', { job: 'alice-0' }, live, now, {
        fetch: async () => {
          blocked += 1;
          return new Response('{}');
        },
      }),
    /cost limit/i,
  );
  assert.equal(blocked, 0);
  assert.equal(
    db2.sqlite.prepare('SELECT COUNT(*) c FROM agent_sessions').get().c,
    0,
  );
  db.sqlite.close();
  db2.sqlite.close();
});

void test('zero live reservation refuses start and resume without fetch', async () => {
  const db = database();
  await policy(db);
  const liveZero = {
    RELAY_AGENTS: 'live',
    RELAY_AGENTS_LIVE: '1',
    OPENAI_API_KEY: 'sk-fictional-key-1234567890',
    RELAY_AGENTS_RESERVE_CENTS: '0',
  };
  let fetches = 0;
  const fetch = async () => {
    fetches += 1;
    return new Response('{}');
  };
  await assert.rejects(
    () =>
      startAgentSession(db, 'alice', { job: 'alice-0' }, liveZero, now, {
        fetch,
      }),
    (err) =>
      err instanceof AgentRuntimeRefusal &&
      /reservation/i.test(err.message) &&
      err.status === 503,
  );
  assert.equal(fetches, 0);
  assert.equal(
    db.sqlite.prepare('SELECT COUNT(*) c FROM agent_sessions').get().c,
    0,
  );
  const db2 = database();
  db2.sqlite
    .prepare(
      `INSERT INTO agent_sessions (id,owner,job_id,provider,provider_session_id,status,capabilities,provider_state,turn_id,created,updated)
       VALUES ('s-zero','alice','alice-0','openai','agt_zero','in_progress','[]','','',?,?)`,
    )
    .run(now, now);
  await assert.rejects(
    () =>
      syncAgentSession(db2, 'alice', { job: 'alice-0' }, liveZero, now, {
        fetch,
      }),
    (err) =>
      err instanceof AgentRuntimeRefusal &&
      /reservation/i.test(err.message) &&
      err.status === 503,
  );
  assert.equal(fetches, 0);
  db.sqlite.close();
  db2.sqlite.close();
});

void test('sync retrieves a live in_progress session without beginning', async () => {
  const db = database();
  await policy(db);
  db.sqlite
    .prepare(
      `INSERT INTO agent_sessions (id,owner,job_id,provider,provider_session_id,status,capabilities,provider_state,turn_id,created,updated)
       VALUES ('s-live','alice','alice-0','openai','agt_sync','in_progress','[]','','',?,?)`,
    )
    .run(now, now);
  let fetches = 0;
  const view = await syncAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    {
      RELAY_AGENTS: 'live',
      RELAY_AGENTS_LIVE: '1',
      OPENAI_API_KEY: 'sk-fictional-key-1234567890',
    },
    now,
    {
      fetch: async (url) => {
        fetches += 1;
        assertAgentsUrl(typeof url === 'string' ? url : '');
        return new Response(
          JSON.stringify({
            id: 'agt_sync',
            status: 'requires_action',
            required_actions: [
              {
                type: 'function_call',
                turn_id: 'turn_s',
                call_id: 'call_s',
                name: 'relay_request_answer',
                arguments: { question: 'Work authorization?' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    },
  );
  assert.equal(view.park?.kind, 'answer');
  assert.equal(view.park?.call_id, 'call_s');
  assert.equal(view.begin, false);
  assert.equal(fetches, 1);
  assert.equal(begins(db), 0);
  db.sqlite.close();
});

void test('queued start is refused; parked start is idempotent', async () => {
  const db = database();
  await policy(db);
  db.sqlite
    .prepare(
      `INSERT INTO agent_sessions (id,owner,job_id,provider,provider_session_id,status,capabilities,provider_state,turn_id,created,updated)
       VALUES ('queued-1','alice','alice-0','openai','scripted-q','queued','[]','','',?,?)`,
    )
    .run(now, now);
  await assert.rejects(
    () => startAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted),
    /already in progress/i,
  );
  db.sqlite
    .prepare(
      "UPDATE agent_sessions SET status='requires_action' WHERE id='queued-1'",
    )
    .run();
  const parked = await startAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    scripted,
  );
  assert.equal(parked.session_id, 'queued-1');
  db.sqlite.close();
});

void test('concurrent starts claim at most one active owner turn', async () => {
  const db = database();
  await policy(db);
  const original = db.prepare.bind(db);
  let waiting = 0;
  let release;
  const go = new Promise((resolve) => {
    release = resolve;
  });
  db.prepare = (sql) => {
    const stmt = original(sql);
    if (!String(sql).includes('INSERT INTO agent_sessions')) return stmt;
    return {
      bind(...args) {
        const bound = stmt.bind(...args);
        return {
          async first() {
            return bound.first();
          },
          async all() {
            return bound.all();
          },
          async run() {
            waiting += 1;
            if (waiting >= 2) release();
            await go;
            return bound.run();
          },
        };
      },
    };
  };
  const results = await Promise.allSettled([
    startAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted),
    startAgentSession(db, 'alice', { job: 'alice-1' }, scriptedEnv, now, scripted),
  ]);
  const fulfilled = results.filter((row) => row.status === 'fulfilled');
  const rejected = results.filter((row) => row.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].reason), /already in progress/i);
  assert.equal(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) c FROM agent_sessions WHERE owner='alice' AND status IN ('queued','in_progress','requires_action','idle')",
      )
      .get().c,
    1,
  );
  assert.equal(waiting, 2);
  db.sqlite.close();
});

void test('sync on a parked session does not call OpenAI', async () => {
  const db = database();
  await policy(db);
  await startAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted);
  let fetches = 0;
  const fetched = await syncAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    scriptedEnv,
    now,
    {
      fetch: async () => {
        fetches += 1;
        return new Response('{}');
      },
    },
  );
  assert.equal(fetched.park?.kind, 'answer');
  assert.equal(fetches, 0);
  db.sqlite.close();
});

void test('live forbidden begin tool is returned as an error and does not begin', async () => {
  const db = database();
  await policy(db);
  const live = {
    RELAY_AGENTS: 'live',
    RELAY_AGENTS_LIVE: '1',
    OPENAI_API_KEY: 'sk-fictional-key-1234567890',
  };
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({
      url: String(url),
      method: init.method,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (String(url).endsWith('/agents/sessions') && init.method === 'POST') {
      return new Response(
        JSON.stringify({
          id: 'agt_begin',
          status: 'requires_action',
          required_actions: [
            {
              type: 'function_call',
              turn_id: 'turn_b',
              call_id: 'call_b',
              name: 'begin',
              arguments: { execute: true },
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('/events')) {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ id: 'agt_begin', status: 'idle' }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  const view = await startAgentSession(
    db,
    'alice',
    { job: 'alice-0' },
    live,
    now,
    { fetch },
  );
  assert.equal(view.begin, false);
  assert.equal(begins(db), 0);
  const result = calls.find((c) => String(c.url).includes('/events'));
  assert.equal(result.body.events[0].success, false);
  assert.match(result.body.events[0].error, /not allowed/i);
  db.sqlite.close();
});

void test('live environment_connection is refused without connecting a sandbox', async () => {
  const db = database();
  await policy(db);
  const live = {
    RELAY_AGENTS: 'live',
    RELAY_AGENTS_LIVE: '1',
    OPENAI_API_KEY: 'sk-fictional-key-1234567890',
  };
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({
      url: String(url),
      method: init.method,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (String(url).endsWith('/agents/sessions') && init.method === 'POST') {
      return new Response(
        JSON.stringify({
          id: 'agt_env',
          status: 'requires_action',
          required_actions: [
            {
              type: 'environment_connection',
              turn_id: 'turn_e',
              call_id: 'call_e',
              environment_id: 'env_hosted',
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('/events')) {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({ id: 'agt_env', status: 'cancelled' }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  await assert.rejects(
    () =>
      startAgentSession(db, 'alice', { job: 'alice-0' }, live, now, {
        fetch,
      }),
    /environment connections are refused/i,
  );
  assert.equal(begins(db), 0);
  const cancel = calls.find(
    (c) =>
      String(c.url).includes('/events') &&
      c.body?.events?.[0]?.type === 'agent.session.input.cancel',
  );
  assert.ok(cancel);
  assert.equal(
    db.sqlite
      .prepare("SELECT status FROM agent_sessions WHERE owner='alice'")
      .get().status,
    'failed',
  );
  db.sqlite.close();
});

for (const sameJob of [false, true]) {
  void test(`scripted sessions isolate prior tool results for ${sameJob ? 'the same' : 'different'} jobs`, async () => {
    const db = database();
    await policy(db);
    const first = await startAgentSession(
      db,
      'alice',
      { job: 'alice-0' },
      scriptedEnv,
      now,
      scripted,
    );
    await answerAgentSession(
      db,
      'alice',
      { job: 'alice-0', answer: 'First fictional answer.' },
      scriptedEnv,
      now,
      scripted,
    );
    await cancelAgentSession(db, 'alice', { job: 'alice-0' }, scriptedEnv, now, scripted);
    const firstCalls = db.sqlite
      .prepare(
        'SELECT * FROM agent_tool_calls WHERE session_id=? ORDER BY call_id',
      )
      .all(first.session_id);
    const secondJob = sameJob ? 'alice-0' : 'alice-1';
    const destination = 'https://employer.example/jobs/second-session';
    db.sqlite
      .prepare('UPDATE jobs SET url=? WHERE id=?')
      .run(destination, secondJob);
    const later = '2026-09-11T12:01:00.000Z';
    const second = await startAgentSession(
      db,
      'alice',
      { job: secondJob },
      scriptedEnv,
      later,
      scripted,
    );
    assert.equal(second.park?.kind, 'answer');
    assert.notEqual(second.session_id, first.session_id);
    assert.notEqual(second.turn_id, first.turn_id);
    assert.equal(second.job_id, secondJob);
    assert.equal(second.begin, false);
    const read = db.sqlite
      .prepare(
        "SELECT result FROM agent_tool_calls WHERE session_id=? AND name='relay_read_job'",
      )
      .get(second.session_id);
    const payload = JSON.parse(JSON.parse(read.result).output);
    assert.equal(payload.job_id, secondJob);
    assert.equal(payload.url, destination);
    const reloaded = await getAgentSession(
      db,
      'alice',
      secondJob,
      scriptedEnv,
      later,
      scripted,
    );
    assert.deepEqual(reloaded.session, second);
    assert.deepEqual(
      await startAgentSession(
        db,
        'alice',
        { job: secondJob },
        scriptedEnv,
        later,
        scripted,
      ),
      second,
    );
    const answered = await answerAgentSession(
      db,
      'alice',
      { job: secondJob, answer: 'Second fictional answer.' },
      scriptedEnv,
      later,
      scripted,
    );
    assert.equal(answered.park?.kind, 'authorization');
    assert.equal(answered.turn_id, second.turn_id);
    assert.equal(answered.authorized, false);
    assert.equal(answered.begin, false);
    const answerCall = db.sqlite
      .prepare(
        "SELECT turn_id,call_id,result FROM agent_tool_calls WHERE session_id=? AND name='relay_request_answer'",
      )
      .get(second.session_id);
    assert.equal(answerCall.turn_id, second.park.turn_id);
    assert.equal(answerCall.call_id, second.park.call_id);
    assert.equal(
      JSON.parse(JSON.parse(answerCall.result).output).answer,
      'Second fictional answer.',
    );
    const operation = db.sqlite
      .prepare(
        'SELECT manifest,state,started FROM application_operations WHERE id=?',
      )
      .get(answered.operation_id);
    const manifest = JSON.parse(operation.manifest);
    assert.equal(manifest.destination, destination);
    assert.equal(
      manifest.fields.find((f) => f.label === 'Work authorization').value,
      'Second fictional answer.',
    );
    assert.equal(operation.state, 'proposed');
    assert.equal(operation.started, null);
    assert.deepEqual(
      db.sqlite
        .prepare(
          'SELECT * FROM agent_tool_calls WHERE session_id=? ORDER BY call_id',
        )
        .all(first.session_id),
      firstCalls,
    );
    assert.equal(
      db.sqlite
        .prepare('SELECT COUNT(*) c FROM agent_tool_calls WHERE session_id=?')
        .get(second.session_id).c,
      3,
    );
    assert.equal(
      db.sqlite
        .prepare("SELECT COUNT(*) c FROM profile_facts WHERE status='Verified'")
        .get().c,
      0,
    );
    assert.equal(
      db.sqlite
        .prepare('SELECT COUNT(*) c FROM jobs WHERE accepted_draft IS NOT NULL')
        .get().c,
      0,
    );
    assert.equal(begins(db), 0);
    db.sqlite.close();
  });
}
