export const OPERATIVE_ACTOR = 'Relay first-party operative';

function extensionOriginRefusal(origin) {
  if (typeof origin !== 'string' || origin.startsWith('chrome-extension:'))
    return {
      ok: false,
      submitted: false,
      fills: 0,
      status: 403,
      code: 'extension_origin',
      error:
        'Relay APIs must be called from a signed-in Relay page, not the extension origin.',
    };
  return null;
}

function fail(partial) {
  return { ok: false, submitted: false, fills: 0, ...partial };
}

function recordingFailed(recorded, observed) {
  return {
    ok: false,
    submitted: Boolean(observed.submitted),
    fills: observed.fills ?? 0,
    receipt: observed.receipt ?? null,
    uncertain: Boolean(observed.uncertain),
    recorded: false,
    code: 'recording_failed',
    status: recorded?.status,
    error:
      recorded?.json?.error ||
      'Relay did not save the terminal record. Do not retry Submit.',
  };
}

function mentionsNoResubmit(text) {
  return /do not (?:retry(?: submit)?|submit again)/i.test(text);
}

function mentionsPersistenceFailure(text) {
  return /relay did not save/i.test(text);
}

function unsavedOutcomeCopy(parts) {
  const lines = parts.filter(Boolean);
  const text = lines.join('\n');
  const needPersistence = !mentionsPersistenceFailure(text);
  const needNoResubmit = !mentionsNoResubmit(text);
  if (needPersistence && needNoResubmit)
    lines.push('Relay did not save the record. Do not submit again.');
  else if (needPersistence) lines.push('Relay did not save the record.');
  else if (needNoResubmit) lines.push('Do not submit again.');
  return lines.join('\n');
}

export function runOutcomeCopy(result) {
  if (result?.ok && result.submitted)
    return `Submitted once. Receipt: ${result.receipt}`;
  if (result?.ok && result.uncertain)
    return 'Recorded uncertain. Do not submit again.';
  if (result?.submitted && result.receipt)
    return unsavedOutcomeCopy([
      `Submit may have succeeded. Observed receipt: ${result.receipt}`,
      result.error,
    ]);
  if (result?.uncertain)
    return unsavedOutcomeCopy([
      result.receipt
        ? `Observed uncertain. ${result.receipt}`
        : 'Observed uncertain.',
      result.error,
    ]);
  return result?.error || 'Operative stopped without submitting.';
}

/**
 * @typedef {{ ok: boolean, status: number, json: any }} PageReply
 * @typedef {{ viewer: string, id: string, digest: string }} Permit
 * @typedef {{ submitted: boolean, fills: number, receipt: string, uncertain?: true }} Observed
 * @typedef {{ action: 'complete' | 'uncertain' | 'not-submitted', observed: Observed, done: object }} Terminal
 */

const waitAborted = () =>
  fail({
    code: 'wait_aborted',
    error: 'Application wait stopped because the operative closed.',
  });
const BAD_MANIFEST = 'Begin returned an unreadable manifest. Do not submit.';

/** @param {PageReply} reply @param {string} fallback @param {object} [extra] */
function refused(reply, fallback, extra = {}) {
  return fail({
    status: reply.status,
    ...extra,
    error: reply.json?.error || fallback,
  });
}

