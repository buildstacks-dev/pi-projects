// Gated local merge: checks and Git operations for moving a target branch forward by strict fast-forward only.
import { existsSync } from "node:fs";
import { branchExists, git, resolveCommit, worktreeStatus } from "../git/worktrees.js";
import type { WorkflowPhase } from "./deliver-config.js";
import { WireError } from "../protocol/wire.js";

type Row = Record<string, any>;
const SLOW = 10 * 60_000;
const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export interface MergeState {
  state: "asked" | "pending" | "merging" | "merged" | "declined" | "blocked" | "reconfirm" | "impossible" | "discarded" | "hand-changed";
  commit?: string; target?: string; briefVersion?: number; decisionId?: string; message?: string;
  consent?: boolean; auto?: boolean; workIndex?: number; reviewIndex?: number; mergedAt?: number; oldHead?: string;
  branchHeads?: Record<string, string>;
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
const short = (value: string | null) => (value ? value.slice(0, 12) : "unknown");
/** All local branch heads, for comparing what Git moved to what it did not. */
export async function snapshotBranchHeads(repo: string): Promise<Record<string, string>> {
  const out = await git(repo, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"]).catch(() => "");
  const heads: Record<string, string> = {};
  for (const line of out.split("\n").filter(Boolean)) {
    const i = line.indexOf(" ");
    if (i > 0) heads[line.slice(0, i)] = line.slice(i + 1);
  }
  return heads;
}

export type MergeLook =
  | { state: "merged"; head: string }
  | { state: "not-moved"; reason: string }
  | { state: "failed"; reason: string };
/**
 * Looks at what is true in the user's folder after the one Git fast-forward (or after a crash). It never changes anything.
 * Only "target at the approved commit, folder on that branch at that commit and clean" counts as merged; every other state
 * is described exactly with what to do, including another branch moved by a branch-switch race and its undo command.
 */
export async function lookAtMerge(repo: string, target: string, commit: string, oldHead?: string | null, branchHeadsBefore?: Record<string, string> | null): Promise<MergeLook> {
  let resolved: string;
  try { resolved = await resolveCommit(repo, commit); }
  catch (error) { return { state: "failed", reason: `The approved commit ${clip(commit, 12)} is no longer in ${repo}: ${(error as Error).message}. Nothing was merged.` }; }
  const targetRef = await revParse(repo, `refs/heads/${target}`);
  const branch = await branchName(repo);
  const head = await revParse(repo, "HEAD");
  const status = await worktreeStatus(repo).catch(() => null);
  const dirty = status?.dirty ?? [];
  if (targetRef === resolved && branch === target && head === resolved && dirty.length === 0)
    return { state: "merged", head: resolved };
  // Only branches that were present before and actually changed to the approved commit can be ones Git moved.
  const otherMoved: { name: string; prev: string; undo: string }[] = [];
  if (branchHeadsBefore) {
    const after = await snapshotBranchHeads(repo);
    for (const [name, prev] of Object.entries(branchHeadsBefore)) {
      if (name === target) continue;
      if (after[name] === resolved && prev !== resolved)
        otherMoved.push({ name, prev, undo: `git -C ${quote(repo)} checkout ${quote(target)} && git -C ${quote(repo)} branch -f ${quote(name)} ${prev}` });
    }
  }
  const wrong = otherMoved.length
    ? ` ${otherMoved.map((m) => m.name).join(", ")} moved from ${otherMoved.map((m) => short(m.prev)).join(", ")} to the approved commit. Projects did not record a merge; undo with: ${otherMoved.map((m) => m.undo).join(" ; ")}.`
    : "";
  const branchNote = branch !== target ? ` The folder is on ${branch ? `branch ${branch}` : "no branch"} instead of ${target}.` : "";
  if (targetRef === resolved) {
    const parts = [`${target} is at ${short(resolved)}`];
    if (branch !== target) parts.push(`the folder is on ${branch ? `branch ${branch}` : "no branch"}`);
    if (head !== resolved) parts.push(`HEAD is at ${short(head)}`);
    if (dirty.length) parts.push(`the folder has uncommitted changes: ${dirty.slice(0, 8).join(", ")}`);
    const todo = branch !== target
      ? `Switch ${repo} back to ${target} first, then run /project deliver merge again.`
      : dirty.length ? `Commit or stash those changes, then run /project deliver merge again.` : `Inspect ${repo} with git status, then run /project deliver merge again.`;
    return { state: "failed", reason: `${parts.join("; ")}.${branchNote}${wrong} ${todo}` };
  }
  const unchanged = !!oldHead && targetRef === oldHead && branch === target && head === oldHead && dirty.length === 0;
  const noMove = !oldHead && branch === target && head === targetRef && dirty.length === 0;
  if ((unchanged || noMove) && !otherMoved.length)
    return { state: "not-moved", reason: `${target} is still at ${short(targetRef)} and the folder is unchanged.` };
  const parts = [`${target} is at ${short(targetRef)} (not the approved ${short(resolved)})`];
  if (branch !== target) parts.push(`the folder is on ${branch ? `branch ${branch}` : "no branch"}`);
  else if (head !== targetRef) parts.push(`HEAD is at ${short(head)}`);
  if (dirty.length) parts.push(`the folder has uncommitted changes: ${dirty.slice(0, 8).join(", ")}`);
  const todo = branch !== target
    ? `Switch ${repo} back to ${target}, check git status there, then run /project deliver merge again.`
    : dirty.length ? `Commit or stash those changes, then run /project deliver merge again.` : `Inspect ${repo} with git status, then run /project deliver merge again.`;
  return { state: "failed", reason: `${parts.join("; ")}.${branchNote}${wrong} ${todo}` };
}

/**
 * Runs Git's own strict fast-forward of the exact approved commit, protecting ignored files with --no-overwrite-ignore,
 * then reports what is true in the folder. Nothing is reset, restored or forced.
 */
export async function fastForward(repo: string, target: string, commit: string, oldHead?: string | null): Promise<{ ok: true; head: string } | { ok: false; reason: string; notMoved: boolean }> {
  let resolved: string;
  try { resolved = await resolveCommit(repo, commit); }
  catch (error) { return { ok: false, reason: (error as Error).message, notMoved: false }; }
  const before = await branchName(repo);
  if (before !== target) {
    const look = await lookAtMerge(repo, target, resolved, oldHead, await snapshotBranchHeads(repo));
    return { ok: false, reason: look.state === "merged" ? "The folder changed branch during the merge." : look.reason, notMoved: look.state === "not-moved" };
  }
  const headsBefore = await snapshotBranchHeads(repo);
  let gitError: string | null = null;
  try {
    await git(repo, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", resolved], { timeout: SLOW });
  } catch (error) {
    gitError = (error as Error).message;
  }
  const look = await lookAtMerge(repo, target, resolved, oldHead, headsBefore);
  if (look.state === "merged") return { ok: true, head: look.head };
  const detail = gitError ? ` Git said: ${clip(gitError.split("\n").slice(-6).join(" ").trim(), 400)}` : "";
  return { ok: false, reason: `${look.reason}${detail}`, notMoved: look.state === "not-moved" };
}

/** Rejects a merge that has no consent, or whose delivery or phases cannot be merged. */
export function requireMergeable(order: Row, plan: MergePlan, reason: string | null = null): void {
  if (order.status === "paused") throw new WireError("BAD_REQUEST", `${order.id} is paused. Resume it before merging.`);
  if (order.status !== "done") throw new WireError("BAD_REQUEST", `${order.id} is ${order.status}, not finished; wait until it is done and approved before merging.`);
  if (!plan.canMerge) throw new WireError("BAD_REQUEST", `${order.id}: ${plan.reason}`);
  if (reason) throw new WireError("BAD_REQUEST", `${order.id}: ${reason}`);
}
