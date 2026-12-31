import { statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { type ProjectPaths, realOrSelf } from "../config/paths.js";
import { WireError } from "../protocol/wire.js";
import type { Store } from "../db/store.js";
import type { Logger } from "./util.js";

export interface Timings {
  watchdogMs: number; idleExitMs: number; stopGraceMs: number; jobPollMs: number; jobBatchMs: number; stopKillMs: number;
  githubPollMs: number; githubPollMaxMs: number; githubCiNoChecksMs: number; githubRetryMs: number; githubRetryMaxMs: number; githubRetryAttempts: number;
  /** How long the plugin's files must stay unchanged before an update counts as complete. */
  updateSettleMs: number;
}
export const DEFAULT_TIMINGS: Timings = {
  watchdogMs: 5 * 60_000, idleExitMs: 10 * 60_000, stopGraceMs: 5000, jobPollMs: 1000, jobBatchMs: 2000, stopKillMs: 3000, updateSettleMs: 3000,
  githubPollMs: 2000, githubPollMaxMs: 30_000, githubCiNoChecksMs: 120_000, githubRetryMs: 1000, githubRetryMaxMs: 60_000, githubRetryAttempts: 5,
};

/** What every supervisor part needs. Created once in daemon.ts. */
export interface Core {
  store: Store;
  paths: ProjectPaths;
  log: Logger;
  timings: Timings;
  piBin: string;
  agentDir: string;
  workerBridge: string;
  /** Sends a non-durable frame to viewers watching this thread in detail. */
  ephemeral(threadId: string, frame: Record<string, unknown>): void;
  hasDetailedViewer(threadId: string): boolean;
  /** Makes sure the thread's own folder exists, if it has one. Returns variables its worker needs there. Set by the daemon. */
  prepareFolder(threadId: string): Promise<Record<string, string>>;
  /** True while a restart for an update is pending. Turns that run may finish, but none may start. */
  held(): boolean;
  /** Asks the scheduler to look for runnable work soon. */
  wake(): void;
}

/** Only a private directory directly under a temp root, never the root itself. Bind approval to the directory, not just its name. */
export function scratchIdentity(cwd: string): string {
  const roots = [realOrSelf(tmpdir()), realOrSelf("/tmp")];
  const info = statSync(cwd, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory() || realOrSelf(cwd) !== cwd || !roots.includes(path.dirname(cwd)) || roots.includes(cwd) ||
      cwd === realOrSelf(homedir()) || Number(info.uid) !== process.getuid?.() || (info.mode & 0o077n) !== 0n || /[\p{Cc}\p{Cf}]/u.test(cwd))
    throw new WireError("PATH_DENIED", "Use a dedicated private folder you own, created with mktemp -d directly under /tmp or the system temporary directory.");
  return JSON.stringify([cwd, String(info.dev), String(info.ino)]);
}

/** Recheck queued and resumed threads: a temporary directory can disappear or be replaced. */
export function validateScratch(store: Store, thread: Record<string, any>): boolean {
  const identity = store.state(`scratch:${thread.id}`);
  if (identity === undefined) return false;
  if (identity !== scratchIdentity(thread.cwd)) throw new WireError("PATH_DENIED", "The approved scratch folder was replaced. Start a new thread instead.");
  return true;
}

/** Scratch is private to this thread, not an addition to the project's allowed roots. */
export function threadRoots(store: Store, thread: Record<string, any>): string[] {
  if (validateScratch(store, thread)) return [thread.cwd];
  return [...allowedRoots(store), ...(thread.worktree_json ? [JSON.parse(thread.worktree_json).path] : [])];
}
export function allowedRoots(store: Store): string[] {
  const project = store.projectRow();
  return [project.workspace_root, ...JSON.parse(project.allowed_roots_json)];
}
