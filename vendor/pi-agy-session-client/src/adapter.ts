import { randomUUID } from 'node:crypto';
import { validate, type Launch } from './launch.js';
import { ActionGuard } from './guard.js';
import { ModeGuard, openSession, type Session } from './session.js';
import { Wire, type Packet } from './wire.js';

export { permissionDetails } from './guard.js';
export { isProfile, type Profile } from './policy.js';
export type { Launch, Session };
export type Decision =
  | { outcome: 'approved'; choice: 'allow_once' }
  | { outcome: 'declined'; choice: 'reject_once' }
  | { outcome: 'dismissed' };
export type Permission = {
  type: 'permission'; requestId: string; toolCall: Readonly<Record<string, unknown>>; signal: AbortSignal;
};
/** The session is being ended because AGY acted without the approval its profile needs. */
export type Violation = { type: 'violation'; message: string };
export type TaskEvent = Permission | Violation | { type: 'update'; update: Readonly<Record<string, unknown>> };
export type Phase = 'stopped' | 'starting' | 'ready' | 'prompting' | 'cancelling' | 'stopping' | 'unconfirmed';
export interface Task {
  start(input: Launch): Promise<Session>;
  prompt(text: string): Promise<{ stopReason: string }>;
  respond(requestId: string, decision: Decision): 'allow_once' | 'reject_once' | 'cancelled' | 'stale';
  cancel(): Promise<void>;
  status(): { phase: Phase; session?: Session; permissionId?: string; violation?: string };
  dispose(): Promise<void>;
}

type Pending = {
  id: string | number; requestId: string; toolCall: Packet; controller: AbortController; allow_once: string; reject_once: string;
};

// Exact wire-independent pairs only. Never infer approval from option names,
// order, free text or a Projects dialog's selected label.
function selection(value: Decision) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== 2) return;
  const outcome = Object.getOwnPropertyDescriptor(value, 'outcome')?.value;
  const choice = Object.getOwnPropertyDescriptor(value, 'choice')?.value;
  if (outcome === 'approved' && choice === 'allow_once') return 'allow_once';
  if (outcome === 'declined' && choice === 'reject_once') return 'reject_once';
}

function permissionOptions(options: Packet[]) {
  if (!Array.isArray(options) || !options.every(o => o && typeof o.optionId === 'string' && o.optionId.length) ||
      new Set(options.map(o => o.optionId)).size !== options.length) return;
  const allow = options.filter(o => o.kind === 'allow_once');
  const reject = options.filter(o => o.kind === 'reject_once');
  if (allow.length !== 1 || reject.length !== 1) return;
  return { allow_once: allow[0].optionId, reject_once: reject[0].optionId };
}

