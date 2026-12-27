#!/usr/bin/env node
// AGY's PreToolUse hook. AGY runs it synchronously before each tool and does not start the tool until this
// program exits. The shell line in src/config/agy-hook.ts fails closed with `deny` when this program fails.
// When PI_PROJECTS_AGY_GATE is set, an action that must be asked blocks here until the user answers. `deny`
// is the hard block. `allow` is used only when the action is shown to stay inside a worktree. `{}` leaves
// reads, and in-folder edits without a worktree, to AGY's own rules. `force_ask` is never returned: AGY can
// finish a command while that question is still open.
import { actionPaths, isCommand, isEdit, isProfile, mayRunUnasked } from "#agy-policy";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
let done = false;
const say = (text) => {
    if (done)
        return;
    done = true;
    process.stdout.write(text, () => process.exit(0));
};
const deny = (reason) => say(JSON.stringify({ decision: "deny", reason }));
// Must stay shorter than AGY's hooks.json timeout (3600s) so this hook always exits 0 with `deny` before AGY can fail open.
const STDIN_TIMEOUT_MS = 5_000;
const GATE_TIMEOUT_MS = 3_540_000;
let timer = setTimeout(() => deny("Pi Projects could not check this action in time."), STDIN_TIMEOUT_MS);
let input = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { input += chunk; }).on("end", () => {
    const { PI_PROJECTS_AGY_PROFILE: profile, PI_PROJECTS_AGY_FOLDER: folder, PI_PROJECTS_AGY_GATE: gate, PI_PROJECTS_AGY_WORKTREE: worktreeRoot, PI_PROJECTS_AGY_REPO: worktreeRepo, } = process.env;
    try {
        const parsed = JSON.parse(input);
        const toolCall = parsed?.toolCall;
        const { name, args } = toolCall ?? {};
        const conversationId = typeof parsed?.conversationId === "string" ? parsed.conversationId : undefined;
        const cwd = typeof parsed?.cwd === "string" && parsed.cwd ? parsed.cwd : folder;
        if (!isProfile(profile) || !folder || !cwd || typeof name !== "string")
            throw new Error();
        const notes = conversationId && /^[\w-]{8,64}$/.test(conversationId)
            ? path.join(homedir(), ".gemini", "antigravity-cli", "brain", conversationId) : undefined;
        const worktree = worktreeRoot
            ? { root: worktreeRoot, ...(worktreeRepo ? { repo: worktreeRepo } : {}) } : undefined;
        const action = { name, paths: actionPaths(args), args };
        // Fast path for read-only tools: leave the decision to AGY's own rules (e.g. outside reads still prompt).
        if (!isEdit(action) && !isCommand(action) && mayRunUnasked(action, profile, cwd, notes, worktree)) {
            say("{}");
            return;
        }
        if (gate) {
            clearTimeout(timer);
            timer = setTimeout(() => deny("Timed out waiting for your permission answer, so this action was blocked."), GATE_TIMEOUT_MS);
            const socket = createConnection(gate);
            let buf = "";
            socket.setEncoding("utf8");
            socket.on("connect", () => {
                socket.write(JSON.stringify({ toolCall: { id: toolCall.id, name, args }, cwd, conversationId }) + "\n");
            });
            socket.on("data", (chunk) => {
                buf += chunk;
                const nl = buf.indexOf("\n");
                if (nl < 0)
                    return;
                const line = buf.slice(0, nl);
                socket.end();
                try {
                    const reply = JSON.parse(line);
                    if (!reply || typeof reply !== "object" || Array.isArray(reply))
                        throw new Error();
                    say(JSON.stringify(reply));
                }
                catch {
                    deny("Pi Projects returned an invalid permission response, so this action was blocked.");
                }
            });
            socket.on("error", () => deny("Pi Projects permission gate is unavailable, so this action was blocked."));
            socket.on("close", () => deny("Pi Projects permission gate closed before answering, so this action was blocked."));
            return;
        }
        // No live gate (e.g. startup self-check): evaluate policy directly and fail closed with `deny` if approval is needed.
        if (mayRunUnasked(action, profile, cwd, notes, worktree)) {
            const contained = !!worktree && profile === "project-edits" && (isEdit(action) || isCommand(action));
            say(contained ? JSON.stringify({ decision: "allow" }) : "{}");
        }
        else {
            deny(profile === "ask-first"
                ? "This Pi Projects thread asks before every edit and command."
                : worktree
                    ? "This action is not contained in the worktree and requires your permission."
                    : "This Pi Projects thread asks before commands and before changes outside its folder.");
        }
    }
    catch {
        deny("Pi Projects could not check this action, so it was blocked.");
    }
});
