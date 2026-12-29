import { spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureProjectDirs, projectPaths } from "../config/paths.js";
import { nodeBin } from "../supervisor/update-watch.js";
import { WireClient } from "./client.js";
export function readLock(projectsRoot, projectId) {
    try {
        return JSON.parse(readFileSync(projectPaths(projectsRoot, projectId).lock, "utf8"));
    }
    catch {
        return undefined;
    }
}
export function spawnSupervisor(o) {
    for (const dir of [o.projectsRoot, o.agentDir])
        if (!path.isAbsolute(dir))
            throw new Error(`The supervisor needs absolute paths, got ${dir}`);
    const script = fileURLToPath(new URL("../../bin/pi-project-supervisor.js", import.meta.url));
    const paths = projectPaths(o.projectsRoot, o.projectId);
    ensureProjectDirs(paths);
    const env = { ...process.env, ...o.env, PI_BIN: o.piBin, PI_HOST_NODE_MODULES: o.hostModules };
    if (o.rexBin)
        env.REX_BIN = o.rexBin;
    else
        delete env.REX_BIN;
    delete env.REX_BLOCK;
    // Startup errors go to the log so a supervisor that cannot start is still explainable.
    const errors = openSync(paths.log, "a", 0o600);
    try {
        const child = spawn(o.nodeBin ?? nodeBin(), [script, "--project", o.projectId, "--projects-root", o.projectsRoot, "--agent-dir", o.agentDir], { detached: true, stdio: ["ignore", "ignore", errors], env, cwd: paths.dir });
        child.on("error", () => { });
        child.unref();
        return child;
    }
    finally {
        closeSync(errors);
    }
}
/** The version on disk, which is what a new supervisor would run. */
export function installedVersion() {
    try {
        return JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version;
    }
    catch {
        return undefined;
    }
}
/**
 * Starts the supervisor that replaces this one after an update, and waits until it answers. Only the process that holds the
 * project's lock serves it, so a Pi that starts one at the same moment does no harm: either will do.
 */
export async function startSuccessor(o, tries = 3) {
    const answers = async () => {
        const lock = readLock(o.projectsRoot, o.projectId);
        if (!lock || lock.pid === process.pid)
            return false;
        try {
            (await WireClient.connect(lock.socketPath, 1000)).close();
            return true;
        }
        catch {
            return false;
        }
    };
    for (let i = 1; i <= tries; i++) {
        let ended = false;
        const child = spawnSupervisor(o);
        child.once("exit", () => { ended = true; });
        child.once("error", () => { ended = true; });
        for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
            if (await answers())
                return true;
            if (ended)
                break;
            await new Promise((resolve) => setTimeout(resolve, 60));
        }
        // It may have ended because another one was faster and is still starting.
        for (let wait = 0; wait < 20; wait++) {
            if (await answers())
                return true;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    }
    const { log } = projectPaths(o.projectsRoot, o.projectId);
    let reason = "";
    try {
        reason = readFileSync(log, "utf8").trim().split("\n").at(-1).slice(0, 200);
    }
    catch { }
    appendFileSync(log, `${new Date().toISOString()} The updated supervisor did not start (${reason || "no reason given"}). Queued work is kept and continues when it starts; opening the project in Pi tries again.\n`);
    return false;
}
/** Connects to the project's supervisor, starting one if needed. */
export async function connectSupervisor(o, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    let spawnedAt = 0;
    const log = projectPaths(o.projectsRoot, o.projectId).log;
    let last = new Error("The supervisor did not start");
    for (;;) {
        const lock = readLock(o.projectsRoot, o.projectId);
        if (lock)
            try {
                return await WireClient.connect(lock.socketPath, 1000);
            }
            catch (error) {
                last = error;
            }
        if (Date.now() > deadline) {
            let reason = "";
            try {
                reason = readFileSync(log, "utf8").trim().split("\n").at(-1).slice(0, 300);
            }
            catch { }
            throw new Error(`Could not reach the project supervisor: ${last.message}.${reason ? ` Last log line: ${reason}.` : ""} Log: ${log}`);
        }
        if (Date.now() - spawnedAt > 3000) {
            spawnSupervisor(o);
            spawnedAt = Date.now();
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
    }
}
