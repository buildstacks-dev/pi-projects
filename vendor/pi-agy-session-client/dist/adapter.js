import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PermissionGate } from './gate.js';
import { ActionGuard, callAction } from './guard.js';
import { validate } from './launch.js';
import { actionPaths, isCommand, isEdit, mayRunUnasked } from './policy.js';
import { ModeGuard, openSession } from './session.js';
import { Wire } from './wire.js';
export { permissionDetails } from './guard.js';
export { isProfile } from './policy.js';
// Exact wire-independent pairs only. Never infer approval from option names,
// order, free text or a Projects dialog's selected label.
function selection(value) {
    if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== 2)
        return;
    const outcome = Object.getOwnPropertyDescriptor(value, 'outcome')?.value;
    const choice = Object.getOwnPropertyDescriptor(value, 'choice')?.value;
    if (outcome === 'approved' && choice === 'allow_once')
        return 'allow_once';
    if (outcome === 'declined' && choice === 'reject_once')
        return 'reject_once';
}
function permissionOptions(options) {
    if (!Array.isArray(options) || !options.every(o => o && typeof o.optionId === 'string' && o.optionId.length) ||
        new Set(options.map(o => o.optionId)).size !== options.length)
        return;
    const allow = options.filter(o => o.kind === 'allow_once');
    const reject = options.filter(o => o.kind === 'reject_once');
    if (allow.length !== 1 || reject.length !== 1)
        return;
    return { allow_once: allow[0].optionId, reject_once: reject[0].optionId };
}
function normalizeGateCall(raw) {
    const name = typeof raw.name === 'string' ? raw.name : undefined;
    const args = raw.args && typeof raw.args === 'object' ? raw.args : undefined;
    const paths = actionPaths(args);
    const kind = isEdit({ name, paths }) ? 'edit' : isCommand({ name, paths }) ? 'execute' : undefined;
    const realToolCallId = typeof raw.id === 'string' && raw.id ? raw.id : undefined;
    const toolCallId = realToolCallId ?? `gate_${randomUUID()}`;
    const title = args?.CommandLine ?? args?.commandLine ?? args?.command ?? args?.Path ?? args?.path ?? args?.TargetFile ?? name;
    const firstPath = paths.find(p => typeof p === 'string');
    const toolCall = {
        toolCallId,
        ...(name ? { name } : {}),
        ...(kind ? { kind } : {}),
        ...(args ? { args, rawInput: args } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(firstPath ? { locations: [{ path: firstPath }] } : {}),
    };
    return { toolCall, realToolCallId };
}
export function createTask(onEvent) {
    let phase = 'stopped';
    let wire;
    let gate;
    let activeConfig;
    let session;
    let actions;
    let violation;
    let pending;
    const gateQueue = [];
    const approvedIds = new Set();
    const clearedIds = new Set();
    let cleanup;
    let finishCancel;
    let cancelling;
    const brainDir = () => join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain');
    const notesFor = (conversationId) => conversationId && /^[\w-]{8,64}$/.test(conversationId) ? join(brainDir(), conversationId) : undefined;
    function denyQueue(reason) {
        for (const req of gateQueue.splice(0))
            req.reply({ decision: 'deny', reason });
    }
    function openGatePermission(req) {
        if (phase !== 'prompting' || !wire?.awaitingReply) {
            req.reply({ decision: 'deny', reason: 'No active turn is running.' });
            return;
        }
        const { toolCall, realToolCallId } = normalizeGateCall(req.toolCall);
        const requestId = randomUUID();
        const controller = new AbortController();
        pending = { source: 'gate', requestId, toolCall, realToolCallId, controller, reply: req.reply };
        const refuse = () => respond(requestId, { outcome: 'dismissed' });
        try {
            Promise.resolve(onEvent({ type: 'permission', requestId, toolCall, signal: controller.signal })).catch(refuse);
        }
        catch {
            refuse();
        }
    }
    function drainGateQueue() {
        if (pending || phase !== 'prompting' || !wire?.awaitingReply)
            return;
        const next = gateQueue.shift();
        if (next)
            openGatePermission(next);
    }
    function handleGateRequest(req) {
        if (phase !== 'prompting' || !wire?.awaitingReply || !activeConfig || !session) {
            req.reply({ decision: 'deny', reason: 'No active turn is running.' });
            return;
        }
        const { toolCall, realToolCallId } = normalizeGateCall(req.toolCall);
        const what = callAction(toolCall);
        const effectiveCwd = req.cwd || activeConfig.cwd;
        const notes = notesFor(req.conversationId);
        if (mayRunUnasked(what, activeConfig.permissions, effectiveCwd, notes, activeConfig.worktree)) {
            if (realToolCallId) {
                clearedIds.add(realToolCallId);
                actions?.answered(session.sessionId, toolCall, true);
            }
            // `allow` is what stops AGY asking again. `{}` leaves a read, or an in-folder
            // edit with no worktree, to AGY's own rules. Never `force_ask`: that returns
            // before the command, and AGY can finish the command while the question is open.
            const contained = !!activeConfig.worktree && activeConfig.permissions === 'project-edits' && (isEdit(what) || isCommand(what));
            req.reply(contained ? { decision: 'allow' } : {});
            return;
        }
        if (pending)
            gateQueue.push(req);
        else
            openGatePermission(req);
    }
    function respond(requestId, decision) {
        const p = pending;
        if (!p || requestId !== p.requestId)
            return 'stale';
        pending = undefined;
        const choice = phase === 'prompting' && wire?.awaitingReply ? selection(decision) : undefined;
        actions?.answered(session?.sessionId, p.toolCall, choice === 'allow_once');
        if (p.source === 'acp') {
            const outcome = choice ? { outcome: 'selected', optionId: p[choice] } : { outcome: 'cancelled' };
            wire?.send({ id: p.id, result: { outcome } });
        }
        else if (choice === 'allow_once') {
            if (p.realToolCallId)
                approvedIds.add(p.realToolCallId);
            p.reply({ decision: 'allow' });
        }
        else {
            p.reply({ decision: 'deny', reason: choice === 'reject_once' ? 'The user did not allow this action.' : 'This permission request was cancelled.' });
        }
        p.controller.abort();
        drainGateQueue();
        return choice ?? 'cancelled';
    }
    function dismiss() {
        denyQueue('This turn was cancelled.');
        if (pending)
            respond(pending.requestId, { outcome: 'dismissed' });
    }
    function dispose() {
        if (cleanup)
            return cleanup;
        if (phase === 'stopped' && !wire && !gate)
            return Promise.resolve();
        const owner = wire;
        const ownerGate = gate;
        gate = undefined;
        activeConfig = undefined;
        approvedIds.clear();
        clearedIds.clear();
        phase = 'stopping';
        actions?.stop();
        cleanup = Promise.resolve().then(() => owner?.close()).then(() => {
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
        ownerGate?.close();
        return cleanup;
    }
    function failed() { void dispose().catch(() => { }); } // retained for status and awaited dispose
    function violated(message) {
        violation = message;
        failed();
        try {
            void Promise.resolve(onEvent({ type: 'violation', message })).catch(() => { });
        }
        catch { }
    }
    function receive({ method, params, id }, mode) {
        const same = !!session && params?.sessionId === session.sessionId;
        if (id === undefined) {
            if (method !== 'session/update')
                return;
            // Also for other session IDs: an edit by a subagent is still an edit.
            if (!same && phase !== 'starting')
                return actions?.observe(params?.sessionId, params?.update);
            mode.checkUpdate(params.update);
            const owner = wire;
            if (phase === 'prompting' && owner?.awaitingReply) {
                Promise.resolve(onEvent({ type: 'update', update: params.update })).catch(() => { if (wire === owner)
                    failed(); });
            }
            actions?.observe(params.sessionId, params.update);
            return;
        }
        if (typeof id !== 'string' && !Number.isSafeInteger(id))
            throw Error('Invalid ACP id');
        if (pending?.source === 'acp' && pending.id === id)
            return dismiss();
        if (method !== 'session/request_permission') {
            wire?.send({ id, error: { code: -32601, message: 'Method not supported' } });
            return;
        }
        const choices = permissionOptions(params?.options);
        const tid = typeof params?.toolCall?.toolCallId === 'string' ? params.toolCall.toolCallId : '';
        if (same && phase === 'prompting' && wire?.awaitingReply && choices && tid) {
            // The hook already blocked until this was allowed, or until the worktree check passed.
            // Answer AGY's own question too, so a version that still asks does not ask twice.
            if (approvedIds.delete(tid) || clearedIds.delete(tid)) {
                actions?.answered(session.sessionId, params.toolCall, true);
                wire.send({ id, result: { outcome: { outcome: 'selected', optionId: choices.allow_once } } });
                return;
            }
            if (activeConfig?.worktree && activeConfig.permissions === 'project-edits') {
                const what = callAction(params.toolCall);
                if ((isEdit(what) || isCommand(what)) && mayRunUnasked(what, activeConfig.permissions, activeConfig.cwd, brainDir(), activeConfig.worktree)) {
                    actions?.answered(session.sessionId, params.toolCall, true);
                    wire.send({ id, result: { outcome: { outcome: 'selected', optionId: choices.allow_once } } });
                    return;
                }
            }
        }
        if (!same || pending || phase !== 'prompting' || !wire?.awaitingReply || !choices || !tid) {
            actions?.answered(params?.sessionId, params?.toolCall, false);
            wire?.send({ id, result: { outcome: { outcome: 'cancelled' } } });
            return;
        }
        const requestId = randomUUID();
        const controller = new AbortController();
        pending = { source: 'acp', id, requestId, controller, toolCall: params.toolCall, ...choices };
        const refuse = () => respond(requestId, { outcome: 'dismissed' });
        try {
            Promise.resolve(onEvent({ type: 'permission', requestId, toolCall: params.toolCall, signal: controller.signal })).catch(refuse);
        }
        catch {
            refuse();
        }
    }
    async function start(input) {
        if (phase !== 'stopped')
            throw Error('Task already active or cleanup unconfirmed');
        const config = validate(input);
        cleanup = undefined;
        phase = 'starting';
        violation = undefined;
        approvedIds.clear();
        clearedIds.clear();
        try {
            const mode = new ModeGuard();
            activeConfig = config;
            actions = new ActionGuard(config.permissions, config.cwd, () => !!pending, violated, config.worktree);
            const ownerGate = await PermissionGate.create(handleGateRequest);
            if (phase !== 'starting') {
                ownerGate.close();
                throw Error('Task stopped during startup');
            }
            gate = ownerGate;
            const owner = wire = new Wire(config, ownerGate.path, packet => receive(packet, mode), () => { if (wire === owner)
                failed(); });
            const info = await openSession(owner, config, mode);
            if (wire !== owner || phase !== 'starting')
                throw Error('Task stopped during startup');
            session = info;
            phase = 'ready';
            return info;
        }
        catch (error) {
            if (!wire && !gate)
                phase = 'stopped';
            else
                await dispose();
            throw error;
        }
    }
    async function prompt(text) {
        if (phase !== 'ready' || !wire || !session || typeof text !== 'string' || !text.trim())
            throw Error('Ready task and non-empty prompt required');
        phase = 'prompting';
        approvedIds.clear();
        clearedIds.clear();
        const owner = wire;
        try {
            const { stopReason } = await owner.call('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text }] });
            if (violation)
                throw Error(violation); // The reply can arrive together with the violation.
            if (typeof stopReason !== 'string' || !stopReason || pending || gateQueue.length || (cancelling && stopReason !== 'cancelled')) {
                throw Error('Invalid ACP turn completion');
            }
            if (wire === owner && !cleanup)
                phase = 'ready';
            finishCancel?.();
            return { stopReason };
        }
        catch (error) {
            if (wire === owner)
                await dispose();
            throw violation ? Error(violation) : error;
        }
        finally {
            approvedIds.clear();
            clearedIds.clear();
        }
    }
    function cancel() {
        if (cleanup)
            return cleanup;
        if (phase === 'starting')
            return dispose();
        if (cancelling)
            return cancelling;
        if (phase !== 'prompting')
            return Promise.resolve();
        phase = 'cancelling';
        cancelling = new Promise((resolve, reject) => {
            const timer = setTimeout(() => { void dispose().then(resolve, reject); }, 1000);
            finishCancel = () => {
                clearTimeout(timer);
                cancelling = finishCancel = undefined;
                if (phase === 'unconfirmed')
                    reject(Error('AGY cleanup unconfirmed'));
                else
                    resolve();
            };
        });
        wire.send({ method: 'session/cancel', params: { sessionId: session.sessionId } });
        dismiss();
        return cancelling;
    }
    return { start, prompt, respond, cancel, dispose, status: () => ({ phase, session, permissionId: pending?.requestId, violation }) };
}
