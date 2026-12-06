import { hasOnlyKeys, isRecordId, isText, isVersion } from './guards.ts';
import {
  factClaimFromAnswer,
  factFieldKey,
  PROFILE_FACT_CLAIM_MAX,
} from './profile.ts';

export type DraftingPreference = { routine: boolean; version: number };
export const defaultDraftingPreference: DraftingPreference = {
  routine: false,
  version: 1,
};

export const routineDraftingGuidance =
  'Choose wording, structure and optional examples using relevant confirmed facts. Omit unsupported optional claims. Do not ask for a personal anecdote or reason for interest if a truthful draft can work without it. For reasons for interest, draft from documented role details and relevant confirmed experience; do not require the user to supply their own wording. Never invent personal passion, past relationships, lived experience or qualifications. Ask one short question only when a required answer cannot be grounded. Preserve explicit submission holds and security refusals. This is preparation only, not draft acceptance or permission to send.';

export async function loadDraftingPreference(
  db: D1Database,
  owner: string,
): Promise<DraftingPreference> {
  const row = await db
    .prepare(
      'SELECT routine_drafting,drafting_version FROM preferences WHERE owner=?',
    )
    .bind(owner)
    .first<{ routine_drafting: number; drafting_version: number }>();
  return {
    routine: row?.routine_drafting === 1,
    version: row?.drafting_version ?? 1,
  };
}

type Decision = {
  action: 'drafting-decision';
  id: string;
  version: number;
  preference_version: number;
  viewer: string;
  operation_id: string;
  choice: 'delegate' | 'answer' | 'reset';
  remember: boolean;
  save_profile?: boolean;
  answer: string;
};

const DECISION_FIELDS = [
  'action',
  'id',
  'version',
  'preference_version',
  'viewer',
  'operation_id',
  'choice',
  'remember',
  'answer',
  'save_profile',
] as const;

const hasDecisionIdentity = (value: Record<string, unknown>) =>
  hasOnlyKeys(value, DECISION_FIELDS) &&
  value.action === 'drafting-decision' &&
  isRecordId(value.id) &&
  isRecordId(value.operation_id) &&
  typeof value.viewer === 'string' &&
  isVersion(value.version) &&
  isVersion(value.preference_version);

/** Only a delegation may be remembered; only an answer may be saved to the profile and carry text. */
const hasConsistentChoice = (value: Record<string, unknown>) => {
  const { choice, remember, save_profile: saveProfile, answer } = value;
  if (!['delegate', 'answer', 'reset'].includes(String(choice))) return false;
  if (typeof remember !== 'boolean' || (choice !== 'delegate' && remember))
    return false;
  if (saveProfile != null && typeof saveProfile !== 'boolean') return false;
  if (saveProfile === true && choice !== 'answer') return false;
  if (!isText(answer, 2000, true)) return false;
  return choice === 'answer' ? answer.trim() !== '' : answer === '';
};

export function validateDraftingDecision(
  value: Record<string, unknown>,
): Decision {
  if (!hasDecisionIdentity(value) || !hasConsistentChoice(value))
    throw Error(
      'Choose a drafting decision with the current job and preference versions. Keep your answer under 2,000 characters.',
    );
  return value as Decision;
}

function storedQuestionIdentity(
  claim: string,
  evidence: string | null | undefined,
): string | null {
  const prefix = 'Blocked question on job ';
  const text = evidence?.trim() ?? '';
  if (text.startsWith(prefix)) {
    const split = text.indexOf(': ');
    if (split > prefix.length) {
      const jobId = text.slice(prefix.length, split);
      if (isRecordId(jobId)) return text.slice(split + 2);
    }
  }
  const sep = claim.indexOf(': ');
  if (sep <= 0) return null;
  const asked = claim.slice(0, sep);
  return asked.includes('?') ? asked : null;
}

function citizenshipOccupiesAuthorizationKey(
  row: { claim: string; evidence: string | null } | null | undefined,
  incomingKey: string,
): boolean {
  if (!row || !incomingKey.startsWith('work_authorization.')) return false;
  const question = storedQuestionIdentity(row.claim, row.evidence);
  return !!question && factFieldKey(question).startsWith('citizenship.');
}

