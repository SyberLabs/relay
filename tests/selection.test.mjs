import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateEffort,
  fromGreenhouse,
  fromLever,
  inferLevel,
  inferRemote,
  parseComp,
  stripHtml,
  validateNormalised,
} from '../lib/postings.ts';
import {
  evidence,
  isTerminal,
  responseRate,
  statusAfter,
  validateOutcome,
} from '../lib/outcomes.ts';
import { mergeJobStatus, states, validateEdit } from '../lib/domain.ts';

const NOW = '2026-09-05T00:00:00.000Z';

void test('response rate is a prior until evidence arrives, and reports its width', () => {
  const cold = responseRate(0, 0);
  assert.ok(cold.mean > 0.04 && cold.mean < 0.09, 'weak cold prior');
  assert.equal(cold.sent, 0);
  // Evidence consistent with the prior leaves the mean alone and tightens the
  // interval. (Evidence that moves the mean toward 0.5 can widen it in absolute
  // terms, because Beta variance peaks there — so narrowing is asserted at a
  // comparable rate, not across a shifted one.)
  const confirming = responseRate(40, 3);
  assert.ok(Math.abs(confirming.mean - cold.mean) < 0.02, 'mean holds');
  assert.ok(
    confirming.high - confirming.low < cold.high - cold.low,
    'more evidence at the same rate narrows the interval',
  );
  assert.ok(responseRate(40, 20).mean > cold.mean, 'a better rate raises it');
  assert.equal(confirming.sent, 40, 'the evidence count travels with it');
});

/* ---------------- read plane ---------------- */

void test('compensation is parsed from the prose boards actually publish', () => {
  assert.deepEqual(
    parseComp('The range is $150,000 - $190,000 per year'),
    [150000, 190000],
  );
  assert.deepEqual(parseComp('$150K to $190K'), [150000, 190000]);
  assert.deepEqual(parseComp('Base salary $175,000'), [175000, null]);
  assert.deepEqual(parseComp('No numbers here'), [null, null]);
  // Figures that cannot be a salary are ignored rather than guessed at.
  assert.deepEqual(parseComp('Founded in 2011, over $5,000,000,000 raised'), [
    null,
    null,
  ]);
});

void test('level and remote are inferred from the words employers use', () => {
  assert.equal(inferLevel('Senior Backend Engineer'), 'senior');
  assert.equal(inferLevel('Staff Software Engineer'), 'staff');
  assert.equal(inferLevel('New Grad Engineer'), 'junior');
  assert.equal(inferLevel('Software Engineer'), 'mid');
  assert.equal(inferRemote('Remote — US'), 'remote');
  assert.equal(inferRemote('Hybrid, 3 days in London'), 'hybrid');
  assert.equal(inferRemote('On-site in Berlin'), 'onsite');
  assert.equal(inferRemote('London'), '');
});

void test('markup is stripped without swallowing the text', () => {
  assert.equal(
    stripHtml(
      '<p>Build <strong>things</strong>&nbsp;well</p><script>x()</script>',
    ),
    'Build things well',
  );
  assert.equal(stripHtml('<p>Keep</p><script>alert(1)</script >'), 'Keep');
  assert.equal(
    stripHtml('<p>Keep</p><script>alert(1)</script\t\n bar>'),
    'Keep',
  );
  assert.equal(
    stripHtml('<style type="text/css">x{}</style >Visible'),
    'Visible',
  );
  assert.equal(stripHtml('Uses &lt;T&gt; and A&amp;B'), 'Uses <T> and A&B');
  assert.equal(stripHtml('&#60;T&#62;'), '<T>');
  // Double-encoded entities decode once, so they cannot become a tag.
  assert.equal(stripHtml('&amp;lt;script&amp;gt;'), '&lt;script&gt;');
});

void test('effort rises with length and supplemental questions', () => {
  const short = 'word '.repeat(200);
  const long = 'word '.repeat(2000);
  assert.ok(estimateEffort(long) > estimateEffort(short));
  assert.ok(
    estimateEffort(short + ' Please include a cover letter') >
      estimateEffort(short),
  );
  assert.ok(estimateEffort(long) <= 90, 'estimates stay bounded');
});

void test('a Greenhouse board normalises onto the workspace record shape', () => {
  const rows = fromGreenhouse(
    {
      jobs: [
        {
          absolute_url: 'https://boards.greenhouse.io/northstar/jobs/4001',
          title: 'Senior Backend Engineer',
          updated_at: NOW,
          location: { name: 'Remote — US' },
          content: '<p>Range $150,000 - $190,000</p>',
          company_name: 'Northstar',
        },
        { title: 'Missing url' },
      ],
    },
    'northstar',
  );
  assert.equal(rows.length, 1, 'unusable rows are dropped, not guessed at');
  const [r] = rows;
  assert.equal(r.Name, 'Northstar — Senior Backend Engineer');
  assert.equal(r.level, 'senior');
  assert.equal(r.remote, 'remote');
  assert.equal(r.comp_min, 150000);
  assert.equal(r.Status, 'Held', 'discovery never implies a decision');
  assert.equal(r.source, 'greenhouse');
  assert.deepEqual(validateNormalised(rows), rows);
});

