import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureProjectDirs, projectPaths } from "../config/paths.js";
import { WireClient } from "./client.js";

export interface LaunchOptions {
  projectsRoot: string; projectId: string; agentDir: string; piBin: string; hostModules: string; rexBin?: string; nodeBin?: string;
  /** Extra environment for the supervisor. */
  env?: Record<string, string>;
}
export interface LockRecord { pid: number; version: string; protocol: number; socketPath: string }

export function readLock(projectsRoot: string, projectId: string): LockRecord | undefined {
  try { return JSON.parse(readFileSync(projectPaths(projectsRoot, projectId).lock, "utf8")); } catch { return undefined; }
}
export function spawnSupervisor(o: LaunchOptions): void {
  for (const dir of [o.projectsRoot, o.agentDir]) if (!path.isAbsolute(dir)) throw new Error(`The supervisor needs absolute paths, got ${dir}`);
  const script = fileURLToPath(new URL("../../bin/pi-project-supervisor.js", import.meta.url));
  const paths = projectPaths(o.projectsRoot, o.projectId);
  ensureProjectDirs(paths);
  const env: NodeJS.ProcessEnv = { ...process.env, ...o.env, PI_BIN: o.piBin, PI_HOST_NODE_MODULES: o.hostModules };
  if (o.rexBin) env.REX_BIN = o.rexBin; else delete env.REX_BIN;
  delete env.REX_BLOCK;
  // Startup errors go to the log so a supervisor that cannot start is still explainable.
  const errors = openSync(paths.log, "a", 0o600);
  try {
    const child = spawn(o.nodeBin ?? process.execPath, [script, "--project", o.projectId, "--projects-root", o.projectsRoot, "--agent-dir", o.agentDir],
      { detached: true, stdio: ["ignore", "ignore", errors], env, cwd: paths.dir });
    child.on("error", () => {});
    child.unref();
  } finally { closeSync(errors); }
}
/** The version on disk, which is what a new supervisor would run. */
export function installedVersion(): string | undefined {
  try { return JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version; } catch { return undefined; }
}
/** Connects to the project's supervisor, starting one if needed. */
export async function connectSupervisor(o: LaunchOptions, timeoutMs = 10_000): Promise<WireClient> {
  const deadline = Date.now() + timeoutMs;
  let spawnedAt = 0;
  const log = projectPaths(o.projectsRoot, o.projectId).log;
  let last: Error = new Error("The supervisor did not start");
  for (;;) {
    const lock = readLock(o.projectsRoot, o.projectId);
    if (lock) try { return await WireClient.connect(lock.socketPath, 1000); } catch (error) { last = error as Error; }
    if (Date.now() > deadline) {
      let reason = "";
      try { reason = readFileSync(log, "utf8").trim().split("\n").at(-1)!.slice(0, 300); } catch {}
      throw new Error(`Could not reach the project supervisor: ${last.message}.${reason ? ` Last log line: ${reason}.` : ""} Log: ${log}`);
    }
    if (Date.now() - spawnedAt > 3000) { spawnSupervisor(o); spawnedAt = Date.now(); }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}
