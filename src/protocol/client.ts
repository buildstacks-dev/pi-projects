import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { type DurableEvent, LineDecoder, PROTOCOL, WireError } from "./wire.js";

export interface HelloOptions {
  role: "coordinator" | "viewer" | "worker"; projectId: string; scope?: string; rexBlock?: string; rexBin?: string;
  detailed?: boolean; afterSeq?: number; token?: string; version?: string;
  /** The version on disk now. It differs from `version` when the package was updated while this program ran. */
  installed?: string;
  pid?: number; projectTrusted?: boolean;
  /** A pane that was connected before, so it was not opened just now. */
  returning?: boolean;
}

/** One connection to the supervisor. Create a new instance to reconnect. */
export class WireClient {
  readonly clientId = randomUUID();
  onEvent?: (event: DurableEvent) => void;
  onEphemeral?: (event: any) => void;
  onClose?: () => void;
  closed = false;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  private constructor(private readonly socket: Socket) {
    const decoder = new LineDecoder((line) => this.receive(line));
    socket.on("data", (chunk) => decoder.push(chunk as Buffer));
    socket.on("error", () => {});
    socket.on("close", () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new WireError("DISCONNECTED", "Supervisor connection closed"));
      }
      this.pending.clear();
      this.onClose?.();
    });
  }

  static connect(socketPath: string, timeoutMs = 2000): Promise<WireClient> {
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      const timer = setTimeout(() => socket.destroy(new Error("Timed out connecting to the supervisor")), timeoutMs);
      socket.once("error", (error) => { clearTimeout(timer); reject(error); });
      socket.once("connect", () => { clearTimeout(timer); socket.removeAllListeners("error"); resolve(new WireClient(socket)); });
    });
  }

  hello(options: HelloOptions, timeoutMs = 10_000): Promise<any> {
    return this.request("hello", { clientId: this.clientId, ...options }, timeoutMs);
  }

  request<T = any>(op: string, body: Record<string, unknown> = {}, timeoutMs = 30_000, reqId: string = randomUUID()): Promise<T> {
    if (this.closed) return Promise.reject(new WireError("DISCONNECTED", "Supervisor connection closed"));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new WireError("INTERNAL_ERROR", `Supervisor did not answer ${op} in time`));
      }, timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      this.socket.write(JSON.stringify({ v: PROTOCOL, op, reqId, ...body }) + "\n");
    });
  }

  close(): void {
    this.onClose = undefined;
    this.onEvent = undefined;
    this.onEphemeral = undefined;
    this.socket.end();
    this.socket.destroySoon();
  }

  private receive(line: string): void {
    let record: any;
    try { record = JSON.parse(line); } catch { return; }
    if (record.type === "response") {
      const entry = this.pending.get(record.reqId);
      if (!entry) return;
      this.pending.delete(record.reqId);
      clearTimeout(entry.timer);
      if (record.ok) entry.resolve(record.data);
      else entry.reject(new WireError(record.error.code, record.error.message, record.error.data));
    } else if (record.ephemeral) this.onEphemeral?.(record);
    else if (typeof record.seq === "number") this.onEvent?.(record);
  }
}