void test('a Lever board normalises to the same shape', () => {
  const rows = fromLever(
    [
      {
        hostedUrl: 'https://jobs.lever.co/harbor/abc-123',
        text: 'Staff Platform Engineer',
        createdAt: Date.parse(NOW),
        categories: { location: 'Hybrid — Berlin' },
        descriptionPlain: 'Compensation $200K to $240K',
      },
    ],
    'Harbor',
  );
  assert.equal(rows[0].Name, 'Harbor — Staff Platform Engineer');
  assert.equal(rows[0].level, 'staff');
  assert.equal(rows[0].remote, 'hybrid');
  assert.equal(rows[0].comp_max, 240000);
  assert.equal(rows[0].posted, NOW);
});

void test('a malformed board payload is reported, not silently emptied', () => {
  assert.throws(() => fromGreenhouse({}, 'x'), /no jobs array/);
  assert.throws(() => fromLever({}, 'x'), /no postings array/);
  assert.throws(() => validateNormalised([]), /no usable postings/);
});

/* ---------------- outcomes ---------------- */

void test('terminal states are local only and never valid for import', () => {
  // The whole existing import status matrix depends on this staying true.
  for (const terminal of ['Offer', 'Accepted', 'Closed'])
    assert.ok(
      !states.includes(terminal),
      `${terminal} must not be an importable status`,
    );
});

void test('rediscovery cannot resurrect a job that already ended', () => {
  for (const terminal of ['Offer', 'Accepted', 'Closed'])
    for (const incoming of states)
      assert.equal(
        mergeJobStatus(terminal, incoming),
        terminal,
        `${incoming} must not reopen ${terminal}`,
      );
});

void test('the existing five-status merge behaviour is unchanged', () => {
  assert.equal(mergeJobStatus(undefined, 'Ready'), 'Held');
  assert.equal(mergeJobStatus('Submitted', 'Held'), 'Submitted');
  assert.equal(mergeJobStatus('Held', 'Submitted'), 'Submitted');
  assert.equal(mergeJobStatus('Live loop', 'Submitted'), 'Live loop');
  assert.equal(mergeJobStatus('Submitted', 'Live loop'), 'Live loop');
  assert.equal(mergeJobStatus('Skip', 'Held'), 'Skip');
});

void test('a submission cannot be recorded without a receipt', () => {
  assert.throws(
    () => validateOutcome({ status: 'Ready' }, { kind: 'submitted' }),
    /needs a receipt/,
  );
  const ok = validateOutcome(
    { status: 'Ready' },
    { kind: 'submitted', receipt: 'confirmation #A-8813', occurred: NOW },
  );
  assert.equal(ok.receipt, 'confirmation #A-8813');
  assert.equal(ok.occurred, NOW);
});

void test('outcomes must follow the process they describe', () => {
  assert.throws(
    () =>
      validateOutcome(
        { status: 'Held' },
        { kind: 'submitted', receipt: 'ref-1' },
      ),
    /Accept the exact draft/,
  );
  assert.throws(
    () => validateOutcome({ status: 'Held' }, { kind: 'rejected' }),
    /Record the submission first|Record the submission before/,
  );
  assert.throws(
    () => validateOutcome({ status: 'Closed' }, { kind: 'response' }),
    /already ended/,
  );
  assert.doesNotThrow(() =>
    validateOutcome({ status: 'Submitted' }, { kind: 'response' }),
  );
  const accepted = validateOutcome({ status: 'Offer' }, { kind: 'accepted' });
  assert.equal(accepted.kind, 'accepted');
  assert.doesNotThrow(() =>
    validateOutcome({ status: 'Offer' }, { kind: 'withdrawn' }),
  );
  assert.throws(
    () => validateOutcome({ status: 'Accepted' }, { kind: 'accepted' }),
    /already ended/,
  );
});

void test('each outcome maps to the status it actually implies', () => {
  assert.equal(statusAfter('submitted'), 'Submitted');
  assert.equal(statusAfter('screen'), 'Live loop');
  assert.equal(statusAfter('offer'), 'Offer');
  assert.equal(statusAfter('accepted'), 'Accepted');
  assert.equal(statusAfter('rejected'), 'Closed');
  assert.equal(statusAfter('ghosted'), 'Closed');
  assert.ok(isTerminal('Closed') && !isTerminal('Live loop'));
});

void test('only receipted submissions count as evidence', () => {
  const rows = [
    { job_id: 'a', kind: 'submitted', receipt: 'ref-a' },
    { job_id: 'a', kind: 'screen', receipt: null },
    { job_id: 'b', kind: 'submitted', receipt: 'ref-b' },
    // Imported with no receipt: real enough to display, not to learn from.
    { job_id: 'c', kind: 'submitted', receipt: null },
    { job_id: 'c', kind: 'offer', receipt: null },
  ];
  const e = evidence(rows, () => 'backend');
  assert.equal(e.backend.sent, 2, 'the unreceipted send is excluded');
  assert.equal(e.backend.responses, 1);
});

void test('a job that has ended stays editable for notes but not for status', () => {
  assert.doesNotThrow(() =>
    validateEdit(
      { version: 1, status: 'Closed' },
      { version: 1, status: 'Closed', draft: 'Thank-you note', blocker: '' },
    ),
  );
  assert.throws(
    () =>
      validateEdit(
        { version: 1, status: 'Closed' },
        { version: 1, status: 'Held', draft: '', blocker: '' },
      ),
    /without changing the application status/,
  );
});

void test('ordinary workspace saves cannot set a terminal outcome', () => {
  for (const status of ['Offer', 'Accepted', 'Closed'])
    assert.throws(
      () =>
        validateEdit(
          { version: 1, status: 'Held' },
          { version: 1, status, draft: '', blocker: '' },
        ),
      /Record the outcome with a receipt/,
    );
});
