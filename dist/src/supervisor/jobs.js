import { spawn } from "node:child_process";
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { formatJobs } from "../protocol/relay.js";
import { WireError } from "../protocol/wire.js";
import { checkedPath } from "./artifacts.js";
import { threadRoots } from "./core.js";
import { text } from "./router.js";
import { killGroup, pidStartedAt, sameProcess, workerEnv } from "./util.js";
export const JOB_LIMIT = 8;
export const LOG_CAP = 20 * 1024 * 1024;
/** Long-running commands owned by the supervisor, so they outlive the worker that started them. */
export class JobManager {
    core;
    router;
    children = new Map();
    stopping = new Set();
    finished = new Map();
    batchTimers = new Map();
    poll;
    disposed = false;
    detached = false;
    constructor(core, router) {
        this.core = core;
        this.router = router;
        this.poll = setInterval(() => this.check(), core.timings.jobPollMs);
        this.poll.unref();
    }
    get store() { return this.core.store; }
    logPath(id) { return path.join(this.core.paths.jobs, `${id}.log`); }
    running(threadId) {
        return this.store.all("SELECT * FROM jobs WHERE status='running' AND (? IS NULL OR thread_id=?) ORDER BY id", threadId ?? null, threadId ?? null);
    }
    /** Jobs have ended whose threads were not told yet. */
    get reporting() { return this.finished.size > 0; }
    job(id, threadId) {
        const match = /^j0*(\d+)$/i.exec(String(id ?? "").trim());
        const row = match && this.store.get("SELECT * FROM jobs WHERE id=?", "J" + match[1].padStart(3, "0"));
        if (!row || (threadId && row.thread_id !== threadId))
            throw new WireError("NOT_FOUND", `No job ${String(id)} in this thread`);
        return row;
    }
    start(threadId, b) {
        const command = text(b.command, "command", 20_000);
        const description = text(b.description, "description", 100);
        if (this.running(threadId).length >= JOB_LIMIT)
            throw new WireError("JOB_LIMIT", `This thread already has ${JOB_LIMIT} running jobs. Stop one first.`);
        const thread = this.store.threadRow(threadId);
        const cwd = checkedPath(b.cwd ?? thread.cwd, thread.cwd, [...threadRoots(this.store, thread), thread.cwd]);
        const id = this.store.nextId("J");
        const fd = openSync(this.logPath(id), "a", 0o600);
        let child;
        try {
            child = spawn("sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", fd, fd], env: workerEnv() });
        }
        finally {
            closeSync(fd);
        }
        child.on("error", (error) => { this.core.log.write(`job ${id}: ${error.message}`); this.finish(id, null, "lost"); });
        if (!child.pid)
            throw new WireError("INTERNAL_ERROR", "The command could not be started");
        this.children.set(id, child);
        child.on("exit", (code, signal) => {
            this.children.delete(id);
            this.finish(id, code ?? (signal ? 128 : null), this.stopping.delete(id) ? "stopped" : "exited");
        });
        child.unref();
        this.store.run("INSERT INTO jobs (id,project_id,thread_id,description,command,cwd,pid,pid_started_at,status,wake_on_exit,started_at) VALUES (?,?,?,?,?,?,?,?,'running',?,?)", id, this.store.projectId, threadId, description, command, cwd, child.pid, pidStartedAt(child.pid), b.wakeOnExit === false ? 0 : 1, Date.now());
        this.store.emit("job_started", threadId, { id, description });
        return { jobId: id, pid: child.pid, log: this.logPath(id) };
    }
    /** The end of a log, read without loading a 20 MiB file. */
    tail(id, lines) {
        let fd;
        try {
            fd = openSync(this.logPath(id), "r");
        }
        catch {
            return "";
        }
        try {
            const size = fstatSync(fd).size;
            const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
            readSync(fd, buffer, 0, buffer.length, size - buffer.length);
            return buffer.toString("utf8").replace(/\n$/, "").split("\n").slice(-lines).join("\n");
        }
        finally {
            closeSync(fd);
        }
    }
    async stop(id) {
        const job = this.job(id);
        if (job.status !== "running")
            return;
        this.stopping.add(job.id);
        if (this.children.has(job.id) || sameProcess(job.pid, job.pid_started_at))
            await killGroup(job.pid, this.core.timings.stopKillMs);
        if (!this.children.has(job.id))
            this.finish(job.id, null, "stopped");
    }
    finish(id, code, status) {
        if (this.detached)
            return; // The next supervisor finds the job gone and reports it.
        this.stopping.delete(id);
        this.store.tx(() => {
            const job = this.store.get("SELECT * FROM jobs WHERE id=?", id);
            if (!job || job.status !== "running")
                return;
            this.capLog(job);
            this.store.run("UPDATE jobs SET status=?, exit_code=?, ended_at=? WHERE id=?", status, code, Date.now(), id);
            const thread = this.store.threadRow(job.thread_id);
            const wake = !!job.wake_on_exit && status !== "stopped" && !["resolved", "stopped", "stopping"].includes(thread.state);
            this.store.emit("job_finished", job.thread_id, { id, status, exitCode: code, description: job.description, woke: wake });
            if (wake)
                this.store.after(() => this.batch(job.thread_id, id));
        });
    }
    /** Jobs that end close together become one message. */
    batch(threadId, jobId) {
        const list = this.finished.get(threadId) ?? [];
        list.push(jobId);
        this.finished.set(threadId, list);
        if (this.disposed) {
            this.flush(threadId);
            return;
        }
        if (this.batchTimers.has(threadId))
            return;
        this.batchTimers.set(threadId, setTimeout(() => this.flush(threadId), this.core.timings.jobBatchMs));
    }
    flush(threadId) {
        clearTimeout(this.batchTimers.get(threadId));
        this.batchTimers.delete(threadId);
        const ids = this.finished.get(threadId) ?? [];
        this.finished.delete(threadId);
        this.store.tx(() => {
            if (!ids.length || ["resolved", "stopped", "stopping"].includes(this.store.threadRow(threadId).state))
                return;
            const jobs = ids.map((id) => this.job(id)).map((j) => ({
                id: j.id, exit: j.exit_code === null ? "unknown" : String(j.exit_code), description: j.description, tail: this.tail(j.id, 40),
            }));
            this.router.createDelivery({
                threadId, origin: "job_finished", sourceRef: ids.join(","), payload: formatJobs("{{delivery}}", jobs), wakeFrom: "background",
                reason: jobs.map((j) => `${j.id} ${j.description} finished (exit ${j.exit})`).join("; "),
            });
        });
    }
    capLog(job) {
        try {
            if (statSync(this.logPath(job.id)).size <= LOG_CAP)
                return;
            // The job writes straight to its log so it survives a supervisor restart; truncating back to the cap is how the log stops growing.
            const fd = openSync(this.logPath(job.id), "r+");
            try {
                ftruncateSync(fd, LOG_CAP);
            }
            finally {
                closeSync(fd);
            }
            if (!job.log_truncated)
                this.store.run("UPDATE jobs SET log_truncated=1 WHERE id=?", job.id);
        }
        catch { }
    }
    check() {
        for (const job of this.running()) {
            this.capLog(job);
            if (!this.children.has(job.id) && !sameProcess(job.pid, job.pid_started_at))
                this.finish(job.id, null, this.stopping.has(job.id) ? "stopped" : "exited");
        }
    }
    /** After a restart: keep polling jobs that are still ours, and report the rest as lost. */
    adopt() {
        for (const job of this.running())
            if (!sameProcess(job.pid, job.pid_started_at))
                this.finish(job.id, null, "lost");
    }
    dispose() {
        this.disposed = true;
        clearInterval(this.poll);
        for (const threadId of [...this.batchTimers.keys()])
            this.flush(threadId);
    }
    /** The database is about to close. Running jobs go on without this process. */
    detach() { this.detached = true; }
}
