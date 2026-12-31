import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { installedBuild } from "../config/build.js";
const RECHECK_MS = 30_000;
/** Notices that the plugin's code on disk is no longer the code this supervisor runs. */
export class UpdateWatch {
    settleMs;
    disk;
    changedAt = 0;
    tried;
    running;
    /** The files differ from the running code. No new turn may start, because its worker would load the new files. */
    pending = false;
    /** Why the new code cannot take over, in words for the user. */
    problem = null;
    constructor(running, settleMs) {
        this.settleMs = settleMs;
        this.disk = this.running = running;
    }
    told = "false|";
    /** Whether `pending` or `problem` changed since this was last asked. */
    news() {
        const now = `${this.pending}|${this.problem ?? ""}`;
        return now !== this.told && !!(this.told = now);
    }
    /** Looks at the disk. */
    look() {
        const disk = installedBuild();
        this.running ??= disk;
        if (disk !== this.disk) {
            this.disk = disk;
            this.changedAt = Date.now();
            this.problem = null;
        }
        this.pending = disk !== this.running;
        if (this.pending && !disk && !this.problem && Date.now() - this.changedAt > 10 * this.settleMs)
            this.problem = "Some of the plugin's files are missing. Finish the update or the build.";
    }
    /** An update writes many files, so it counts as complete only after a quiet moment. */
    get complete() { return this.pending && !!this.disk && Date.now() - this.changedAt >= this.settleMs; }
    /** A transient block (a GitHub poll in flight) must not delay the next try by the 30 s recheck interval. */
    forgetTry() { this.tried = undefined; }
    /** Loads the new code in a process of its own, so that a broken update never costs the running supervisor. */
    async works(script, again = false) {
        const build = this.disk;
        if (!build || !this.complete)
            return false;
        if (!again && this.tried?.build === build && Date.now() - this.tried.at < RECHECK_MS)
            return false;
        this.tried = { build, at: Date.now() };
        const problem = await new Promise((resolve) => {
            execFile(nodeBin(), [script, "--check"], { timeout: 30_000 }, (error, _stdout, stderr) => {
                if (!error)
                    return resolve(null);
                const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
                resolve(`The updated plugin does not start: ${(lines.find((line) => /error/i.test(line) && !/^(throw|at) /.test(line)) ?? lines.at(-1) ?? error.message).slice(0, 300)}`);
            });
        });
        this.look();
        if (this.disk !== build || !this.pending)
            return false;
        this.problem = problem;
        return !problem;
    }
}
/** Node may have been upgraded since this process started, which can remove the file it was started from. */
export const nodeBin = () => (existsSync(process.execPath) ? process.execPath : "node");
