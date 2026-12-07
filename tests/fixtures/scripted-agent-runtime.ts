// Test double for the agent control plane: a scripted runtime that walks
// read -> answer -> prepare -> progress without calling OpenAI. Production
// has only the live runtime; tests inject this through deps.runtime.
import type {
  AgentRuntime,
  AgentRuntimeStatus,
  RequiredAction,
  RuntimeSnapshot,
} from '../../lib/agent-runtime.ts';
import { parseArguments } from '../../lib/agent-runtime-park.ts';

type Phase =
  | 'await_read'
  | 'await_answer'
  | 'await_prepare'
  | 'await_progress'
  | 'idle'
  | 'cancelled'
  | 'failed';

type State = {
  job_id: string;
  turn_id: string;
  seq: number;
  phase: Phase;
  destination?: string;
  answer?: string;
};

const TERMINAL: Partial<Record<Phase, AgentRuntimeStatus>> = {
  cancelled: 'cancelled',
  failed: 'failed',
  idle: 'idle',
};
const QUESTION = {
  field_key: 'work_authorization.us',
  question: 'Are you authorized to work in the United States?',
  label: 'Work authorization',
};
const PROGRESS_NOTE =
  'Digest frozen. Waiting for the browser operative. Agent cannot begin.';

function pendingCall(state: State): [string, Record<string, unknown>] | null {
  if (state.phase === 'await_read')
    return ['relay_read_job', { job_id: state.job_id }];
  if (state.phase === 'await_answer') return ['relay_request_answer', QUESTION];
  if (state.phase === 'await_progress')
    return ['relay_record_progress', { note: PROGRESS_NOTE }];
  if (state.phase !== 'await_prepare') return null;
  const fields = [
    { label: 'Full name', value: 'Avery Example', unknown: false },
    { label: QUESTION.label, value: state.answer ?? '', unknown: false },
  ];
  return [
    'relay_prepare_application',
    { destination: state.destination, fields, files: [] },
  ];
}

function snapshot(state: State, id: string): RuntimeSnapshot {
  const pending = pendingCall(state);
  const actions: RequiredAction[] = pending
    ? [
        {
          type: 'function_call',
          turn_id: state.turn_id,
          call_id: `call_${state.seq}`,
          name: pending[0],
          arguments: pending[1],
        },
      ]
    : [];
  return {
    provider_session_id: id,
    status: TERMINAL[state.phase] ?? 'requires_action',
    turn_id: state.turn_id,
    required_actions: actions,
    provider_state: JSON.stringify(state),
  };
}

function firstText(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string' && v !== '');
}

function afterRead(state: State, output: string): State {
  const body = parseArguments(output);
  const facts: unknown[] = Array.isArray(body.facts) ? body.facts : [];
  if (typeof body.url !== 'string' || !body.url.startsWith('https://'))
    return { ...state, phase: 'failed' };
  const next = { ...state, destination: body.url, seq: state.seq + 1 };
  const verified = facts.some((f) => {
    const key = (f as { field_key?: unknown } | null)?.field_key;
    return typeof key === 'string' && key.startsWith('work_authorization');
  });
  if (!verified) return { ...next, phase: 'await_answer' };
  const claim = (facts[0] as { claim?: unknown } | undefined)?.claim;
  const answer = typeof claim === 'string' ? claim : 'Authorized to work.';
  return { ...next, phase: 'await_prepare', answer };
}

function afterResult(state: State, output: string): State {
  if (state.phase === 'await_read') return afterRead(state, output);
  if (state.phase === 'await_answer') {
    const body = parseArguments(output);
    const answer = firstText(body.answer, body.claim) ?? 'Answered.';
    return { ...state, seq: state.seq + 1, phase: 'await_prepare', answer };
  }
  if (state.phase === 'await_prepare')
    return { ...state, seq: state.seq + 1, phase: 'await_progress' };
  if (state.phase === 'await_progress') return { ...state, phase: 'idle' };
  return state;
}

export function createScriptedRuntime(jobId: string): AgentRuntime {
  const fresh = (id: string): State => ({
    job_id: jobId,
    // The control plane deduplicates by owner/turn/call across sessions.
    turn_id: `${id}:turn_1`,
    seq: 1,
    phase: 'await_read',
  });
  const parse = (raw: string): State => {
    if (!raw) return { ...fresh(''), turn_id: 'turn_1' };
    const parsed = JSON.parse(raw) as State;
    if (parsed.job_id !== jobId)
      return { ...fresh(''), turn_id: 'turn_1', phase: 'failed' };
    return parsed;
  };
  return {
    async start(input) {
      const id = input.provider_session_id.replace(/^pending_/, 'scripted_');
      return snapshot(fresh(id), id);
    },
    async sendInput(id, _text, state) {
      return snapshot(parse(state), id);
    },
    async getState(id, state) {
      return snapshot(state ? parse(state) : fresh(id), id);
    },
    async cancel(id, state) {
      return snapshot({ ...parse(state), phase: 'cancelled' }, id);
    },
    async returnToolResult(id, result, state) {
      const current = parse(state);
      if (current.phase === 'cancelled') return snapshot(current, id);
      if (!result.success) return snapshot({ ...current, phase: 'failed' }, id);
      return snapshot(afterResult(current, result.output ?? ''), id);
    },
  };
}
