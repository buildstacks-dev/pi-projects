import { join } from 'node:path';
import { actionPaths, isCommand, isEdit, mayRunUnasked } from './policy.js';
const grace = 3000; // time for AGY to ask about an action it already shows as running
export function callAction(call) {
    const args = call.args ?? call.rawInput;
    const text = (value) => typeof value === 'string' && value ? value : undefined;
    const list = (value) => Array.isArray(value) ? value : [];
    const paths = [...list(call.locations).map(l => l?.path), ...actionPaths(call.args), ...actionPaths(call.rawInput),
        ...list(call.content).filter(c => c?.type === 'diff').map(c => c.path)].filter(path => path !== undefined);
    return { name: text(call.name), kind: text(call.kind), paths, args: args && typeof args === 'object' ? args : undefined };
}
function describe(what, call) {
    const clean = (value) => String(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300);
    if (isEdit(what))
        return `a file change (${what.paths.length ? [...new Set(what.paths)].map(clean).join(', ').slice(0, 600) : 'no path given'})`;
    if (isCommand(what))
        return `a command (${clean(what.args?.CommandLine ?? what.args?.commandLine ?? what.args?.command ?? call.title ?? what.name ?? 'no details given')})`;
    return `the tool ${clean(what.name ?? call.title ?? 'with no name')}`;
}
// Compares what AGY reports with what the user allowed. AGY owns its tools, so
// this sees an action only when AGY reports it. It cannot prevent or undo one.
export class ActionGuard {
    profile;
    cwd;
    asking;
    violated;
    worktree;
    calls = new Map();
    notes = join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain');
    stopped = false;
    constructor(profile, cwd, asking, violated, worktree) {
        this.profile = profile;
        this.cwd = cwd;
        this.asking = asking;
        this.violated = violated;
        this.worktree = worktree;
    }
    call(session, id) {
        const key = JSON.stringify([session, id]);
        let call = this.calls.get(key);
        if (!call)
            this.calls.set(key, call = { details: {} });
        return call;
    }
    /** The latest answer counts. No answer, or a refused question, is not permission. */
    answered(session, toolCall, allowed) {
        if (typeof toolCall?.toolCallId === 'string')
            this.call(session, toolCall.toolCallId).allowed = allowed;
    }
    observe(session, update) {
        if (update?.sessionUpdate !== 'tool_call' && update?.sessionUpdate !== 'tool_call_update')
            return;
        if (typeof update.toolCallId !== 'string')
            throw Error('Invalid ACP tool call');
        const call = this.call(session, update.toolCallId);
        if (call.done)
            return;
        for (const [key, value] of Object.entries(update))
            if (value !== undefined && value !== null)
                call.details[key] = value;
        const { status } = call.details;
        if (status === 'in_progress')
            this.wait(call);
        if (status !== 'completed' && status !== 'failed')
            return;
        clearTimeout(call.timer);
        const what = callAction(call.details);
        const fine = call.allowed || mayRunUnasked(what, this.profile, this.cwd, this.notes, this.worktree) ||
            // A refused action, or an edit that could not be made, ends as failed. A
            // failed command that nobody was asked about may still have run.
            (status === 'failed' && (call.allowed === false || !isCommand(what)));
        if (!fine)
            this.report(call, call.allowed === false ? 'although it was not allowed' : 'without asking');
        call.done = true;
        call.details = {};
    }
    wait(call) {
        if (call.timer || call.allowed !== undefined)
            return;
        call.timer = setTimeout(() => {
            call.timer = undefined;
            if (this.stopped || call.done || call.allowed !== undefined || mayRunUnasked(callAction(call.details), this.profile, this.cwd, this.notes, this.worktree))
                return;
            if (this.asking())
                this.wait(call); // It may be next in line behind an open question.
            else
                this.report(call, 'without asking');
        }, grace);
        call.timer.unref();
    }
    report(call, how) {
        if (this.stopped)
            return;
        this.stop();
        this.violated(`AGY reported ${describe(callAction(call.details), call.details)} ${how}, so its session was ended. ` +
            'This was noticed only after AGY reported it, so it may already have happened. Check the result before you go on.');
    }
    stop() {
        this.stopped = true;
        for (const { timer } of this.calls.values())
            clearTimeout(timer);
    }
}
const long = new Set(['Content', 'Target', 'Replacement', 'newText', 'oldText']);
/** The action for a permission question. AGY repeats itself on the wire, so the
 * copies are left out. Only the text of a file change may be shortened, and
 * `hidden` says by how much. Undefined when it is too long to ask about. */
export function permissionDetails(toolCall) {
    const { args, rawInput, content, ...rest } = toolCall;
    const input = rawInput ?? args;
    const shown = { ...rest, ...(input === undefined ? {} : { input }) };
    if (args !== undefined && JSON.stringify(args) !== JSON.stringify(input))
        shown.args = args;
    if (content !== undefined && !(Array.isArray(content) && content.every(c => c?.type === 'diff' && c.path === input?.Path && c.newText === input?.Content && c.oldText == null)))
        shown.content = content;
    let hidden = 0;
    const text = (shorten) => JSON.stringify(shown, (key, value) => {
        if (!shorten || !long.has(key) || typeof value !== 'string' || value.length <= 1000)
            return value;
        hidden += value.length - 1000;
        return `${value.slice(0, 1000)}… (${value.length - 1000} more characters)`;
    });
    const full = text(false);
    if (full.length <= 4096)
        return { text: full, hidden };
    const short = isEdit(callAction(toolCall)) ? text(true) : full;
    return short.length <= 4096 ? { text: short, hidden } : undefined;
}
