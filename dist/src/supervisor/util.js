import { execFileSync } from "node:child_process";
import { appendFileSync, renameSync, rmSync, statSync } from "node:fs";
const REMOVED = ["REX_BLOCK", "REX_SESSION", "NODE_PATH", "PI_HOST_NODE_MODULES", "PI_THREAD_ID", "PI_WORKER_TOKEN", "PI_SUPERVISOR_SOCK"];
/** The user's environment minus anything that would let a worker act as the coordinator or on its pane. */
export function workerEnv(source = process.env) {
    const env = {};
    for (const [key, value] of Object.entries(source))
        if (!REMOVED.includes(key) && !key.startsWith("PI_PROJECT_") && !key.startsWith("PI_PROJECTS_"))
            env[key] = value;
    return env;
}
/** Process start time, used with the PID so a recycled PID is never mistaken for our process. */
export function pidStartedAt(pid) {
    try {
        return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
            encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"],
        }).trim() || null;
    }
    catch {
        return null;
    }
}
export function sameProcess(pid, startedAt) {
    if (!pid || !startedAt)
        return false;
    try {
        process.kill(pid, 0);
    }
    catch {
        return false;
    }
    return pidStartedAt(pid) === startedAt;
}
function groupAlive(pid) {
    try {
        process.kill(-pid, 0);
        return true;
    }
    catch (error) {
        return error.code === "EPERM";
    }
}
/** SIGTERM the whole process group, then SIGKILL whatever is left after the grace period. */
export async function killGroup(pid, graceMs = 3000) {
    try {
        process.kill(-pid, "SIGTERM");
    }
    catch {
        return;
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
        if (!groupAlive(pid))
            return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
        process.kill(-pid, "SIGKILL");
    }
    catch { }
}
/** Stops one process if it is still the same one, starting with SIGTERM and escalating to SIGKILL. */
export async function killProcess(pid, startedAt, graceMs = 1000) {
    if (!sameProcess(pid, startedAt))
        return;
    try {
        process.kill(pid, "SIGTERM");
    }
    catch {
        return;
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
        if (!sameProcess(pid, startedAt))
            return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (sameProcess(pid, startedAt))
        try {
            process.kill(pid, "SIGKILL");
        }
        catch { }
}
export class Logger {
    file;
    constructor(file) {
        this.file = file;
    }
    write(message) {
        try {
            let size = 0;
            try {
                size = statSync(this.file).size;
            }
            catch { }
            if (size > 10 * 1024 * 1024) {
                rmSync(`${this.file}.2`, { force: true });
                try {
                    renameSync(`${this.file}.1`, `${this.file}.2`);
                }
                catch { }
                renameSync(this.file, `${this.file}.1`);
            }
            appendFileSync(this.file, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
        }
        catch { }
    }
}