// One bounded transaction: preserve the concern and exact wording while giving
// the assistant direction. A delegation cannot itself resolve a required fact.
export async function saveDraftingDecision(
  db: D1Database,
  owner: string,
  b: Decision,
  now: string,
) {
  if (b.viewer !== owner)
    return {
      status: 409,
      data: { error: 'This decision belongs to a different account.' },
    };
  const job = await db
    .prepare('SELECT version,blocker FROM jobs WHERE id=? AND owner=?')
    .bind(b.id, owner)
    .first<{ version: number; blocker: string }>();
  if (!job) return { status: 404, data: { error: 'Record not found.' } };
  const direction =
    b.choice === 'delegate'
      ? routineDraftingGuidance
      : b.choice === 'answer'
        ? b.answer
        : '';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([owner, b.operation_id])),
  );
  const eventId =
    'decision:' +
    Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  const saveProfile =
    !!b.save_profile &&
    b.choice === 'answer' &&
    b.answer.trim().length <= PROFILE_FACT_CLAIM_MAX;
  const claim = factClaimFromAnswer(job.blocker, b.answer);
  const detail = JSON.stringify({
    version: b.version,
    preference_version: b.preference_version,
    choice: b.choice,
    remember: b.remember,
    save_profile: saveProfile,
    answer: b.answer,
  });
  const legacyDetail = JSON.stringify({
    version: b.version,
    preference_version: b.preference_version,
    choice: b.choice,
    remember: b.remember,
    answer: b.answer,
  });
  const receipt = () =>
    db
      .prepare('SELECT job_id,detail FROM events WHERE id=? AND owner=?')
      .bind(eventId, owner)
      .first<{ job_id: string; detail: string }>();
  const matches = (prior: Awaited<ReturnType<typeof receipt>>) =>
    prior?.job_id === b.id &&
    (prior.detail === detail ||
      (!b.save_profile && prior.detail === legacyDetail));
  const conflict = {
    status: 409,
    data: {
      error:
        'This job or drafting preference changed. Reload before making a new decision.',
    },
  };
  const prior = await receipt();
  if (prior)
    return matches(prior)
      ? { status: 200, data: { ok: true, replayed: true } }
      : conflict;
  if (job.version !== b.version) return conflict;
  if (b.choice !== 'reset' && !job.blocker.trim())
    return {
      status: 400,
      data: { error: 'There is no saved question to answer. Reload this job.' },
    };
  const fieldKey = saveProfile ? factFieldKey(job.blocker) : '';
  const occupying =
    saveProfile && fieldKey.startsWith('work_authorization.')
      ? await db
          .prepare(
            `SELECT id,claim,evidence,field_key,status FROM profile_facts
      WHERE owner=? AND field_key=? AND status IN ('Proposed','Retired','Verified')`,
          )
          .bind(owner, fieldKey)
          .first<{
            id: string;
            claim: string;
            evidence: string;
            field_key: string;
            status: string;
          }>()
      : null;
  const protectOccupant =
    !!occupying && citizenshipOccupiesAuthorizationKey(occupying, fieldKey);
  const occupantBinds =
    occupying && protectOccupant
      ? [
          owner,
          occupying.id,
          occupying.field_key,
          occupying.claim,
          occupying.evidence,
          occupying.status,
        ]
      : [];
  const statements = [
    db
      .prepare(
        `INSERT INTO events (id,owner,job_id,kind,detail,created)
      SELECT ?,?,?,'Drafting decision',?,?
      WHERE EXISTS (SELECT 1 FROM jobs WHERE id=? AND owner=? AND version=?)
      AND COALESCE((SELECT drafting_version FROM preferences WHERE owner=?),1)=?
      AND NOT EXISTS (SELECT 1 FROM events WHERE id=?)${
        protectOccupant
          ? `
      AND EXISTS (SELECT 1 FROM profile_facts WHERE owner=? AND id=? AND field_key=? AND claim=? AND evidence=? AND status=?)`
          : ''
      }`,
      )
      .bind(
        eventId,
        owner,
        b.id,
        detail,
        now,
        b.id,
        owner,
        b.version,
        owner,
        b.preference_version,
        eventId,
        ...occupantBinds,
      ),
    db
      .prepare(`UPDATE jobs SET drafting_direction=?,version=version+1,updated=?
      WHERE id=? AND owner=? AND version=?
      AND EXISTS (SELECT 1 FROM events WHERE id=? AND owner=? AND job_id=? AND detail=?)`)
      .bind(
        direction,
        now,
        b.id,
        owner,
        b.version,
        eventId,
        owner,
        b.id,
        detail,
      ),
  ];
  if (b.remember || b.choice === 'reset')
    statements.push(
      db
        .prepare(`INSERT INTO preferences (owner,routine_drafting,drafting_version,updated)
      SELECT ?,?,2,? WHERE EXISTS (SELECT 1 FROM jobs WHERE id=? AND owner=? AND version=?)
      AND EXISTS (SELECT 1 FROM events WHERE id=? AND owner=? AND job_id=? AND detail=?)
      ON CONFLICT(owner) DO UPDATE SET routine_drafting=excluded.routine_drafting,
        drafting_version=preferences.drafting_version+1,updated=excluded.updated
      WHERE preferences.drafting_version=?`)
        .bind(
          owner,
          b.remember ? 1 : 0,
          now,
          b.id,
          owner,
          b.version + 1,
          eventId,
          owner,
          b.id,
          detail,
          b.preference_version,
        ),
    );
  if (saveProfile) {
    statements.push(
      // Re-propose the owner-scoped exact Retired claim before insert, including
      // rows that still occupy a non-null legacy key. Leave field_key unchanged:
      // another retained row may already own the canonical destination.
      db
        .prepare(`UPDATE profile_facts SET status='Proposed',verified=NULL,expires=NULL,evidence=?
      WHERE changes()=1 AND owner=? AND claim=? AND status='Retired'`)
        .bind(
          `Blocked question on job ${b.id}: ${job.blocker}`.slice(0, 2000),
          owner,
          claim,
        ),
    );
    if (protectOccupant && occupying && occupying.status !== 'Verified')
      statements.push(
        // After re-proposal so changes() adjacency stays intact. Guard with the
        // successful receipt and resulting job version, not changes(): a no-op
        // re-proposal must still free the authorization key.
        db
          .prepare(
            `UPDATE profile_facts SET field_key=NULL
      WHERE owner=? AND id=? AND field_key=? AND claim=? AND evidence=?
      AND status IN ('Proposed','Retired')
      AND EXISTS (SELECT 1 FROM events WHERE id=? AND owner=? AND job_id=? AND detail=?)
      AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND owner=? AND version=?)`,
          )
          .bind(
            owner,
            occupying.id,
            occupying.field_key,
            occupying.claim,
            occupying.evidence,
            eventId,
            owner,
            b.id,
            detail,
            b.id,
            owner,
            b.version + 1,
          ),
      );
    statements.push(
      db
        .prepare(`INSERT INTO profile_facts (id,owner,claim,evidence,tag,status,field_key,created)
      SELECT ?,?,?,?,'detail','Proposed',?,?
      WHERE EXISTS (SELECT 1 FROM events WHERE id=? AND owner=? AND job_id=? AND detail=?)
      AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND owner=? AND version=?)
      AND NOT EXISTS (SELECT 1 FROM profile_facts WHERE owner=? AND claim=? AND status!='Retired')
      ON CONFLICT(owner, field_key) DO UPDATE SET claim=excluded.claim,
        evidence=excluded.evidence, tag=excluded.tag, status='Proposed',
        verified=NULL, expires=NULL
      WHERE profile_facts.status IN ('Proposed','Retired')`)
        .bind(
          crypto.randomUUID(),
          owner,
          claim,
          `Blocked question on job ${b.id}: ${job.blocker}`.slice(0, 2000),
          fieldKey,
          now,
          eventId,
          owner,
          b.id,
          detail,
          b.id,
          owner,
          b.version + 1,
          owner,
          claim,
        ),
    );
  }
  const result = await db.batch(statements);
  return result[0].meta.changes || matches(await receipt())
    ? { status: 200, data: { ok: true, replayed: !result[0].meta.changes } }
    : conflict;
}
