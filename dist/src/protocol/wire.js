// Shared wire types. This file is imported by the supervisor, so it must stay free of non-Node imports.
// (Tool parameter schemas use TypeBox and live beside the tools in extensions/.)
export const PROTOCOL = 1;
export const VERSION = "0.8.0-beta.1";
export class WireError extends Error {
    code;
    data;
    constructor(code, message, data) {
        super(message);
        this.code = code;
        this.data = data;
        this.name = "WireError";
    }
}
export function workOf(threads, jobs) {
    return {
        turns: threads.filter((t) => t.runStartedAt && t.state !== "stopping").map((t) => `${t.id}@${t.runStartedAt}`),
        queued: threads.filter((t) => t.state === "queued" && !t.runStartedAt).map((t) => t.id), jobs: jobs.map((j) => j.id),
    };
}
/** Why new turns are waiting while the plugin's code has changed on disk. */
export function restartText({ restart, threads }) {
    if (!restart)
        return "";
    const waits = restart.holding.map((id) => (threads.find((t) => t.id === id)?.state === "waiting_user" ? `${id} (needs the user)` : id));
    if (restart.problem)
        return `${restart.problem} New turns wait until this is fixed; queued work is kept.`;
    return waits.length ? `Pi Projects was updated. The project's supervisor restarts when these turns have ended: ${waits.join(", ")}. New turns wait until then.`
        : "Pi Projects was updated. The project's supervisor is about to restart; new turns wait for a moment.";
}
/** Splits a byte stream into JSON records on LF only (U+2028/2029 are valid inside JSON strings). */
export class LineDecoder {
    onLine;
    chunks = [];
    constructor(onLine) {
        this.onLine = onLine;
    }
    push(chunk) {
        let start = 0;
        for (;;) {
            const end = chunk.indexOf(10, start);
            if (end < 0)
                break;
            this.chunks.push(chunk.subarray(start, end));
            const line = Buffer.concat(this.chunks).toString("utf8").replace(/\r$/, "");
            this.chunks = [];
            start = end + 1;
            if (line)
                this.onLine(line);
        }
        if (start < chunk.length)
            this.chunks.push(Buffer.from(chunk.subarray(start)));
    }
}