export function createTask(onEvent: (event: TaskEvent) => void | Promise<void>): Task {
  let phase: Phase = 'stopped';
  let wire: Wire | undefined;
  let session: Session | undefined;
  let actions: ActionGuard | undefined;
  let violation: string | undefined;
  let pending: Pending | undefined;
  let cleanup: Promise<void> | undefined;
  let finishCancel: (() => void) | undefined;
  let cancelling: Promise<void> | undefined;

  function respond(requestId: string, decision: Decision): ReturnType<Task['respond']> {
    const p = pending;
    if (!p || requestId !== p.requestId) return 'stale';
    pending = undefined;
    const choice = phase === 'prompting' && wire?.awaitingReply ? selection(decision) : undefined;
    const outcome = choice ? { outcome: 'selected', optionId: p[choice] } : { outcome: 'cancelled' };
    actions?.answered(session?.sessionId, p.toolCall, choice === 'allow_once');
    wire?.send({ id: p.id, result: { outcome } });
    p.controller.abort();
    return choice ?? 'cancelled';
  }

  function dismiss() {
    if (pending) respond(pending.requestId, { outcome: 'dismissed' });
  }

  function dispose(): Promise<void> {
    if (cleanup) return cleanup;
    if (!wire) return Promise.resolve();
    const owner = wire;
    phase = 'stopping';
    actions?.stop();
    cleanup = Promise.resolve().then(() => owner.close()).then(() => {
      session = undefined;
      wire = undefined;
      phase = 'stopped';
      finishCancel?.();
    }, error => {
      phase = 'unconfirmed';
      finishCancel?.();
      throw error;
    });
    dismiss();
    return cleanup;
  }

  function failed() { void dispose().catch(() => {}); } // retained for status and awaited dispose

  function violated(message: string) {
    violation = message;
    failed();
    try { void Promise.resolve(onEvent({ type: 'violation', message })).catch(() => {}); } catch {}
  }

  function receive({ method, params, id }: Packet, mode: ModeGuard) {
    const same = !!session && params?.sessionId === session.sessionId;
    if (id === undefined) {
      if (method !== 'session/update') return;
      // Also for other session IDs: an edit by a subagent is still an edit.
      if (!same && phase !== 'starting') return actions?.observe(params?.sessionId, params?.update);
      mode.checkUpdate(params.update);
      const owner = wire;
      if (phase === 'prompting' && owner?.awaitingReply) {
        Promise.resolve(onEvent({ type: 'update', update: params.update })).catch(() => { if (wire === owner) failed(); });
      }
      actions?.observe(params.sessionId, params.update);
      return;
    }
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) throw Error('Invalid ACP id');
    if (pending?.id === id) return dismiss();
    if (method !== 'session/request_permission') {
      wire?.send({ id, error: { code: -32601, message: 'Method not supported' } });
      return;
    }
    const choices = permissionOptions(params?.options);
    if (!same || pending || phase !== 'prompting' || !wire?.awaitingReply || !choices ||
        typeof params.toolCall?.toolCallId !== 'string' || !params.toolCall.toolCallId) {
      actions?.answered(params?.sessionId, params?.toolCall, false);
      wire?.send({ id, result: { outcome: { outcome: 'cancelled' } } });
      return;
    }
    const requestId = randomUUID();
    const controller = new AbortController();
    pending = { id, requestId, controller, toolCall: params.toolCall, ...choices };
    const refuse = () => respond(requestId, { outcome: 'dismissed' });
    try {
      Promise.resolve(onEvent({ type: 'permission', requestId, toolCall: params.toolCall, signal: controller.signal })).catch(refuse);
    } catch { refuse(); }
  }

  async function start(input: Launch) {
    if (phase !== 'stopped') throw Error('Task already active or cleanup unconfirmed');
    const config = validate(input);
    cleanup = undefined;
    phase = 'starting';
    violation = undefined;
    try {
      const mode = new ModeGuard();
      actions = new ActionGuard(config.permissions, config.cwd, () => !!pending, violated);
      const owner: Wire = wire = new Wire(config, packet => receive(packet, mode), () => { if (wire === owner) failed(); });
      const info = await openSession(owner, config, mode);
      if (wire !== owner || phase !== 'starting') throw Error('Task stopped during startup');
      session = info;
      phase = 'ready';
      return info;
    } catch (error) {
      if (!wire) phase = 'stopped';
      else await dispose();
      throw error;
    }
  }

  async function prompt(text: string) {
    if (phase !== 'ready' || !wire || !session || typeof text !== 'string' || !text.trim()) throw Error('Ready task and non-empty prompt required');
    phase = 'prompting';
    const owner = wire;
    try {
      const { stopReason } = await owner.call('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text }] });
      if (violation) throw Error(violation); // The reply can arrive together with the violation.
      if (typeof stopReason !== 'string' || !stopReason || pending || (cancelling && stopReason !== 'cancelled')) {
        throw Error('Invalid ACP turn completion');
      }
      if (wire === owner && !cleanup) phase = 'ready';
      finishCancel?.();
      return { stopReason };
    } catch (error) {
      if (wire === owner) await dispose();
      throw violation ? Error(violation) : error;
    }
  }

  function cancel(): Promise<void> {
    if (cleanup) return cleanup;
    if (phase === 'starting') return dispose();
    if (cancelling) return cancelling;
    if (phase !== 'prompting') return Promise.resolve();
    phase = 'cancelling';
    cancelling = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { void dispose().then(resolve, reject); }, 1000);
      finishCancel = () => {
        clearTimeout(timer);
        cancelling = finishCancel = undefined;
        if (phase === 'unconfirmed') reject(Error('AGY cleanup unconfirmed'));
        else resolve();
      };
    });
    wire!.send({ method: 'session/cancel', params: { sessionId: session!.sessionId } });
    dismiss();
    return cancelling;
  }

  return { start, prompt, respond, cancel, dispose, status: () => ({ phase, session, permissionId: pending?.requestId, violation }) };
}
