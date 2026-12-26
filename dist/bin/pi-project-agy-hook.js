#!/usr/bin/env node
// AGY's PreToolUse hook. AGY runs it before each tool, through the shell line in src/config/agy-hook.ts, which asks the user
// when this program fails. It only ever adds a question. `{}` leaves the decision to AGY's own rules.
import { isProfile, mayRunUnasked } from "#agy-policy";
import { homedir } from "node:os";
import path from "node:path";
const say = (text) => process.stdout.write(text, () => process.exit(0));
const ask = (reason) => say(JSON.stringify({ decision: "force_ask", reason }));
setTimeout(() => ask("Pi Projects could not check this action in time."), 5000);
let input = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => { input += chunk; }).on("end", () => {
    const { PI_PROJECTS_AGY_PROFILE: profile, PI_PROJECTS_AGY_FOLDER: folder } = process.env;
    try {
        const { toolCall: { name, args }, conversationId } = JSON.parse(input);
        if (!isProfile(profile) || !folder || typeof name !== "string")
            throw new Error();
        const notes = /^[\w-]{8,64}$/.test(conversationId ?? "") ? path.join(homedir(), ".gemini", "antigravity-cli", "brain", conversationId) : undefined;
        if (mayRunUnasked({ name, paths: [args?.Path], args }, profile, folder, notes))
            say("{}");
        else
            ask(profile === "ask-first" ? "This Pi Projects thread asks before every edit and command." : "This Pi Projects thread asks before commands and before changes outside its folder.");
    }
    catch {
        ask("Pi Projects could not check this action.");
    }
});
