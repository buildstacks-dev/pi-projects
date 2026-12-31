// Gated local merge: checks and Git operations for moving a target branch forward by strict fast-forward only.
import { branchExists, git, resolveCommit, worktreeStatus } from "../git/worktrees.js";
import { WireError } from "../protocol/wire.js";
const SLOW = 10 * 60_000;
const clip = (value, max) => (value.length > max ? `${value.slice(0, max)}…` : value);
export function mergeStateOf(order) {
    if (!order.merge_json)
        return null;
    try {
        return JSON.parse(order.merge_json);
    }
    catch {
        return null;
    }
}
/** Which phases make a delivery end in an approved commit, and why it cannot be merged when it does not. */
export function mergePlan(phases) {
    const none = { canMerge: false, workIndex: -1, reviewIndex: -1 };
    const last = phases.length - 1;
    if (!phases.some((p) => p.type === "review"))
        return { ...none, reason: "This workflow has no review phase, so Projects cannot merge it. Merge the branch yourself." };
    if (last < 1 || phases[last].type !== "review") {
        const endsFiles = phases[last]?.type === "work" && phases[last]?.output === "files";
        return { ...none, reason: endsFiles ? "This delivery ends with files, not a commit, so there is nothing to merge." : "This delivery does not end with a reviewed commit, so Projects cannot merge it." };
    }
    const work = phases[last - 1];
    if (work.type !== "work" || work.output !== "commit")
        return { ...none, reason: "This delivery does not end with a reviewed commit, so Projects cannot merge it." };
    return { canMerge: true, reason: null, workIndex: last - 1, reviewIndex: last };
}
/** The user's folder must be on the target branch with nothing uncommitted before Projects changes it. */
export async function checkMergeFolder(repo, target) {
    let status;
    try {
        status = await worktreeStatus(repo);
    }
    catch (error) {
        return { ok: false, reason: `Projects could not read ${repo}: ${error.message}` };
    }
    if (status.branch !== target)
        return { ok: false, reason: `${repo} is on ${status.branch ? `branch ${status.branch}` : "no branch"} now, not on ${target}. Switch it back to ${target} first.` };
    if (status.dirty.length)
        return { ok: false, reason: `${repo} has uncommitted changes: ${status.dirty.slice(0, 8).join(", ")}${status.dirty.length > 8 ? ` and ${status.dirty.length - 8} more` : ""}. Commit or stash them first.` };
    return { ok: true };
}
/** Whether the target branch is contained in the approved commit (strict fast-forward is safe), or has moved past it. */
export async function inspectMergeTarget(repo, target, commit) {
    if (!await branchExists(repo, target))
        return { kind: "missing" };
    let resolved;
    try {
        resolved = await resolveCommit(repo, commit);
    }
    catch (error) {
        return { kind: "bad-commit", reason: `Commit ${clip(commit, 12)} is no longer in ${repo}: ${error.message}` };
    }
    const head = (await git(repo, ["rev-parse", `refs/heads/${target}`])).trim();
    if (head === resolved)
        return { kind: "contained", head };
    const ok = await git(repo, ["merge-base", "--is-ancestor", `refs/heads/${target}`, resolved]).then(() => true, () => false);
    return ok ? { kind: "contained", head } : { kind: "moved", head };
}
/** Strict fast-forward of the exact approved commit. The caller has checked the folder and gates; Git refuses unsafe overwrites. */
export async function fastForward(repo, target, commit) {
    void target;
    try {
        await git(repo, ["merge", "--ff-only", "--no-autostash", commit], { timeout: SLOW });
        const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
        const resolved = await resolveCommit(repo, commit);
        if (head !== resolved)
            return { ok: false, reason: `Git finished on ${clip(head, 12)}, not on the approved commit ${clip(resolved, 12)}.`, moved: true };
        return { ok: true, head };
    }
    catch (error) {
        const detail = error.message;
        const now = await inspectMergeTarget(repo, target, commit);
        if (now.kind === "contained" && (await worktreeStatus(repo).catch(() => null))?.head === (await resolveCommit(repo, commit).catch(() => "")))
            return { ok: true, head: now.head };
        return { ok: false, reason: `Git refused the fast-forward: ${clip(detail, 400)}`, moved: now.kind === "moved" };
    }
}
/** Rejects a merge that has no consent, or whose delivery or phases cannot be merged. */
export function requireMergeable(order, plan, reason = null) {
    if (order.status === "paused")
        throw new WireError("BAD_REQUEST", `${order.id} is paused. Resume it before merging.`);
    if (order.status !== "done")
        throw new WireError("BAD_REQUEST", `${order.id} is ${order.status}, not finished; wait until it is done and approved before merging.`);
    if (!plan.canMerge)
        throw new WireError("BAD_REQUEST", `${order.id}: ${plan.reason}`);
    if (reason)
        throw new WireError("BAD_REQUEST", `${order.id}: ${reason}`);
}
