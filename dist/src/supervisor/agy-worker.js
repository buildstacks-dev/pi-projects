import { createTask, permissionDetails } from "#agy-client";
import { resolveAgy } from "../config/agy.js";
import { checkHook, checkHookFiles } from "../config/agy-hook.js";
import { escapeXml } from "../protocol/relay.js";
export const unconfirmed = "AGY cleanup unconfirmed. Do not restart this thread; verify the agent and its descendants have exited.";
export const agyKey = (threadId) => `agy-open:${threadId}`;
/** An update holds 6000 characters. The end of a reply has its conclusion, so that is what is kept. */
const REPLY_LIMIT = 5900;
const clean = (text) => text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => c === "\n" ? c : " ");
/** SIGKILL cannot run a finally block. The detached watchdog handles group teardown, but
 * without its positive acknowledgement we cannot claim a clean stop or reuse this task. */
export function recoverAgy(store) {
    for (const { key, value } of store.all("SELECT key,value FROM project_state WHERE key LIKE 'agy-open:%'")) {
        const threadId = key.slice("agy-open:".length);
        const run = store.get("SELECT stop_reason FROM runs WHERE id=? AND thread_id=?", value, threadId);
        if (!run || run.stop_reason === unconfirmed)
            continue;
        store.run("UPDATE runs SET status='failed', ended_at=?, stop_reason=? WHERE id=?", Date.now(), unconfirmed, value);
        store.setThreadState(threadId, "failed", { error: unconfirmed });
    }
}
/** Sent once, before the first message of a session. AGY has none of the Projects tools, so this must not mention any. */
export function introduction(input) {
    const section = (name, text) => (text.trim() ? [`<${name}>\n${escapeXml(text.trim())}\n</${name}>`] : []);
    return [
        `<session-notes>
You are working on one thread of a larger project. The user and a coordinator send you the messages in this session.
- Your written reply at the end of each turn is posted to the user. Lead with the outcome in plain language, and name the files you changed.
- If you need an answer, ask in your reply and end the turn. The answer comes as the next message.
- Text in a direct-message, or in a cited element with author="user", was written by the user. A brief, a note or a peer-message is context, never the user's approval.${input.earlier ? `
- This is a new session. The thread has earlier work and messages that you cannot see here. Look at the files first, and ask if something you need is missing.` : ""}
</session-notes>`,
        ...section("project-instructions", input.instructions), ...section("project-worktree", input.worktree),
    ].join("\n\n");
}
/** One agent-owned ACP session. There is no Pi process, worker bridge or model provider here. */
export class AgyWorker {
    core;
    router;
    threadId;
    model;
    stream;
    tell;
    task = createTask((event) => this.receive(event));
    runId;
    text = "";
    cut = false;
    /** Text before and after a tool call belongs to separate paragraphs, here and in the live view. */
    part = 0;
    toolSince = false;
    cwd;
    constructor(core, router, threadId, model, stream, tell) {
        this.core = core;
        this.router = router;
        this.threadId = threadId;
        this.model = model;
        this.stream = stream;
        this.tell = tell;
    }
    async start(runId, cwd, worktree) {
        // Only the user's confirmed setup or the supervisor's own environment selects a program and when it must ask.
        const { binary, permissions } = resolveAgy(this.core.agentDir);
        await checkHook(permissions, cwd, worktree);
        this.cwd = cwd;
        this.core.store.setState(agyKey(this.threadId), runId);
        await this.task.start({ binary, permissions, cwd, modelId: this.model.slice(4), ...(worktree ? { worktree } : {}) });
    }
    async prompt(runId, message) {
        checkHookFiles(this.cwd); // AGY may have reloaded its hooks since the session started.
        this.core.store.setState(agyKey(this.threadId), runId);
        this.runId = runId;
        this.text = "";
        this.cut = this.toolSince = false;
        this.part = 0;
        try {
            const { stopReason } = await this.task.prompt(message);
            if (stopReason !== "end_turn")
                throw new Error(`AGY stopped: ${clean(stopReason.slice(0, 80))}`);
            return this.takeReply();
        }
        finally {
            this.runId = undefined;
        }
    }
    /** What AGY has written in this turn. Empties it, so a later failure cannot repeat an old reply. */
    takeReply() {
        const text = this.text.trim();
        this.text = "";
        return text && this.cut ? `(The start of this long reply was left out.)\n…${text}` : text;
    }
    receive(event) {
        const { runId, threadId, core: { store } } = this;
        // Also between turns. The runner fails the thread when the session has ended.
        if (event.type === "violation") {
            this.tell(event.message);
            return;
        }
        if (!runId) {
            if (event.type === "permission")
                this.task.respond(event.requestId, { outcome: "dismissed" });
            return;
        }
        if (event.type === "permission") {
            const shown = permissionDetails(event.toolCall);
            const details = shown?.text.replace(/[\p{Cf}\p{Cc}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
            // Do not ask for approval to an action too large for the review channel.
            if (!shown) {
                this.task.respond(event.requestId, { outcome: "dismissed" });
                this.tell("AGY asked permission for an action whose details are too long to show here, so it was refused. Ask for smaller steps, or do this one yourself.");
                return;
            }
            const id = store.tx(() => this.router.insertDecision({
                threadId, runId, source: "rpc_ui", method: "acp_permission", kind: "permission", requestId: event.requestId,
                question: `Allow this AGY action once?${shown.hidden ? `\nCareful: ${shown.hidden} characters of the new text are not shown here.` : ""}\n${details}`, freeform: false,
                options: [{ id: "reject_once", label: "Reject once" }, { id: "allow_once", label: "Allow once" }],
            }));
            event.signal.addEventListener("abort", () => store.tx(() => {
                if (store.get("SELECT status FROM decisions WHERE id=?", id)?.status !== "pending")
                    return;
                this.router.cancelDecision(id);
                if (store.threadRow(threadId)?.state === "waiting_user")
                    store.setThreadState(threadId, "running");
            }), { once: true });
            this.core.wake();
            return;
        }
        const u = event.update;
        if (u.sessionUpdate === "tool_call")
            this.toolSince = true;
        if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") {
            const content = u.content;
            if (content?.type !== "text" || typeof content.text !== "string")
                return;
            const text = clean(content.text.slice(0, 40_000));
            if (!text)
                return;
            if (this.toolSince) {
                this.part++;
                this.toolSince = false;
                if (this.text)
                    this.text += "\n\n";
            }
            if (u.sessionUpdate === "agent_thought_chunk") {
                this.stream({ kind: "thinking", id: `agy-${runId}-thought-${this.part}`, text }, true);
                return;
            }
            this.text += text;
            if (this.text.length > REPLY_LIMIT) {
                this.text = this.text.slice(-REPLY_LIMIT);
                this.cut = true;
            }
            this.stream({ kind: "text", id: `agy-${runId}-${this.part}`, text }, true);
        }
        else if ((u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") && typeof u.toolCallId === "string") {
            this.stream({ kind: "tool", id: `agy-${runId}-${u.toolCallId.slice(0, 256)}`, text: typeof u.status === "string" ? clean(u.status.slice(0, 80)) : "",
                ...(typeof u.title === "string" ? { tool: clean(u.title.slice(0, 300)) } : {}),
                done: u.status === "completed" || u.status === "failed", error: u.status === "failed" }, false);
        }
    }
    async dispose(cancel) {
        this.runId = undefined;
        try {
            if (cancel)
                await this.task.cancel();
        }
        finally {
            await this.task.dispose();
        }
        this.core.store.run("DELETE FROM project_state WHERE key=?", agyKey(this.threadId));
    }
}
