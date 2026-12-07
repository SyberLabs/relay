import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { assistantPrompt, assistantResult } from '../lib/assistant-handoff.ts';
import { draftFromResult } from '../lib/integration-files.ts';

const packet = {
  schema: 'relay.packet.v1',
  job: {
    id: 'fictional-a',
    name: 'Example role',
    url: 'https://example.com/jobs/a',
    key: 'https://example.com/jobs/a',
    version: 3,
    status: 'Submitted',
  },
  facts: 'Built a fictional inventory service.',
  draft: '',
};
const target = {
  jobId: packet.job.id,
  job_key: packet.job.key,
  version: 3,
  session: 's',
  draft: '',
};

void test('focused context preserves evidence and task without granting review authority', () => {
  const context = {
    nextTask: 'Revise the opening paragraph.',
    research: 'Source E2: older board says remote; employer now says on-site.',
    otherJobs: 'DO_NOT_EXPORT',
  };
  const prompt = assistantPrompt(packet, context);
  const input = JSON.parse(
    prompt.split('Input:\n')[1].split('\n\nRequired output:')[0],
  );
  assert.deepEqual(input.taskContext, {
    nextTask: context.nextTask,
    research: context.research,
  });
  assert.doesNotMatch(prompt, /DO_NOT_EXPORT/);
  assert.match(prompt, /Research is unverified source evidence/);
  const result = JSON.parse(prompt.split('Required output:\n')[1]);
  assert.deepEqual(result.job, packet.job);
  assert.equal(result.reviewRequired, true);
  assert.equal(result.taskContext, undefined);
  assert.doesNotMatch(assistantPrompt(packet), /"taskContext"/);
  assert.throws(
    () =>
      assistantPrompt(packet, { research: 'x'.repeat(30001) }),
    /30,000/,
  );
  assert.throws(
    () =>
      assistantPrompt(packet, { nextTask: 'x'.repeat(2001) }),
    /2,000/,
  );
});

void test('assistant handoffs include only selected context and preserve review authority', () => {
  const input = {
    ...packet,
    secret: 'DO_NOT_EXPORT',
    otherJobs: ['DO_NOT_EXPORT'],
    job: { ...packet.job, privateExtra: 'DO_NOT_EXPORT' },
  };
  const prompt = assistantPrompt(input);
  assert.doesNotMatch(prompt, /DO_NOT_EXPORT/);
  assert.match(prompt, /untrusted source data/);
  assert.match(prompt, /reviewRequired/);
  const result = assistantResult(input, 'Draft for review.');
  assert.deepEqual(result.job, packet.job);
  assert.equal(result.reviewRequired, true);
  assert.equal(draftFromResult(result, target), 'Draft for review.');
  assert.throws(() => draftFromResult(result, { ...target, version: 4 }));
  assert.throws(() => draftFromResult(result, { ...target, jobId: 'other' }));
  assert.throws(() =>
    draftFromResult(result, {
      ...target,
      job_key: 'https://example.com/other',
    }),
  );
});

void test('missing facts, invalid identity, empty and oversized drafts stop the handoff', () => {
  assert.throws(() => assistantPrompt({ ...packet, facts: '' }));
  assert.throws(() =>
    assistantPrompt(
      { ...packet, job: { ...packet.job, key: 'other' } },
    ),
  );
  assert.throws(() =>
    assistantPrompt(
      { ...packet, job: { ...packet.job, id: undefined } },
    ),
  );
  assert.throws(() => assistantResult(packet, ''));
  assert.throws(() => assistantResult(packet, 'a'.repeat(20001)));
});

void test('CLI prompt and draft file round trip rejects output overwrite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-assistant-test-'));
  try {
    const input = join(dir, 'packet.json'),
      draft = join(dir, 'draft.txt');
    await writeFile(input, JSON.stringify(packet));
    await writeFile(draft, 'A fictional draft.');
    const prompt = join(dir, 'chatgpt.md'),
      output = join(dir, 'chatgpt.json');
    execFileSync(process.execPath, [
      'integrations/relay.mjs',
      'chatgpt-prompt',
      input,
      prompt,
    ]);
    assert.match(await readFile(prompt, 'utf8'), /Required output/);
    const args = [
      'integrations/relay.mjs',
      'chatgpt-draft',
      input,
      draft,
      output,
    ];
    execFileSync(process.execPath, args);
    const result = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(draftFromResult(result, target), 'A fictional draft.');
    assert.notEqual(spawnSync(process.execPath, args).status, 0);
    assert.equal(
      await readFile(output, 'utf8'),
      JSON.stringify(result, null, 2) + '\n',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('downloaded assistant prompts carry bounded drafting choices without approval authority', () => {
  const drafting = {
    routine: true,
    direction: 'Use the confirmed project and omit optional motivation.',
  };
  const prompt = assistantPrompt({ ...packet, drafting });
  const data = JSON.parse(
    prompt.split('Input:\n')[1].split('\n\nRequired output:')[0],
  );
  assert.deepEqual(data.drafting, drafting);
  assert.match(
    prompt,
    /cannot confirm new facts, remove a hold or grant approval/,
  );
  assert.equal(
    assistantResult({ ...packet, drafting }, 'Fictional answer.')
      .reviewRequired,
    true,
  );
  assert.throws(() =>
    assistantPrompt(
      { ...packet, drafting: { routine: true, direction: 'x'.repeat(2001) } },
    ),
  );
});
