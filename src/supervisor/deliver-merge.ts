// Gated local merge: checks and Git operations for moving a target branch forward by strict fast-forward only.
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { branchExists, git, gitBytes, resolveCommit, worktreeStatus } from "../git/worktrees.js";
import type { WorkflowPhase } from "./deliver-config.js";
import { WireError } from "../protocol/wire.js";

type Row = Record<string, any>;
const SLOW = 10 * 60_000;
const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);

export interface MergeState {
  state: "asked" | "pending" | "merging" | "merged" | "declined" | "blocked" | "reconfirm" | "impossible";
  commit?: string; target?: string; briefVersion?: number; decisionId?: string; message?: string;
  consent?: boolean; auto?: boolean; workIndex?: number; reviewIndex?: number; mergedAt?: number; oldHead?: string;
}
export function mergeStateOf(order: Row): MergeState | null {
  if (!order.merge_json) return null;
  try { return JSON.parse(order.merge_json) as MergeState; } catch { return null; }
}

export interface MergePlan { canMerge: boolean; reason: string | null; workIndex: number; reviewIndex: number }
/** Which phases make a delivery end in an approved commit, and why it cannot be merged when it does not. */
export function mergePlan(phases: WorkflowPhase[]): MergePlan {
  const none = { canMerge: false, workIndex: -1, reviewIndex: -1 };
  const last = phases.length - 1;
  if (!phases.some((p) => p.type === "review"))
    return { ...none, reason: "This workflow has no review phase, so Projects cannot merge it. Merge the branch yourself." };
  if (last < 1 || phases[last]!.type !== "review") {
    const endsFiles = phases[last]?.type === "work" && phases[last]?.output === "files";
    return { ...none, reason: endsFiles ? "This delivery ends with files, not a commit, so there is nothing to merge." : "This delivery does not end with a reviewed commit, so Projects cannot merge it." };
  }
  const work = phases[last - 1]!;
  if (work.type !== "work" || work.output !== "commit")
    return { ...none, reason: "This delivery does not end with a reviewed commit, so Projects cannot merge it." };
  return { canMerge: true, reason: null, workIndex: last - 1, reviewIndex: last };
}

export type FolderCheck = { ok: true } | { ok: false; reason: string };
/** The user's folder must be on the target branch with nothing uncommitted before Projects changes it. */
export async function checkMergeFolder(repo: string, target: string): Promise<FolderCheck> {
  let status: { branch: string | null; dirty: string[] };
  try { status = await worktreeStatus(repo); }
  catch (error) { return { ok: false, reason: `Projects could not read ${repo}: ${(error as Error).message}` }; }
  if (status.branch !== target)
    return { ok: false, reason: `${repo} is on ${status.branch ? `branch ${status.branch}` : "no branch"} now, not on ${target}. Switch it back to ${target} first.` };
  if (status.dirty.length)
    return { ok: false, reason: `${repo} has uncommitted changes: ${status.dirty.slice(0, 8).join(", ")}${status.dirty.length > 8 ? ` and ${status.dirty.length - 8} more` : ""}. Commit or stash them first.` };
  return { ok: true };
}
/** Files the change from fromHead to toHead would overwrite that exist untracked/ignored in the folder now. */
export async function incomingConflicts(repo: string, fromHead: string, toHead: string): Promise<string[]> {
  if (!fromHead || fromHead === toHead) return [];
  let changed: string[];
  try { changed = (await git(repo, ["diff", "--name-only", "-z", fromHead, toHead])).split("\0").filter(Boolean); }
  catch { return []; }
  const blocked: string[] = [];
  for (const rel of changed) {
    if (!existsSync(path.join(repo, rel))) continue;
    const tracked = await git(repo, ["cat-file", "-e", `${fromHead}:${rel}`]).then(() => true, () => false);
    if (!tracked) blocked.push(rel);
  }
  return blocked;
}
/**
 * Checks the clean folder plus any ignored or untracked file the incoming fast-forward would overwrite.
 * Porcelain status leaves ignored files out, so a force-added .env in the delivery branch could otherwise replace the user's .env.
 */
export async function checkMergeIncoming(repo: string, target: string, commit: string): Promise<FolderCheck> {
  const folder = await checkMergeFolder(repo, target);
  if (!folder.ok) return folder;
  let head = "";
  try { head = (await git(repo, ["rev-parse", `refs/heads/${target}`])).trim(); }
  catch { return { ok: false, reason: `Branch ${target} no longer exists in ${repo}.` }; }
  const blocked = await incomingConflicts(repo, head, commit);
  if (blocked.length)
    return { ok: false, reason: `${repo} has untracked or ignored files that the merge would overwrite: ${blocked.slice(0, 8).join(", ")}${blocked.length > 8 ? ` and ${blocked.length - 8} more` : ""}. Move or remove them first.` };
  return { ok: true };
}

