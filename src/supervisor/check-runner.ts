import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { chmod, cp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { addDetachedWorktree, copyIgnored, removeDetachedWorktree } from "../git/worktrees.js";
import type { Core } from "./core.js";
import { killGroup, pidStartedAt, sameProcess, workerEnv } from "./util.js";
import type { WorktreeManager } from "./worktree-manager.js";

export interface CheckResult {
  status: "passed" | "failed" | "none" | "setup_failed" | "stopped";
  command: string[];
  attempts: number;
  flaky: boolean;
  note: string | null;
  tail: string;
  logPath: string | null;
  pid?: number | null;
  pid_started_at?: string | null;
}
export interface CheckRequest {
  /** Unique label for this check, such as D01-p0-r1. */
  label: string;
  kind: "commit" | "files";
  repo?: string;
  commit?: string;
  /** Read-only submitted folder for a files check. */
  sourceDir?: string;
  /** Writable clean folder the check runs in. */
  folder: string;
  command: string | null;
  onRunning: (info: { pid: number | null; pid_started_at: string | null; logPath: string; attempt: number }) => void;
}

function tailFile(file: string, lines = 80): string {
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return ""; }
  try {
    const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, 256 * 1024));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8").replace(/\n$/, "").split("\n").slice(-lines).join("\n");
  } finally { closeSync(fd); }
}
async function makeWritable(target: string): Promise<void> {
  const info = await stat(target).catch(() => null);
  if (!info) return;
  await chmod(target, info.isDirectory() ? 0o755 : 0o644).catch(() => {});
  if (!info.isDirectory()) return;
  for (const entry of await readdir(target).catch(() => [])) await makeWritable(path.join(target, entry));
}

/** Runs a work phase's check command on exactly what was submitted, owned by the supervisor. */
export class CheckRunner {
  private children = new Map<string, { child: ReturnType<typeof spawn>; pid: number }>();
  private stopped = new Set<string>();
  private disposed = false;
  constructor(private readonly core: Core, private readonly worktrees: WorktreeManager) {}

  isRunning(label: string): boolean { return this.children.has(label); }
  busy(): boolean { return this.children.size > 0; }
  async killOrphan(pid: number | null | undefined, startedAt: string | null | undefined): Promise<void> {
    // A recycled PID must never be killed: only a process still matching both pid and start time is ours.
    if (!pid || !startedAt || !sameProcess(pid, startedAt)) return;
    await killGroup(pid, 1000).catch(() => {});
  }
  stop(label: string): void {
    this.stopped.add(label);
    const child = this.children.get(label)?.child;
    if (child?.pid) void killGroup(child.pid, 1000).catch(() => {});
  }
  /** Stops every attempt whose label starts with prefix, so a replaced check cannot keep running. */
  stopPrefix(prefix: string): void {
    const labels = new Set<string>([...this.children.keys()].filter((label) => label.startsWith(prefix)));
    for (const label of labels) this.stop(label);
  }
  isStopped(label: string): boolean { return this.stopped.has(label); }
  dispose(): void {
    this.disposed = true;
    for (const entry of this.children.values()) if (entry.pid) void killGroup(entry.pid, 1000).catch(() => {});
  }

