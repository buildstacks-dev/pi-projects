import { createTask, permissionDetails } from './adapter.js';
const clean = (text) => text.replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' ? c : ' ');
// TUI commands only. ACP output goes to UI, never Pi's conversation or tools.
// A host package can pass its own confirmed setup, read and checked at
// each start and prompt. The flags are then not registered. Loading never starts an agent either way.
export default function extension(pi, setup) {
    let task;
    if (!setup) {
        pi.registerFlag('agy-bin', { type: 'string', description: 'Absolute installed agy path' });
        pi.registerFlag('agy-permissions', { type: 'string', description: 'Required: project-edits or ask-first' });
    }
    function command(name, description, run) {
        pi.registerCommand(name, { description, async handler(args, ctx) {
                if (ctx.mode !== 'tui' || !ctx.hasUI || !ctx.isProjectTrusted())
                    throw Error('AGY commands require a trusted Pi TUI session');
                await run(args.trim(), ctx);
            } });
    }
    command('agy-start', 'Start one AGY task and list models: /agy-start [modelId]', async (args, ctx) => {
        if (task && task.status().phase !== 'stopped')
            throw Error('Stop the current AGY task first');
        const { binary, permissions } = await setup?.(ctx.cwd) ?? {
            binary: pi.getFlag('agy-bin'), permissions: pi.getFlag('agy-permissions'),
        };
        const { ui } = ctx;
        let output = '';
        const client = createTask(async (event) => {
            if (event.type === 'update') {
                const { sessionUpdate, content } = event.update;
                const text = content?.text;
                if (sessionUpdate === 'agent_message_chunk' && typeof text === 'string') {
                    output = (output + clean(text)).slice(-32000);
                    ui.setWidget('agy', output.split('\n').slice(-24));
                }
                return;
            }
            if (event.type === 'violation')
                return ui.notify(event.message, 'error');
            const details = permissionDetails(event.toolCall);
            if (!details) {
                ui.notify('AGY permission details too large; dismissed', 'warning');
                client.respond(event.requestId, { outcome: 'dismissed' });
                return;
            }
            const answer = await ui.select(`AGY permission: ${details.hidden ? `(${details.hidden} characters of the new text are not shown) ` : ''}${clean(details.text)}`, ['Reject once', 'Allow once'], {
                signal: event.signal, blockedKind: 'permission',
            });
            client.respond(event.requestId, answer === 'Allow once' ? { outcome: 'approved', choice: 'allow_once' } :
                answer === 'Reject once' ? { outcome: 'declined', choice: 'reject_once' } : { outcome: 'dismissed' });
        });
        task = client;
        const info = await client.start({
            binary, permissions, cwd: ctx.cwd, modelId: args || undefined,
        });
        ui.notify(clean(`AGY ready: ${info.modelId ?? 'agent default'}. Models: ${info.models.join(', ') || 'not advertised'}`), 'info');
    });
    command('agy', 'Prompt the active AGY task', async (args, ctx) => {
        if (!task || task.status().phase !== 'ready' || !args)
            throw Error('Start with /agy-start, then /agy <prompt> when ready');
        const client = task;
        await setup?.(ctx.cwd);
        if (task !== client)
            throw Error('The AGY task changed');
        // Return control to the editor so /agy-cancel and /agy-stop remain available.
        void client.prompt(args).then(({ stopReason }) => {
            if (task === client)
                ctx.ui.notify(`AGY: ${clean(stopReason)}`, 'info');
        }, () => { if (task === client)
            ctx.ui.notify('AGY prompt stopped or failed', 'warning'); });
    });
    command('agy-status', 'Show AGY task status', async (_, ctx) => ctx.ui.notify(task?.status().phase ?? 'stopped', 'info'));
    command('agy-cancel', 'Cancel the current AGY turn', async () => { await task?.cancel(); });
    command('agy-stop', 'Dispose of the AGY task before restarting', async (_, ctx) => {
        await task?.dispose();
        ctx.ui.setWidget('agy', undefined);
    });
    pi.on('session_shutdown', async () => { await task?.dispose(); });
}