export type TargetState = { kind: "contained"; head: string } | { kind: "moved"; head: string } | { kind: "missing" } | { kind: "bad-commit"; reason: string };
/** Whether the target branch is contained in the approved commit (strict fast-forward is safe), or has moved past it. */
export async function inspectMergeTarget(repo: string, target: string, commit: string): Promise<TargetState> {
  if (!await branchExists(repo, target)) return { kind: "missing" };
  let resolved: string;
  try { resolved = await resolveCommit(repo, commit); }
  catch (error) { return { kind: "bad-commit", reason: `Commit ${clip(commit, 12)} is no longer in ${repo}: ${(error as Error).message}` }; }
  const head = (await git(repo, ["rev-parse", `refs/heads/${target}`])).trim();
  if (head === resolved) return { kind: "contained", head };
  const ok = await git(repo, ["merge-base", "--is-ancestor", `refs/heads/${target}`, resolved]).then(() => true, () => false);
  return ok ? { kind: "contained", head } : { kind: "moved", head };
}
const branchName = (repo: string) => git(repo, ["symbolic-ref", "-q", "--short", "HEAD"]).then((out) => out.trim(), () => null);
const revParse = (repo: string, ref: string) => git(repo, ["rev-parse", ref]).then((out) => out.trim(), () => null);

interface TreeOp { kind: "A" | "M" | "D"; rel: string; oldBytes?: Buffer; newBytes?: Buffer }
const readCurrent = (abs: string): Buffer | null => {
  try {
    if (!lstatSync(abs).isFile()) return null;
    return readFileSync(abs);
  } catch { return null; }
};
const opState = (repo: string, op: TreeOp): "needs" | "done" | "conflict" => {
  const abs = path.join(repo, op.rel);
  const current = readCurrent(abs);
  if (op.kind === "A") {
    if (!current) return existsSync(abs) || lstatSafe(abs) ? "conflict" : "needs";
    return op.newBytes && current.equals(op.newBytes) ? "done" : "conflict";
  }
  if (op.kind === "M") {
    if (!current) return "conflict";
    if (op.newBytes && current.equals(op.newBytes)) return "done";
    return op.oldBytes && current.equals(op.oldBytes) ? "needs" : "conflict";
  }
  if (!lstatSafe(abs)) return "done";
  return current && op.oldBytes && current.equals(op.oldBytes) ? "needs" : "conflict";
};
const lstatSafe = (abs: string): boolean => { try { lstatSync(abs); return true; } catch { return false; } };

