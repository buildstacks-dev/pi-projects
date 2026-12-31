import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { isExecutable, which } from "../config/preflight.js";
import { LineDecoder } from "../protocol/wire.js";
import { pidStartedAt } from "../supervisor/util.js";
const MIN_REVISION = 31;
// Never run Rex.app/Contents/MacOS/Rex: that is the GUI, which ignores CLI flags and hangs.
const HELPER = "Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
export function rexCandidates(platform = process.platform) {
    return platform === "darwin"
        ? [`/Applications/${HELPER}`, path.join(homedir(), "Applications", HELPER)]
        : [path.join(homedir(), ".local/bin/rex"), "/usr/local/bin/rex", "/usr/bin/rex"];
}
export function findRex() {
    if (isExecutable(process.env.REX_BIN))
        return process.env.REX_BIN;
    return which("rex") ?? rexCandidates().find((file) => isExecutable(file));
}
/** Labels are shown by Rex and never parsed, but control characters and leading dashes have no place in them. */
export function safeLabel(label, max = 48) {
    const clean = label.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().replace(/^-+/, "");
    return (clean.length > max ? `${clean.slice(0, max - 1)}…` : clean) || "Untitled";
}
export class RexAdapter {
    bin;
    constructor(bin) {
        this.bin = bin;
    }
    exec(args, timeout = 12_000) {
        return new Promise((resolve, reject) => {
            execFile(this.bin, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
                if (error)
                    reject(new Error(`rex ${args[0]} failed: ${(stderr || error.message).trim().slice(0, 400)}`));
                else
                    resolve(stdout);
            });
        });
    }
    async json(args, timeout) { return JSON.parse(await this.exec(args, timeout)); }
    static async verify(block = process.env.REX_BLOCK, bin = findRex()) {
        if (!bin)
            return { available: false, problem: `Rex was not found (looked in REX_BIN, PATH, ${rexCandidates().join(", ")}). Pi Projects needs Rex: install and start Rex, then open Pi in a Rex pane.` };
        // `rex whoami` also succeeds outside Rex, so the variable is the real test.
        if (!block)
            return { available: false, bin, problem: "This terminal is not inside Rex (REX_BLOCK is unset). Pi Projects needs Rex: start Rex and open Pi in a Rex pane." };
        const rex = new RexAdapter(bin);
        try {
            await rex.json(["whoami", "--json"], 3000);
            const revision = Number((await rex.json(["version", "--json"], 3000)).api_revision);
            if (!(revision >= MIN_REVISION))
                return { available: false, bin, problem: `Rex is too old (API revision ${revision}, needs ${MIN_REVISION}). Pi Projects needs Rex: update and start Rex, then open Pi in a Rex pane.` };
            return { available: true, bin };
        }
        catch (error) {
            return { available: false, bin, problem: `Rex did not respond: ${error.message}. Pi Projects needs Rex: start Rex, then open Pi in a Rex pane.` };
        }
    }
    viewer(env, command) {
        // Rex does not pass our environment to a new pane; --env is the only way in. Rex saves these values, so no secrets.
        return ["--json", "--shell=none", ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]), "--", ...command];
    }
    async openOverview(block, name, env, command) {
        const out = await this.json(["split", "-b", block, "--split=right", "--ratio", "38", "--focus=false", "--label", safeLabel(`Overview · ${name}`), ...this.viewer(env, command)]);
        return { blockId: out.block_ids[0], windowId: out.window_id };
    }
    async openTab(block, label, env, command) {
        const out = await this.json(["window", "new", "-s", block, safeLabel(label), "--focus=true", ...this.viewer(env, command)]);
        return { blockId: out.block_ids[0], windowId: out.window_id };
    }
    async inspect(block, target) {
        try {
            return await this.json(["block", "inspect", "-s", block, target, "--json"], 5000);
        }
        catch {
            return undefined;
        }
    }
    /** The program in front in a terminal, or null when it has exited. Undefined when Rex cannot say. */
    async foreground(target) {
        try {
            return (await this.json(["block", "call", "-b", target, "process"], 5000)).foreground ?? null;
        }
        catch {
            return undefined;
        }
    }
    async screen(target) { return this.exec(["capture", "-b", target, "--trim"], 5000); }
    async closeBlock(block, target) { await this.exec(["block", "close", "-s", block, target], 5000).catch(() => { }); }
    async focusWindow(block, windowId) { await this.exec(["window", "focus", "-s", block, windowId], 5000); }
    async focusBlock(block, target) { await this.exec(["block", "focus", "-s", block, target], 5000); }
    /**
     * Makes a tab visible to the user. Focusing it only makes it the session's active tab, and the app keeps showing the one it was on.
     * `asker` is the pane where the user pressed the key; the app that owns it is the one to switch.
     */
    async show(asker, windowId) {
        const pane = await this.json(["block", "inspect", "-s", asker, asker, "--json"], 5000);
        if (!pane.block?.owner)
            return;
        await this.exec(["-C", pane.block.owner, "do", "session.select", `session_id=${pane.session_id}`, `window_id=${windowId}`], 5000);
    }
    /** Layout events, pushed by Rex. Returns a function that stops listening. */
    events(block, onEvent, hooks) {
        // Keeping stdin open gives the child EOF when this process dies, even by SIGKILL.
        const child = spawn(this.bin, ["events", "-s", block, "--json"], { stdio: ["pipe", "pipe", "ignore"] });
        child.stdin?.on("error", () => { });
        const decoder = new LineDecoder((line) => { try {
            onEvent(JSON.parse(line));
        }
        catch { } });
        child.stdout.on("data", (chunk) => decoder.push(chunk));
        child.on("error", () => { });
        const proc = { pid: child.pid ?? 0, startedAt: child.pid ? pidStartedAt(child.pid) : null };
        if (proc.pid)
            hooks?.started?.(proc);
        let exited = false, killTimer, stopped = false;
        child.on("exit", () => {
            exited = true;
            if (killTimer)
                clearTimeout(killTimer);
            if (proc.pid)
                hooks?.ended?.(proc);
        });
        return () => {
            if (stopped)
                return;
            stopped = true;
            if (exited)
                return;
            try {
                child.kill("SIGTERM");
            }
            catch { }
            killTimer = setTimeout(() => { if (!exited)
                try {
                    child.kill("SIGKILL");
                }
                catch { } }, 1000);
            killTimer.unref?.();
        };
    }
}
