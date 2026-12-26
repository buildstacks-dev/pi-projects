import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { pidStartedAt, sameProcess } from "./util.js";
/**
 * One thread at a time may use the screen or a browser, across every project on this computer. Within a project the queue is in
 * memory; between projects it is a file naming the supervisor that holds it, so a crashed holder is recognised and replaced.
 */
export class ScreenLock {
    projectId;
    pollMs;
    holder = null;
    waiters = [];
    timer;
    file;
    constructor(projectsRoot, projectId, pollMs) {
        this.projectId = projectId;
        this.pollMs = pollMs;
        this.file = path.join(projectsRoot, "screen.lock");
    }
    isWaiting(threadId) { return this.waiters.some((w) => w.threadId === threadId); }
    /** Who has the screen, for display. Null when nobody does. */
    holderName() {
        if (this.holder)
            return this.holder;
        const other = this.read();
        return other && this.live(other) ? "a thread in another project" : null;
    }
    /** Resolves once the thread may use the screen. It then keeps it until release(). */
    acquire(threadId) {
        if (this.holder === threadId)
            return Promise.resolve();
        return new Promise((resolve, reject) => { this.waiters.push({ threadId, resolve, reject }); this.next(); });
    }
    release(threadId) {
        for (const w of this.waiters.filter((x) => x.threadId === threadId))
            w.reject(new Error("The run ended while it waited for the screen."));
        this.waiters = this.waiters.filter((x) => x.threadId !== threadId);
        if (this.holder === threadId) {
            this.holder = null;
            try {
                if (this.read()?.pid === process.pid)
                    rmSync(this.file, { force: true });
            }
            catch { }
        }
        this.next();
    }
    next() {
        clearTimeout(this.timer);
        const first = this.waiters[0];
        if (!first || this.holder)
            return;
        if (!this.take(first.threadId)) {
            this.timer = setTimeout(() => this.next(), this.pollMs);
            this.timer.unref();
            return;
        }
        this.holder = first.threadId;
        const granted = this.waiters.filter((w) => w.threadId === first.threadId);
        this.waiters = this.waiters.filter((w) => w.threadId !== first.threadId);
        for (const w of granted)
            w.resolve();
    }
    read() { try {
        return JSON.parse(readFileSync(this.file, "utf8"));
    }
    catch {
        return null;
    } }
    live(h) { return sameProcess(h.pid, h.pidStartedAt); }
    take(threadId) {
        const record = { pid: process.pid, pidStartedAt: pidStartedAt(process.pid), projectId: this.projectId, threadId };
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = openSync(this.file, "wx", 0o600);
                writeSync(fd, JSON.stringify(record));
                closeSync(fd);
                return true;
            }
            catch (error) {
                if (error.code !== "EEXIST")
                    throw error;
                const other = this.read();
                // Unreadable may mean another supervisor is writing it right now, so wait for the next poll.
                if (!other || (this.live(other) && other.pid !== process.pid))
                    return false;
                rmSync(this.file, { force: true });
            }
        }
        return false;
    }
}
