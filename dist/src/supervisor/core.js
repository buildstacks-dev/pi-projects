import { statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { realOrSelf } from "../config/paths.js";
import { WireError } from "../protocol/wire.js";
export const DEFAULT_TIMINGS = {
    watchdogMs: 5 * 60_000, idleExitMs: 10 * 60_000, stopGraceMs: 5000, jobPollMs: 1000, jobBatchMs: 2000, stopKillMs: 3000, updateSettleMs: 3000,
    githubPollMs: 2000, githubPollMaxMs: 30_000, githubCiNoChecksMs: 120_000, githubRetryMs: 1000, githubRetryMaxMs: 60_000, githubRetryAttempts: 5,
};
/** Only a private directory directly under a temp root, never the root itself. Bind approval to the directory, not just its name. */
export function scratchIdentity(cwd) {
    const roots = [realOrSelf(tmpdir()), realOrSelf("/tmp")];
    const info = statSync(cwd, { bigint: true, throwIfNoEntry: false });
    if (!info?.isDirectory() || realOrSelf(cwd) !== cwd || !roots.includes(path.dirname(cwd)) || roots.includes(cwd) ||
        cwd === realOrSelf(homedir()) || Number(info.uid) !== process.getuid?.() || (info.mode & 63n) !== 0n || /[\p{Cc}\p{Cf}]/u.test(cwd))
        throw new WireError("PATH_DENIED", "Use a dedicated private folder you own, created with mktemp -d directly under /tmp or the system temporary directory.");
    return JSON.stringify([cwd, String(info.dev), String(info.ino)]);
}
/** Recheck queued and resumed threads: a temporary directory can disappear or be replaced. */
export function validateScratch(store, thread) {
    const identity = store.state(`scratch:${thread.id}`);
    if (identity === undefined)
        return false;
    if (identity !== scratchIdentity(thread.cwd))
        throw new WireError("PATH_DENIED", "The approved scratch folder was replaced. Start a new thread instead.");
    return true;
}
/** Scratch is private to this thread, not an addition to the project's allowed roots. */
export function threadRoots(store, thread) {
    if (validateScratch(store, thread))
        return [thread.cwd];
    return [...allowedRoots(store), ...(thread.worktree_json ? [JSON.parse(thread.worktree_json).path] : [])];
}
export function allowedRoots(store) {
    const project = store.projectRow();
    return [project.workspace_root, ...JSON.parse(project.allowed_roots_json)];
}