/** @param {Permit} permit @param {Terminal} terminal */
async function recordTerminal(io, permit, terminal) {
  let recorded;
  try {
    recorded = await io.pageFetch('/api/applications', {
      action: terminal.action,
      ...permit,
      receipt: terminal.observed.receipt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recorded = {
      ok: false,
      status: 0,
      json: { error: message || 'Relay did not save the terminal record.' },
    };
  }
  return recorded.ok
    ? terminal.done
    : recordingFailed(recorded, terminal.observed);
}

function incompleteFields(fields) {
  const complete =
    Array.isArray(fields) &&
    fields.length > 0 &&
    fields.every(
      (field) =>
        field &&
        field.unknown !== true &&
        typeof field.value === 'string' &&
        field.value.length > 0,
    );
  if (complete) return null;
  return fail({
    code: 'incomplete_fields',
    error: 'Provide complete known fields before arming.',
  });
}

function isAbort(error) {
  if (!error) return false;
  if (error instanceof Error && error.name === 'AbortError') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /aborted|unload|No tab with id|frame was removed|receiving end does not exist/i.test(
    message,
  );
}

async function refuseBeforeStart(io, input) {
  const originRefusal = extensionOriginRefusal(await io.pageOrigin());
  if (originRefusal) return originRefusal;
  const missing = incompleteFields(input.fields);
  if (missing) return missing;
  const probe = await io.probeFixture(input.destination);
  if (probe?.ok) return null;
  return fail({
    code: probe?.code || 'not_fixture',
    error:
      probe?.error ||
      'This tab is not the fictional fixture form. The operative did not start.',
  });
}

const INSPECT_REFUSALS = {
  401: { code: 'unauthenticated', fallback: 'Sign in first.' },
  404: { code: 'job_unavailable', fallback: 'A selected job is unavailable.' },
};

/** Prepare and arm the exact application; returns the wait pin or a refusal. */
async function prepareAndArm(io, input, viewer) {
  const { job } = input;
  const actor = input.actor || OPERATIVE_ACTOR;
  const inspect = await io.pageFetch(
    `/api/applications?job=${encodeURIComponent(job)}`,
  );
  const known = INSPECT_REFUSALS[inspect.status];
  if (known)
    return { refusal: refused(inspect, known.fallback, { code: known.code }) };
  if (!inspect.ok) return { refusal: refused(inspect, 'Inspect was refused.') };
  const prepared = await io.pageFetch('/api/applications', {
    action: 'prepare',
    viewer,
    job,
    preparation_revision: inspect.json.preparation_revision ?? null,
    actor,
    destination: input.destination,
    fields: input.fields,
    files: input.files ?? [],
  });
  if (!prepared.ok)
    return { refusal: refused(prepared, 'Prepare was refused.') };
  const armed = await io.pageFetch('/api/applications', {
    action: 'arm',
    viewer,
    job,
    preparation_revision: prepared.json.preparation_revision,
    id: input.operationId || crypto.randomUUID(),
    actor,
  });
  if (!armed.ok) return { refusal: refused(armed, 'Arm was refused.') };
  return {
    pin: {
      job,
      preparation_revision: armed.json.preparation_revision,
      id: armed.json.operation_id,
      digest: armed.json.digest,
      actor,
      ...(typeof input.wait_ms === 'number' ? { wait_ms: input.wait_ms } : {}),
    },
  };
}

async function waitForAccept(io, pin) {
  let authorized;
  try {
    authorized = await io.wait(pin);
  } catch (error) {
    if (isAbort(error) || io.signal?.aborted) return { refusal: waitAborted() };
    const message = error instanceof Error ? error.message : 'Wait failed.';
    return { refusal: fail({ code: 'wait_failed', error: message }) };
  }
  if (io.signal?.aborted) return { refusal: waitAborted() };
  if (authorized?.authorized) return { authorized };
  return {
    refusal: fail({
      code: authorized?.code || 'wait_failed',
      error: authorized?.error || 'Application wait did not authorize send.',
    }),
  };
}

function refuseBegin(begun) {
  if (begun.status === 409)
    return refused(begun, 'Application is already executing.', {
      code: 'executing',
    });
  if (begun.ok && begun.json?.execute === true) return null;
  return refused(begun, 'Execute permit was not granted.', {
    code: 'no_permit',
  });
}

function readManifest(raw) {
  try {
    const parsed = JSON.parse(raw);
    const readable =
      parsed &&
      typeof parsed.destination === 'string' &&
      Array.isArray(parsed.fields);
    return readable ? parsed : null;
  } catch {
    return null;
  }
}

/** @returns {Terminal} */
function badManifestTerminal() {
  return {
    action: 'not-submitted',
    observed: { submitted: false, fills: 0, receipt: BAD_MANIFEST },
    done: fail({ code: 'bad_manifest', error: BAD_MANIFEST }),
  };
}

const isWrongTab = (filled) =>
  filled.fills === 0 ||
  filled.code === 'wrong_host' ||
  filled.code === 'not_fixture';

/** Map one fill attempt to the single terminal record Relay must save. @returns {Terminal} */
function fillTerminal(filled) {
  if (filled.uncertain) {
    const receipt =
      filled.note ||
      'Submit may have begun. Outcome is uncertain. Do not submit again.';
    const fills = filled.fills || 1;
    const observed = { submitted: false, fills, receipt, uncertain: true };
    return { action: 'uncertain', observed, done: { ok: true, ...observed } };
  }
  if (isWrongTab(filled)) {
    const receipt =
      filled.note ||
      filled.error ||
      'Fixture tab was not the fictional form. Do not submit.';
    return {
      action: 'not-submitted',
      observed: { submitted: false, fills: 0, receipt },
      done: fail({ code: filled.code || 'not_fixture', error: receipt }),
    };
  }
  if (filled.submitted && filled.receipt) {
    const observed = { submitted: true, fills: 1, receipt: filled.receipt };
    return { action: 'complete', observed, done: { ok: true, ...observed } };
  }
  const receipt =
    filled.note ||
    'Fixture submit no-op; no confirmation heading. Do not submit again.';
  return {
    action: 'uncertain',
    observed: { submitted: false, fills: 1, receipt, uncertain: true },
    done: { ok: true, submitted: false, fills: 1, uncertain: true },
  };
}

export async function runFixtureSend(io, input) {
  const early = await refuseBeforeStart(io, input);
  if (early) return early;
  const workspace = await io.pageFetch('/api/workspace');
  if (workspace.status === 401 || typeof workspace.json?.viewer !== 'string')
    return refused(workspace, 'Sign in first.', { code: 'unauthenticated' });
  const viewer = workspace.json.viewer;
  const armed = await prepareAndArm(io, input, viewer);
  if (armed.refusal) return armed.refusal;
  const waited = await waitForAccept(io, armed.pin);
  if (waited.refusal) return waited.refusal;
  const { authorized } = waited;
  const permit = {
    viewer: authorized.viewer || viewer,
    id: authorized.id,
    digest: authorized.digest,
  };
  const begun = await io.pageFetch('/api/applications', {
    action: 'begin',
    ...permit,
  });
  const beginRefusal = refuseBegin(begun);
  if (beginRefusal) return beginRefusal;
  const manifest = readManifest(begun.json.operation?.manifest);
  if (!manifest) return recordTerminal(io, permit, badManifestTerminal());
  const filled = await io.fillOnce(manifest.fields, manifest.destination);
  return recordTerminal(io, permit, fillTerminal(filled));
}