/** Reads the files a fast-forward changes and checks the folder can accept every one of them, without writing anything. */
async function planTreeChange(repo: string, oldHead: string, newHead: string): Promise<{ ok: true; ops: TreeOp[] } | { ok: false; reason: string }> {
  if (oldHead === newHead) return { ok: true, ops: [] };
  const raw = await git(repo, ["diff", "--name-status", "-z", "--no-renames", oldHead, newHead]);
  const parts = raw.split("\0").filter(Boolean);
  const ops: TreeOp[] = [];
  const conflicts: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]!, rel = parts[i + 1]!;
    const abs = path.resolve(repo, rel);
    if (!abs.startsWith(path.resolve(repo) + path.sep)) { conflicts.push(rel); continue; }
    let op: TreeOp;
    if (status === "A") op = { kind: "A", rel, newBytes: await gitBytes(repo, ["cat-file", "blob", `${newHead}:${rel}`]) };
    else if (status === "M" || status === "T") op = { kind: "M", rel, oldBytes: await gitBytes(repo, ["cat-file", "blob", `${oldHead}:${rel}`]), newBytes: await gitBytes(repo, ["cat-file", "blob", `${newHead}:${rel}`]) };
    else if (status === "D") op = { kind: "D", rel, oldBytes: await gitBytes(repo, ["cat-file", "blob", `${oldHead}:${rel}`]) };
    else { conflicts.push(rel); continue; }
    if (opState(repo, op) === "conflict") conflicts.push(rel);
    ops.push(op);
  }
  if (conflicts.length)
    return { ok: false, reason: `${repo} has files that the merge would overwrite or that changed: ${conflicts.slice(0, 8).join(", ")}${conflicts.length > 8 ? ` and ${conflicts.length - 8} more` : ""}. Move or remove them first; nothing was merged.` };
  return { ok: true, ops };
}
/** Applies planned worktree changes safely, re-checking every path first and rolling back its own work on failure. */
function applyTreeOps(repo: string, ops: TreeOp[]): { ok: true } | { ok: false; reason: string } {
  const conflicted = ops.filter((op) => opState(repo, op) === "conflict").map((op) => op.rel);
  if (conflicted.length)
    return { ok: false, reason: `${repo} has files that the merge would overwrite or that changed: ${conflicted.slice(0, 8).join(", ")}${conflicted.length > 8 ? ` and ${conflicted.length - 8} more` : ""}. Move or remove them first; nothing was merged.` };
  const applied: { op: TreeOp; mode?: number }[] = [];
  const undo = () => {
    for (const entry of [...applied].reverse()) {
      const abs = path.join(repo, entry.op.rel);
      try {
        if (entry.op.kind === "A") rmSync(abs, { force: true });
        else if (entry.op.kind === "D") writeFileSync(abs, entry.op.oldBytes!);
        else writeFileSync(abs, entry.op.oldBytes!, { mode: entry.mode });
      } catch {}
    }
  };
  try {
    for (const op of ops) {
      if (opState(repo, op) !== "needs") continue;
      const abs = path.join(repo, op.rel);
      if (op.kind === "A") {
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, op.newBytes!, { flag: "wx" });
        applied.push({ op });
      } else if (op.kind === "M") {
        const mode = statSync(abs).mode & 0o777;
        const temp = `${abs}.pi-deliver-${process.pid}-${Date.now()}`;
        try {
          writeFileSync(temp, op.newBytes!, { flag: "wx", mode });
          if (opState(repo, op) !== "needs") throw new Error("changed while merging");
          renameSync(temp, abs);
        } catch (error) {
          rmSync(temp, { force: true });
          throw error;
        }
        applied.push({ op, mode });
      } else {
        unlinkSync(abs);
        applied.push({ op });
      }
    }
    return { ok: true };
  } catch (error) {
    undo();
    return { ok: false, reason: `Projects could not update ${repo} safely: ${(error as Error).message}. Your files were restored and nothing was merged.` };
  }
}
/** Sets the index to the resolved tree and applies the worktree change safely; used by recovery after a ref move. */
export async function finishMergeFiles(repo: string, target: string, oldHead: string, resolved: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (await branchName(repo) !== target)
    return { ok: false, reason: `${repo} is not on ${target}.` };
  const indexOld = await git(repo, ["diff", "--cached", "--quiet", oldHead]).then(() => true, () => false);
  const indexNew = await git(repo, ["diff", "--cached", "--quiet", resolved]).then(() => true, () => false);
  let changedIndex = false;
  if (indexOld) {
    try { await git(repo, ["read-tree", resolved]); changedIndex = true; }
    catch (error) { return { ok: false, reason: `Projects could not update the index: ${(error as Error).message}` }; }
  } else if (!indexNew) return { ok: false, reason: "The index has other staged changes." };
  const rollbackIndex = async () => { if (changedIndex || indexNew) await git(repo, ["read-tree", oldHead]).catch(() => {}); };
  const planned = await planTreeChange(repo, oldHead, resolved);
  if (!planned.ok) { await rollbackIndex(); return planned; }
  const applied = applyTreeOps(repo, planned.ops);
  if (!applied.ok) { await rollbackIndex(); return applied; }
  return { ok: true };
}

/**
 * Strict fast-forward of the exact approved commit into the explicit target branch only.
 * The target ref moves with a compare-and-swap on that ref alone. The index is read to the resolved tree and the worktree
 * files are updated by Projects with per-path checks and exclusive creation for added files, so an ignored/untracked file
 * appearing at any moment is never overwritten. No force checkout, and no other branch is rewritten; on failure only our
 * own target ref update is rolled back.
 */
