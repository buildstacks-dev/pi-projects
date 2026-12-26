import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { LineDecoder, PROTOCOL, WireError } from "./wire.js";
/** One connection to the supervisor. Create a new instance to reconnect. */
export class WireClient {
    socket;
    clientId = randomUUID();
    onEvent;
    onEphemeral;
    onClose;
    closed = false;
    pending = new Map();
    constructor(socket) {
        this.socket = socket;
        const decoder = new LineDecoder((line) => this.receive(line));
        socket.on("data", (chunk) => decoder.push(chunk));
        socket.on("error", () => { });
        socket.on("close", () => {
            this.closed = true;
            for (const [, entry] of this.pending) {
                clearTimeout(entry.timer);
                entry.reject(new WireError("INTERNAL_ERROR", "Supervisor connection closed"));
            }
            this.pending.clear();
            this.onClose?.();
        });
    }
    static connect(socketPath, timeoutMs = 2000) {
        return new Promise((resolve, reject) => {
            const socket = connect(socketPath);
            const timer = setTimeout(() => socket.destroy(new Error("Timed out connecting to the supervisor")), timeoutMs);
            socket.once("error", (error) => { clearTimeout(timer); reject(error); });
            socket.once("connect", () => { clearTimeout(timer); socket.removeAllListeners("error"); resolve(new WireClient(socket)); });
        });
    }
    hello(options, timeoutMs = 10_000) {
        return this.request("hello", { clientId: this.clientId, ...options }, timeoutMs);
    }
    request(op, body = {}, timeoutMs = 30_000, reqId = randomUUID()) {
        if (this.closed)
            return Promise.reject(new WireError("INTERNAL_ERROR", "Supervisor connection closed"));
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(reqId);
                reject(new WireError("INTERNAL_ERROR", `Supervisor did not answer ${op} in time`));
            }, timeoutMs);
            this.pending.set(reqId, { resolve, reject, timer });
            this.socket.write(JSON.stringify({ v: PROTOCOL, op, reqId, ...body }) + "\n");
        });
    }
    close() {
        this.onClose = undefined;
        this.onEvent = undefined;
        this.onEphemeral = undefined;
        this.socket.end();
        this.socket.destroySoon();
    }
    receive(line) {
        let record;
        try {
            record = JSON.parse(line);
        }
        catch {
            return;
        }
        if (record.type === "response") {
            const entry = this.pending.get(record.reqId);
            if (!entry)
                return;
            this.pending.delete(record.reqId);
            clearTimeout(entry.timer);
            if (record.ok)
                entry.resolve(record.data);
            else
                entry.reject(new WireError(record.error.code, record.error.message, record.error.data));
        }
        else if (record.ephemeral)
            this.onEphemeral?.(record);
        else if (typeof record.seq === "number")
            this.onEvent?.(record);
    }
}
