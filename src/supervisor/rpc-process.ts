import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { LineDecoder } from "../protocol/wire.js";
import { killGroup, pidStartedAt } from "./util.js";

/** A detached `pi --mode rpc` process: its own process group, LF-framed JSON on stdio. */
export class RpcWorkerProcess {
  readonly pid: number;
  readonly startedAt: string | null;
  exited = false;
  stderrTail = "";
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly child: ChildProcessWithoutNullStreams;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();

  constructor(bin: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }, onEvent: (event: any) => void) {
    this.child = spawn(bin, args, { ...options, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let spawnError: Error | undefined;
    this.child.on("error", (error) => { spawnError = error; this.stderrTail += error.message; });
    this.child.stdin.on("error", () => {});
    const decoder = new LineDecoder((line) => {
      let record: any;
      try { record = JSON.parse(line); } catch { return; }
      if (record.type === "response" && record.id && this.pending.has(record.id)) {
        const entry = this.pending.get(record.id)!;
        this.pending.delete(record.id);
        if (record.success) entry.resolve(record.data);
        else entry.reject(new Error(record.error ?? `${record.command} failed`));
      } else onEvent(record);
    });
    this.child.stdout.on("data", (chunk) => decoder.push(chunk));
    this.child.stderr.on("data", (chunk) => { this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4000); });
    this.exit = new Promise((resolve) => {
      let done = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (done) return;
        done = true;
        this.exited = true;
        for (const [, entry] of this.pending) entry.reject(new Error(spawnError?.message ?? "Worker process exited"));
        this.pending.clear();
        resolve({ code, signal });
      };
      this.child.on("close", finish);
      this.child.on("error", () => { if (this.child.pid === undefined) finish(null, null); });
      // A grandchild can hold the pipes open after Pi itself is gone.
      this.child.on("exit", (code, signal) => setTimeout(() => finish(code, signal), 500));
    });
    this.pid = this.child.pid ?? 0;
    this.startedAt = this.pid ? pidStartedAt(this.pid) : null;
  }

  /** `hold` is asked when time runs out; while it returns true, Pi has a good reason to be silent and gets more time. */
  send(command: Record<string, unknown>, timeoutMs = 60_000, hold?: () => boolean): Promise<any> {
    if (this.exited) return Promise.reject(new Error("Worker process exited"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout;
      const arm = () => {
        timer = setTimeout(() => {
          if (hold?.()) { arm(); return; }
          this.pending.delete(id);
          reject(new Error(`Pi did not answer ${command.type} in time`));
        }, timeoutMs);
      };
      arm();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.write({ id, ...command });
    });
  }
  write(record: Record<string, unknown>): void { this.child.stdin.write(JSON.stringify(record) + "\n"); }

  async kill(): Promise<void> {
    if (this.pid) await killGroup(this.pid);
    if (!this.exited) await Promise.race([this.exit, new Promise((resolve) => setTimeout(resolve, 1000))]);
  }
}