  private runShell(label: string, command: string, cwd: string, logFile: string, attempt: number, onRunning: CheckRequest["onRunning"]): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return new Promise((resolve) => {
      if (this.disposed) return resolve({ code: null, signal: null });
      const fd = openSync(logFile, "a", 0o600);
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn("sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", fd, fd], env: workerEnv() });
      } finally { closeSync(fd); }
      const pid = child.pid ?? 0;
      if (pid) this.children.set(label, { child, pid });
      onRunning({ pid: pid || null, pid_started_at: pid ? pidStartedAt(pid) : null, logPath: logFile, attempt });
      let done = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (done) return;
        done = true;
        if (this.children.get(label)?.child === child) this.children.delete(label);
        resolve({ code, signal });
      };
      child.on("error", () => finish(null, null));
      child.on("exit", (code, signal) => finish(code, signal));
    });
  }

  private async prepare(req: CheckRequest): Promise<void> {
    if (req.kind === "commit") {
      await this.worktrees.runGit(async () => {
        await addDetachedWorktree(req.repo!, req.folder, req.commit!);
        await copyIgnored(req.repo!, req.folder);
      });
    } else {
      await rm(req.folder, { recursive: true, force: true });
      mkdirSync(path.dirname(req.folder), { recursive: true, mode: 0o700 });
      await cp(req.sourceDir!, req.folder, { recursive: true, verbatimSymlinks: true });
      await makeWritable(req.folder);
    }
  }
  async cleanup(req: { kind: "commit" | "files"; repo?: string; folder: string }): Promise<void> {
    if (req.kind === "commit" && req.repo) await this.worktrees.runGit(() => removeDetachedWorktree(req.repo!, req.folder)).catch(() => {});
    else await rm(req.folder, { recursive: true, force: true }).catch(() => {});
  }

  async run(req: CheckRequest, logBase: string): Promise<CheckResult> {
    this.stopped.delete(req.label);
    if (!req.command || !req.command.trim()) {
      return { status: "none", command: [], attempts: 0, flaky: false, note: "No check is configured for this phase, so no check command was run.", tail: "", logPath: null };
    }
    mkdirSync(path.dirname(logBase), { recursive: true, mode: 0o700 });
    const logPath = `${logBase}-${Date.now()}.log`;
    try { await this.prepare(req); }
    catch (error) {
      return { status: "setup_failed", command: [req.command], attempts: 0, flaky: false, note: `Could not make the check folder: ${(error as Error).message}`, tail: "", logPath: null };
    }
    const appendNote = (line: string) => { try { appendFileSync(logPath, `${line}\n`, { mode: 0o600 }); } catch {} };
    const attempt = async (n: number, fresh: boolean) => {
      if (fresh) {
        try { await this.prepare(req); }
        catch (error) { return { failed: "setup" as const, note: `Could not make the check folder: ${(error as Error).message}` }; }
      }
      if (this.stopped.has(req.label) || this.disposed) return { failed: "stopped" as const, note: null };
      const result = await this.runShell(req.label, req.command!, req.folder, logPath, n, req.onRunning);
      // A cancelled check is cancelled even if it managed to exit 0 while being stopped.
      if (this.stopped.has(req.label) || this.disposed) return { failed: "stopped" as const, note: null };
      if (result.code === 0) return { failed: null, note: null };
      return { failed: "command" as const, note: null };
    };
    const first = await attempt(1, false);
    if (first.failed === "setup") return { status: "setup_failed", command: [req.command], attempts: 1, flaky: false, note: first.note, tail: tailFile(logPath), logPath };
    if (first.failed === "stopped") return { status: "stopped", command: [req.command], attempts: 1, flaky: false, note: "The check was stopped.", tail: tailFile(logPath), logPath };
    if (!first.failed) return { status: "passed", command: [req.command], attempts: 1, flaky: false, note: null, tail: tailFile(logPath), logPath };
    appendNote("\n--- first run failed; rerunning once to tell a flaky check from a real one ---\n");
    const second = await attempt(2, true);
    if (second.failed === "setup") return { status: "setup_failed", command: [req.command], attempts: 2, flaky: false, note: second.note, tail: tailFile(logPath), logPath };
    if (second.failed === "stopped") return { status: "stopped", command: [req.command], attempts: 2, flaky: false, note: "The check was stopped.", tail: tailFile(logPath), logPath };
    if (!second.failed) return { status: "passed", command: [req.command], attempts: 2, flaky: true,
      note: "The check failed and then passed without a change. It looks unreliable (flaky); one rerun was allowed.", tail: tailFile(logPath), logPath };
    return { status: "failed", command: [req.command], attempts: 2, flaky: false, note: null, tail: tailFile(logPath), logPath };
  }
}
