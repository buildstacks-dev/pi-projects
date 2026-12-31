// Gated local merge: checks and Git operations for moving a target branch forward by strict fast-forward only.
import { existsSync } from "node:fs";
import path from "node:path";
import { branchExists, git, resolveCommit, worktreeStatus } from "../git/worktrees.js";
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

/**
 * Strict fast-forward of the exact approved commit into the explicit target branch only.
 * The target ref moves with a compare-and-swap on that ref alone; the worktree is synced with read-tree, which refuses to
 * overwrite locally modified or (checked first) untracked/ignored files. Nothing is ever force-checked-out and no other branch
 * is rewritten. Any failure rolls back only our own target ref update with its expected value.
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
  const conflictReason = async () => {
    const blocked = await incomingConflicts(repo, oldHead, resolved);
    return blocked.length ? `${repo} has untracked or ignored files that the merge would overwrite: ${blocked.slice(0, 8).join(", ")}${blocked.length > 8 ? ` and ${blocked.length - 8} more` : ""}. Move or remove them first.` : null;
  };
  const early = await conflictReason();
  if (early) return { ok: false, reason: early, moved: false };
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
  const rollback = async () => { if (movedRef) await git(repo, ["update-ref", `refs/heads/${target}`, oldHead, resolved]).catch(() => {}); };
  // Re-check branch and ignored/untracked conflicts right before touching the worktree.
  const branch1 = await branchName(repo);
  if (branch1 !== target) {
    await rollback();
    return { ok: false, reason: `The folder was on branch ${branch1 ?? "(detached)"} during the merge instead of ${target}; nothing merged, and the user's folder was not changed.`, moved: false };
  }
  const again = await conflictReason();
  if (again) { await rollback(); return { ok: false, reason: again, moved: false }; }
  try {
    // read-tree updates index and worktree without forcing over locally modified files (unlike checkout -f).
    await git(repo, ["read-tree", "-u", "-m", oldHead, resolved], { timeout: SLOW });
  } catch (error) {
    await rollback();
    return { ok: false, reason: `Git refused the fast-forward without changing your files: ${clip((error as Error).message, 400)}`, moved: false };
  }
  const branch2 = await branchName(repo);
  const targetNow = await revParse(repo, `refs/heads/${target}`);
  const head = await revParse(repo, "HEAD");
  if (branch2 !== target || targetNow !== resolved || head !== resolved) {
    await rollback();
    return { ok: false, reason: `The folder or branch changed during the merge (now ${branch2 ?? "detached"} at ${clip(head ?? "unknown", 12)}); nothing was recorded as merged.`, moved: false };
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