export async function fastForward(repo: string, target: string, commit: string): Promise<{ ok: true; head: string } | { ok: false; reason: string; moved: boolean }> {
  let resolved: string;
  try { resolved = await resolveCommit(repo, commit); }
  catch (error) { return { ok: false, reason: (error as Error).message, moved: false }; }
  const oldHead = await revParse(repo, `refs/heads/${target}`);
  if (!oldHead) return { ok: false, reason: `Branch ${target} no longer exists in ${repo}.`, moved: false };
  const current = await branchName(repo);
  if (current !== target) return { ok: false, reason: `${repo} is on branch ${current ?? "(detached)"} now, not on ${target}. Switch it back to ${target} first.`, moved: false };
  if (oldHead === resolved) {
    const status = await worktreeStatus(repo).catch(() => null);
    if (status?.branch === target && status.head === resolved && status.dirty.length === 0) return { ok: true, head: resolved };
    return { ok: false, reason: `The folder has changes or is not on ${target} at the approved commit.`, moved: false };
  }
  const contained = await git(repo, ["merge-base", "--is-ancestor", oldHead, resolved]).then(() => true, () => false);
  if (!contained) return { ok: false, reason: `The target branch ${target} moved while merging.`, moved: true };
  const planned = await planTreeChange(repo, oldHead, resolved);
  if (!planned.ok) return { ok: false, reason: planned.reason, moved: false };
  let movedRef = false;
  try {
    await git(repo, ["update-ref", "-m", `deliver: fast-forward ${target}`, `refs/heads/${target}`, resolved, oldHead]);
    movedRef = true;
  } catch (error) {
    const now = await inspectMergeTarget(repo, target, resolved).catch(() => null);
    if (now?.kind === "moved") return { ok: false, reason: `The target branch ${target} moved while merging.`, moved: true };
    if (!(now?.kind === "contained" && now.head === resolved))
      return { ok: false, reason: `Git refused the fast-forward: ${clip((error as Error).message, 400)}`, moved: false };
  }
  const rollbackRef = async () => { if (movedRef) await git(repo, ["update-ref", `refs/heads/${target}`, oldHead, resolved]).catch(() => {}); };
  const branch1 = await branchName(repo);
  if (branch1 !== target) {
    await rollbackRef();
    return { ok: false, reason: `The folder was on branch ${branch1 ?? "(detached)"} during the merge instead of ${target}; nothing merged, and the user's folder was not changed.`, moved: false };
  }
  try {
    // Index-only: never updates worktree files, so it cannot overwrite an ignored/untracked file.
    await git(repo, ["read-tree", resolved]);
  } catch (error) {
    await rollbackRef();
    return { ok: false, reason: `Git refused the fast-forward without changing your files: ${clip((error as Error).message, 400)}`, moved: false };
  }
  const branch2 = await branchName(repo);
  if (branch2 !== target) {
    await git(repo, ["read-tree", "HEAD"]).catch(() => {});
    await rollbackRef();
    return { ok: false, reason: `The folder was on branch ${branch2 ?? "(detached)"} during the merge instead of ${target}; nothing merged, and the user's folder was not changed.`, moved: false };
  }
  const applied = applyTreeOps(repo, planned.ops);
  if (!applied.ok) {
    await git(repo, ["read-tree", oldHead]).catch(() => {});
    await rollbackRef();
    return { ok: false, reason: applied.reason, moved: false };
  }
  const targetNow = await revParse(repo, `refs/heads/${target}`);
  if (targetNow !== resolved) {
    // The user moved the target ref during the merge: undo only the worktree files this merge wrote, then restore the index.
    const reverse: TreeOp[] = planned.ops.map((op) => op.kind === "A" ? { kind: "D", rel: op.rel, oldBytes: op.newBytes }
      : op.kind === "D" ? { kind: "A", rel: op.rel, newBytes: op.oldBytes }
        : { kind: "M", rel: op.rel, oldBytes: op.newBytes, newBytes: op.oldBytes });
    applyTreeOps(repo, reverse);
    await git(repo, ["read-tree", oldHead]).catch(() => {});
    return { ok: false, reason: `The target branch ${target} changed during the merge; nothing was recorded as merged.`, moved: false };
  }
  return { ok: true, head: resolved };
}

/** Rejects a merge that has no consent, or whose delivery or phases cannot be merged. */
export function requireMergeable(order: Row, plan: MergePlan, reason: string | null = null): void {
  if (order.status === "paused") throw new WireError("BAD_REQUEST", `${order.id} is paused. Resume it before merging.`);
  if (order.status !== "done") throw new WireError("BAD_REQUEST", `${order.id} is ${order.status}, not finished; wait until it is done and approved before merging.`);
  if (!plan.canMerge) throw new WireError("BAD_REQUEST", `${order.id}: ${plan.reason}`);
  if (reason) throw new WireError("BAD_REQUEST", `${order.id}: ${reason}`);
}
