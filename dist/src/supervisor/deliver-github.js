// Optional GitHub integration for /project deliver: issue briefs, PR review comments, pushing a delivery branch,
// one PR, CI polling and merging through gh. Every action looks at the truth first, then acts, then saves.
import { createHash, randomBytes } from "node:crypto";
import { untrustedBlock } from "../protocol/relay.js";
import { WireError } from "../protocol/wire.js";
import { GithubError, branchRequiresUpToDate, checkGhAuth, commentMarker, createPr, fetchPullHead, hasLikelySecret, listPrComments, listPrsForHead, lsRemoteBranch, matchPostedComment, mergePr, postPrComment, prChecks, publicReviewComment, pushBranch, readIssue, readPr, requiredCheckNames, resolveGithubRemote, retryDelayMs, sanitizePublicText, verifyGithubRemoteDestination, } from "../git/github.js";
import { mergePlan } from "./deliver-merge.js";
export function githubFingerprintPart(pre) {
    if (!pre)
        return null;
    const hash = (text) => createHash("sha256").update(text).digest("hex");
    return {
        mode: pre.mode, repo: pre.repo, remote: pre.remote, remoteUrl: pre.remoteUrl, base: pre.base ?? null,
        actions: pre.actions, public: pre.public, fork: pre.fork, headRepo: pre.headRepo ?? null, commit: pre.commit ?? null,
        issue: pre.issue ? { number: pre.issue.number, url: pre.issue.url, hash: hash(`${pre.issue.title}\n${pre.issue.body}`) } : null,
        prInput: pre.prInput ? { number: pre.prInput.number, url: pre.prInput.url, head: pre.prInput.head, base: pre.prInput.base, state: pre.prInput.state, fork: pre.prInput.isCrossRepository, headRepo: pre.prInput.headRepo, hash: hash(`${pre.prInput.title}\n${pre.prInput.body}`) } : null,
    };
}
function parseIssueRef(raw, localRepo) {
    if (raw === undefined || raw === null || String(raw).trim() === "")
        return null;
    const text = String(raw).trim();
    let number = null, repo = localRepo;
    const url = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i.exec(text);
    const short = /^#?(\d+)$/.exec(text) ?? /^issue\s+#?(\d+)$/i.exec(text);
    if (url) {
        repo = `${url[1]}/${url[2]}`;
        number = Number(url[3]);
    }
    else if (short)
        number = Number(short[1]);
    if (number === null || !Number.isInteger(number) || number <= 0)
        throw new WireError("BAD_REQUEST", `Could not read issue "${text}". Give an issue number like #26 or a GitHub issue link.`);
    if (repo.toLowerCase() !== localRepo.toLowerCase())
        throw new WireError("BAD_REQUEST", `Issue ${repo}#${number} belongs to a different repository than this project's GitHub remote (${localRepo}). Switch the remote first.`);
    return { number, repo };
}
function parsePrRef(raw, localRepo) {
    if (raw === undefined || raw === null || String(raw).trim() === "")
        return null;
    const text = String(raw).trim();
    let number = null;
    const url = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(text);
    const short = /^(?:review\s+)?(?:pr\s*#?|pull\s*#?|#)?(\d+)$/i.exec(text);
    if (url) {
        const repo = `${url[1]}/${url[2]}`;
        if (repo.toLowerCase() !== localRepo.toLowerCase())
            throw new WireError("BAD_REQUEST", `PR ${repo}#${url[3]} belongs to a different repository than this project's GitHub remote (${localRepo}). Switch the remote first.`);
        number = Number(url[3]);
    }
    else if (short)
        number = Number(short[1]);
    if (number === null || !Number.isInteger(number) || number <= 0)
        throw new WireError("BAD_REQUEST", `Could not read pull request "${text}". Give a number like 40 or a GitHub PR link.`);
    return { number };
}
/** Validates gh, the fixed repository/remote and the issue or PR input before any delivery starts. Never falls back silently. */
export async function precheckGithub(input) {
    const { b, resolved, git, firstPhaseReview } = input;
    const issueRaw = b.issue;
    const prRaw = b.pr ?? (firstPhaseReview && typeof b.input === "string" && /^(?:review\s+)?(?:pr\s*#?\d+|pull\s*#?\d+|https?:\/\/\S+\/pull\/\d+)/i.test(b.input.trim()) ? b.input : undefined);
    const wantsPr = prRaw !== undefined && prRaw !== null && String(prRaw).trim() !== "";
    const wantsIssue = issueRaw !== undefined && issueRaw !== null && String(issueRaw).trim() !== "";
    if (!resolved.github && !wantsPr && !wantsIssue)
        return undefined;
    if (wantsPr && resolved.github)
        throw new WireError("BAD_REQUEST", "Reviewing a PR never pushes or merges; use a review-first workflow without github: true.");
    if (!git)
        throw new WireError("BAD_REQUEST", "GitHub deliveries need this project to be a Git repository with a commit.");
    let remote;
    try {
        remote = await resolveGithubRemote(git.repo);
        await checkGhAuth(git.repo);
    }
    catch (error) {
        if (error instanceof GithubError)
            throw new WireError("BAD_REQUEST", error.message);
        throw error;
    }
    const issueRef = wantsIssue ? parseIssueRef(issueRaw, remote.repo) : null;
    const prRef = wantsPr ? parsePrRef(prRaw ?? b.input, remote.repo) : null;
    if (prRef) {
        if (!firstPhaseReview)
            throw new WireError("BAD_REQUEST", `Reviewing PR #${prRef.number} needs a workflow that starts with a review phase (the built-in "review" workflow, or your own review-first workflow).`);
        let pr;
        let commit = "";
        try {
            pr = await readPr(git.repo, remote.repo, prRef.number);
            if (pr.state !== "OPEN")
                throw new WireError("BAD_REQUEST", `PR #${prRef.number} is ${(pr.state || "not open").toLowerCase()}; Projects only reviews an open PR.`);
            for (let tries = 0; tries < 3; tries++) {
                commit = await fetchPullHead(git.repo, remote.remoteUrl, prRef.number, pr.head);
                if (commit === pr.head)
                    break;
                const again = await readPr(git.repo, remote.repo, prRef.number);
                if (again.head === pr.head)
                    break;
                pr = again;
            }
        }
        catch (error) {
            if (error instanceof GithubError)
                throw new WireError("BAD_REQUEST", error.message);
            throw error;
        }
        if (!commit || commit !== pr.head)
            throw new WireError("BAD_REQUEST", `PR #${prRef.number} changed while it was being read (head ${pr.head.slice(0, 12)}, fetched ${commit.slice(0, 12)}). Try again.`);
        const isFork = pr.isCrossRepository || (!!pr.headRepo && pr.headRepo.toLowerCase() !== remote.repo.toLowerCase());
        const prInput = {
            number: pr.number, url: pr.url, head: commit, base: pr.base, headRepo: pr.headRepo || remote.repo,
            isCrossRepository: isFork, title: pr.title, body: pr.body, state: pr.state,
        };
        return {
            mode: "review", repo: remote.repo, remote: remote.remote, remoteUrl: remote.remoteUrl, base: pr.base,
            actions: ["post review comments"], public: true, fork: isFork, headRepo: prInput.headRepo, prInput,
            commit, input: { kind: "commit", version: commit, commit },
        };
    }
    if (resolved.github) {
        const plan = mergePlan(resolved.phases);
        if (!plan.canMerge)
            throw new WireError("BAD_REQUEST", `github: true needs a workflow that ends with a review phase of a commit work phase. ${plan.reason}`);
        if (!git.branch)
            throw new WireError("BAD_REQUEST", "GitHub publishing needs a branch checked out when the delivery starts, so the PR has a base branch.");
    }
    let issue;
    if (issueRef) {
        try {
            issue = await readIssue(git.repo, issueRef.repo, issueRef.number);
        }
        catch (error) {
            if (error instanceof GithubError)
                throw new WireError("BAD_REQUEST", error.message);
            throw error;
        }
    }
    if (resolved.github) {
        const actions = ["push the delivery branch", "open one pull request", "post each review as a PR comment", "merge through GitHub after your consent"];
        return { mode: "publish", repo: remote.repo, remote: remote.remote, remoteUrl: remote.remoteUrl, base: git.branch ?? undefined, actions, public: true, fork: false, issue };
    }
    return { mode: "read", repo: remote.repo, remote: remote.remote, remoteUrl: remote.remoteUrl, base: git.branch ?? undefined, actions: [], public: false, fork: false, issue };
}
export function issueBrief(issue, extra) {
    const text = untrustedBlock("github-issue", `${issue.title}${issue.body ? `\n\n${issue.body}` : ""}`);
    const header = `GitHub issue ${issue.repo}#${issue.number} (${issue.url}) — text copied once from GitHub.\n\n`;
    return `${extra.trim() ? `${extra.trim()}\n\n` : ""}${header}${text}`;
}
export class GithubManager {
    core;
    router;
    runner;
    worktrees;
    host;
    timers = new Map();
    queue = new Map();
    inFlight = new Set();
    mergeChain = Promise.resolve();
    disposed = false;
    constructor(core, router, runner, worktrees, host) {
        this.core = core;
        this.router = router;
        this.runner = runner;
        this.worktrees = worktrees;
        this.host = host;
    }
    get store() { return this.core.store; }
    get paths() { return this.core.paths; }
    get timings() { return this.core.timings; }
    log(message) { this.core.log.write(`github: ${message}`); }
    state(order) {
        if (!order.github_json)
            return null;
        try {
            return JSON.parse(order.github_json);
        }
        catch {
            return null;
        }
    }
    isPublish(order) { return this.state(order)?.mode === "publish"; }
    isReview(order) { return this.state(order)?.mode === "review"; }
    actionInFlight() { return this.inFlight.size > 0; }
    isRetryDecision(orderId, decisionId) {
        const order = this.host.readOrder(orderId);
        const state = this.state(order);
        return !!state?.retry?.decisionId && state.retry.decisionId === decisionId && !!state.retry.asked;
    }
    githubMergeGate(order) {
        const state = this.state(order);
        if (!state)
            return { ok: true };
        if (state.mode === "review")
            return { ok: false, reason: "A PR review delivery never pushes or merges." };
        if (state.mode !== "publish")
            return { ok: true };
        if (state.state === "hand-changed" || state.state === "closed" || state.state === "stopped")
            return { ok: false, reason: state.message ?? `GitHub state is ${state.state}.` };
        if (state.retry?.asked)
            return { ok: false, reason: state.retry.lastError ?? "GitHub trouble needs your answer." };
        if (!state.pr || state.pr.state !== "OPEN")
            return { ok: false, reason: "The pull request is not open." };
        if (!state.pr.head)
            return { ok: false, reason: "The pull request head is unknown." };
        return { ok: true };
    }
    mergeGateForCommit(order, commit, skipGithubCi = false) {
        const state = this.state(order);
        if (!state)
            return { ok: true };
        const base = this.githubMergeGate(order);
        if (!base.ok)
            return base;
        if (state.mode !== "publish")
            return { ok: true };
        if (state.pr.head !== commit)
            return { ok: false, reason: `PR #${state.pr.number} head is ${state.pr.head.slice(0, 12)}, not the approved ${commit.slice(0, 12)}.` };
        if (!skipGithubCi && (!state.ci || state.ci.commit !== commit || state.ci.status !== "passed"))
            return { ok: false, reason: `GitHub checks have not passed on ${commit.slice(0, 12)}.` };
        return { ok: true };
    }
    workerUntrusted(order) {
        const state = this.state(order);
        if (!state)
            return {};
        if (state.issue)
            return { briefSource: "github-issue" };
        if (state.prInput)
            return { briefSource: "github-pr", untrusted: untrustedBlock("github-pr", `PR #${state.prInput.number}: ${state.prInput.title}\n${state.prInput.url}\n${state.prInput.isCrossRepository ? `from fork ${state.prInput.headRepo}\n` : ""}\n${state.prInput.body}`) };
        return {};
    }
    localPaths(order) {
        const paths = [this.paths.dir, this.paths.root, this.host.projectRoot()];
        if (order.repo)
            paths.push(order.repo);
        for (const m of this.host.members(order.id))
            if (m.worktree_path)
                paths.push(String(m.worktree_path));
        return paths.filter(Boolean);
    }
    prNumber(state) {
        if (state.mode === "publish")
            return state.pr?.number ?? null;
        if (state.mode === "review")
            return state.prInput?.number ?? null;
        return null;
    }
    toPr(pr) {
        return { number: pr.number, url: pr.url, head: pr.head, base: pr.base, state: pr.state, mergeable: pr.mergeable, mergeStateStatus: pr.mergeStateStatus, mergeCommit: pr.mergeCommit ?? null, mergedAt: pr.mergedAt ?? null };
    }
    repoCwd(order) { return order.repo || this.host.projectRoot(); }
    // State saving with stale checks -------------------------------------------------------------------------------------------
    txSave(orderId, expect, mutate) {
        let saved = false, next = null;
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            if (Number(order.brief_version) !== expect.briefVersion)
                return;
            if (expect.status) {
                const states = Array.isArray(expect.status) ? expect.status : [expect.status];
                if (!states.includes(order.status))
                    return;
            }
            const current = this.state(order);
            if (!current)
                return;
            if (expect.attempt !== undefined && Number(current.attempt ?? 0) !== expect.attempt)
                return;
            const updated = mutate(current, order);
            if (!updated)
                return;
            next = updated;
            saved = true;
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(updated), Date.now(), orderId);
        });
        if (saved)
            this.store.emit("work_order_updated", null, { id: orderId, github: next?.state ?? null });
        const order = this.host.readOrder(orderId);
        return { saved, state: saved ? next : this.state(order), order };
    }
    beginAction(orderId, briefVersion, status) {
        let result = null;
        let next = null;
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            if (Number(order.brief_version) !== briefVersion || order.status !== status)
                return;
            const current = this.state(order);
            if (!current)
                return;
            const updated = { ...current, attempt: Number(current.attempt ?? 0) + 1 };
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(updated), Date.now(), orderId);
            next = updated;
            result = { attempt: updated.attempt, state: updated, order };
        });
        if (result)
            this.store.emit("work_order_updated", null, { id: orderId, github: next?.state ?? null });
        return result;
    }
    /** Brief change, pause or stop invalidates in-flight action saves. */
    bumpAttempt(orderId) {
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            const state = this.state(order);
            if (!state)
                return;
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify({ ...state, attempt: Number(state.attempt ?? 0) + 1 }), Date.now(), orderId);
        });
    }
    resetForBrief(orderId) {
        this.stopTimers(orderId);
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            const state = this.state(order);
            if (!state)
                return;
            const next = {
                ...state, attempt: Number(state.attempt ?? 0) + 1,
                state: state.mode === "publish" ? "prepared" : state.state,
                ci: undefined, retry: undefined, publish: undefined, message: undefined,
            };
            if (state.mode === "publish" && state.pr && state.pr.state !== "OPEN") {
                next.state = state.state;
                next.pr = state.pr;
            }
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
        });
    }
    stopTimers(orderId) {
        const timer = this.timers.get(orderId);
        if (timer) {
            clearTimeout(timer);
            this.timers.delete(orderId);
        }
    }
    dispose() {
        this.disposed = true;
        for (const timer of this.timers.values())
            clearTimeout(timer);
        this.timers.clear();
    }
    // Scheduling -----------------------------------------------------------------------------------------------------------------
    enqueue(orderId, fn) {
        if (this.disposed)
            return Promise.resolve();
        const previous = this.queue.get(orderId) ?? Promise.resolve();
        const next = previous.then(fn).catch((error) => this.log(`${orderId}: ${error?.stack ?? String(error)}`)).finally(() => {
            if (this.queue.get(orderId) === next)
                this.queue.delete(orderId);
        });
        this.queue.set(orderId, next);
        return next;
    }
    kick(orderId) {
        if (this.disposed)
            return;
        this.stopTimers(orderId);
        const timer = setTimeout(() => {
            this.timers.delete(orderId);
            void this.enqueue(orderId, async () => {
                this.inFlight.add(orderId);
                try {
                    await this.syncOrder(orderId);
                }
                finally {
                    this.inFlight.delete(orderId);
                }
            });
        }, 0);
        timer.unref?.();
        this.timers.set(orderId, timer);
    }
    schedule(orderId, delayMs) {
        if (this.disposed)
            return;
        this.stopTimers(orderId);
        const timer = setTimeout(() => {
            this.timers.delete(orderId);
            void this.enqueue(orderId, async () => {
                this.inFlight.add(orderId);
                try {
                    await this.syncOrder(orderId);
                }
                finally {
                    this.inFlight.delete(orderId);
                }
            });
        }, Math.max(0, delayMs));
        timer.unref?.();
        this.timers.set(orderId, timer);
    }
    resumeAll() {
        for (const order of this.store.all("SELECT * FROM work_orders WHERE github_json IS NOT NULL")) {
            const state = this.state(order);
            if (!state || state.mode === "read")
                continue;
            if (!["publishing", "reviewing", "ci"].includes(order.status))
                continue;
            const delay = this.nextDelay(order, state);
            if (delay > 0)
                this.schedule(order.id, delay);
            else
                this.kick(order.id);
        }
    }
    nextDelay(order, state) {
        const now = Date.now();
        if (state.retry?.nextAt && state.retry.nextAt > now)
            return state.retry.nextAt - now;
        if (order.status === "ci" && state.ci?.nextAt && state.ci.nextAt > now)
            return state.ci.nextAt - now;
        return 0;
    }
    // Precheck and creation helpers ----------------------------------------------------------------------------------------------
    /** Initial github_json saved when a delivery is created. */
    initialState(pre, branch) {
        const state = {
            mode: pre.mode, repo: pre.repo, remote: pre.remote, remoteUrl: pre.remoteUrl, base: pre.base,
            fork: pre.fork, headRepo: pre.headRepo, issue: pre.issue, prInput: pre.prInput,
            state: pre.mode === "read" ? "read" : "prepared", comments: [],
        };
        if (pre.mode === "publish")
            state.nonce = randomBytes(16).toString("hex");
        if (pre.mode === "publish" && branch)
            state.branch = branch;
        return state;
    }
    // Entry points from DeliveryManager ------------------------------------------------------------------------------------------
    startPublishing(orderId, briefVersion, workIndex, round, commit) {
        let ok = false;
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            if (Number(order.brief_version) !== briefVersion)
                return;
            const state = this.state(order);
            if (!state || state.mode !== "publish")
                return;
            const next = { ...state, nonce: state.nonce ?? randomBytes(16).toString("hex"), publish: { commit, workIndex, round }, ci: undefined, retry: undefined, message: undefined };
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
            this.host.setStatus(orderId, "publishing", `Pushing ${commit.slice(0, 12)} and opening the PR`, { phaseIndex: workIndex, round, waitingAction: null });
            ok = true;
        });
        if (ok)
            this.kick(orderId);
    }
    startCi(orderId, briefVersion, phaseIndex, round, commit) {
        let ok = false;
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            if (Number(order.brief_version) !== briefVersion || order.status !== "reviewing" || Number(order.phase_index) !== phaseIndex || Number(order.round) !== round)
                return;
            const state = this.state(order);
            if (!state || state.mode !== "publish")
                return;
            const next = { ...state, ci: { commit, status: "waiting", polls: 0, since: Date.now() }, retry: undefined };
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
            this.host.setStatus(orderId, "ci", `Waiting for GitHub checks on ${commit.slice(0, 12)}`, { phaseIndex, round, waitingAction: null });
            ok = true;
        });
        if (ok)
            this.schedule(orderId, this.timings.githubPollMs);
    }
    needsComments(order) {
        const state = this.state(order);
        if (!state)
            return false;
        if (state.mode === "publish")
            return !!state.pr;
        if (state.mode === "review")
            return !!state.prInput;
        return false;
    }
    commentsReady(order) {
        const state = this.state(order);
        if (!state || !this.needsComments(order))
            return true;
        const rows = this.store.all("SELECT * FROM work_order_reviews WHERE work_order_id=? AND phase_index=? AND round=?", order.id, order.phase_index, order.round);
        const posted = new Set(state.comments ?? []);
        return rows.every((r) => posted.has(commentMarker(order.id, Number(r.brief_version), Number(r.phase_index), Number(r.round), r.thread_id, r.version)));
    }
    /** Called after a review is saved; posts any missing review comment and then lets the handover continue. */
    onReviewSaved(orderId) {
        const order = this.host.readOrder(orderId);
        if (!this.state(order))
            return;
        this.kick(orderId);
    }
    onReviewHandover(orderId) {
        const order = this.host.readOrder(orderId);
        if (!this.needsComments(order))
            return true;
        if (this.commentsReady(order))
            return true;
        this.kick(orderId);
        return false;
    }
    onActionDone(orderId) {
        const order = this.host.readOrder(orderId);
        const state = this.state(order);
        if (!state || state.mode === "read")
            return;
        if (state.retry?.asked)
            return;
        const delay = this.nextDelay(order, state);
        if (["publishing", "reviewing", "ci"].includes(order.status)) {
            if (delay > 0)
                this.schedule(orderId, delay);
            else
                this.kick(orderId);
        }
    }
    clearRetry(orderId) {
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            const state = this.state(order);
            if (!state)
                return;
            const next = { ...state, attempt: Number(state.attempt ?? 0) + 1, retry: undefined };
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
        });
    }
    resetCiWait(orderId) {
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            const state = this.state(order);
            if (!state)
                return;
            const next = { ...state, attempt: Number(state.attempt ?? 0) + 1, retry: undefined, ci: state.ci ? { ...state.ci, status: "waiting", since: Date.now(), polls: 0, nextAt: undefined, detail: undefined } : undefined };
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
        });
    }
    /** Called by DeliveryManager.performMerge for a GitHub delivery: schedules the serialized merge step. */
    startMerge(orderId) {
        const order = this.host.readOrder(orderId);
        if (!this.isPublish(order))
            return;
        this.kick(orderId);
    }
    // Sync -----------------------------------------------------------------------------------------------------------------------
    async syncOrder(orderId) {
        const order = this.host.readOrder(orderId);
        const state = this.state(order);
        if (!state || state.mode === "read")
            return;
        if (["paused", "waiting_user", "stopped", "failed", "checking", "working", "fixing"].includes(order.status))
            return;
        if (state.retry?.asked)
            return;
        const delay = this.nextDelay(order, state);
        if (delay > 5) {
            this.schedule(orderId, delay);
            return;
        }
        if (order.status === "publishing")
            await this.publishStep(orderId);
        else if (order.status === "reviewing")
            await this.commentsStep(orderId);
        else if (order.status === "ci")
            await this.ciStep(orderId);
        else if (order.status === "done" && state.mode === "publish") {
            const info = this.host.mergeInfo(order);
            if (info && ["pending", "merging"].includes(info.state))
                this.enqueueMerge(orderId);
        }
    }
    enqueueMerge(orderId) {
        this.mergeChain = this.mergeChain.then(async () => {
            if (this.disposed)
                return;
            this.inFlight.add(orderId);
            try {
                await this.mergeStep(orderId);
            }
            finally {
                this.inFlight.delete(orderId);
            }
        }).catch((error) => this.log(`${orderId}: merge: ${error?.stack ?? String(error)}`));
    }
    // Public PR title/body -------------------------------------------------------------------------------------------------------
    prMarker(orderId, nonce) {
        return nonce ? `<!-- pi-deliver:${orderId}:pr:${nonce} -->` : "";
    }
    publicPrPayload(order, state) {
        if (!state.nonce)
            throw new GithubError("The delivery has no ownership nonce; refusing to publish a PR without one.", "other");
        const paths = this.localPaths(order);
        const workflow = this.host.workflow(order);
        const rawTitle = `${order.id}: ${order.title}`;
        const title = (sanitizePublicText(rawTitle, paths).replace(/\s+/g, " ").trim() || `Delivery ${order.id}`).slice(0, 200);
        const phases = this.host.phases(order).map((p, i) => `${i + 1}. ${sanitizePublicText(p.name, paths)}`).join("\n");
        const body = [
            `Delivery ${order.id}`,
            "",
            `Workflow: ${sanitizePublicText(String(workflow.name ?? ""), paths)}`,
            `Base branch: ${state.base ?? ""}`,
            "",
            "Phases:",
            phases,
            "",
            "Created by Pi Projects. The brief stays in the project; public text carries no local paths, logs, thread chat or environment values.",
            this.prMarker(order.id, state.nonce),
        ].join("\n");
        if (hasLikelySecret(title) || hasLikelySecret(body))
            throw new GithubError("The PR title or body looks like it contains a credential or private key, so Projects refused to create the PR publicly. Remove the secret and start again.", "secret");
        return { title, body };
    }
    // Publish --------------------------------------------------------------------------------------------------------------------
    /** The exact PR this delivery creates, never a fork or an unrelated PR that happens to share the branch. */
    hasPrNonceMarker(orderId, nonce, body) {
        const marker = this.prMarker(orderId, nonce);
        if (!marker)
            return false;
        return body.replace(/\r\n/g, "\n").split("\n").some((line) => line.trim() === marker);
    }
    ownsPrIdentity(order, state, branch, pr) {
        if (!state.nonce || !this.hasPrNonceMarker(order.id, state.nonce, pr.body))
            return false;
        const payload = this.publicPrPayload(order, state);
        return pr.state === "OPEN" && !pr.isCrossRepository && pr.headRepo.toLowerCase() === state.repo.toLowerCase()
            && pr.headRefName === branch && pr.base === state.base
            && pr.body.replace(/\r\n/g, "\n").trim() === payload.body.trim();
    }
    async publishStep(orderId) {
        let order = this.host.readOrder(orderId);
        const briefVersion = Number(order.brief_version);
        let state = this.state(order);
        const pub = state.publish;
        if (!pub) {
            this.log(`${orderId}: publishing without a pending commit`);
            return;
        }
        if (!state.nonce) {
            const cur = this.state(this.host.readOrder(orderId));
            if (!cur)
                return;
            const saved = this.txSave(orderId, { briefVersion, status: "publishing", attempt: Number(cur.attempt ?? 0) }, (s) => ({ ...s, nonce: randomBytes(16).toString("hex") }));
            if (!saved.saved)
                return;
            state = saved.state;
        }
        const repoPath = this.repoCwd(order);
        const commit = pub.commit;
        let attempt = Number(state.attempt ?? 0);
        const member = this.host.implementerForPhase(orderId, pub.workIndex);
        const branch = member?.branch;
        try {
            if (!branch)
                throw new GithubError("The delivery branch was not created, so there is nothing to push.", "other");
            try {
                await verifyGithubRemoteDestination(repoPath, { remote: state.remote, remoteUrl: state.remoteUrl, repo: state.repo });
            }
            catch (error) {
                if (error instanceof GithubError)
                    return this.stopActing(orderId, error.message, { state: "hand-changed" }, briefVersion);
                throw error;
            }
            // Saved PR truth first.
            if (state.pr) {
                const fresh = await readPr(repoPath, state.repo, state.pr.number);
                if (fresh.state === "MERGED" || fresh.state === "CLOSED")
                    return this.stopActing(orderId, `PR #${fresh.number} was ${fresh.state.toLowerCase()} by hand. Projects stopped acting.`, { state: fresh.state === "MERGED" ? "merged" : "closed", pr: this.toPr(fresh) }, briefVersion);
                if (!this.ownsPrIdentity(order, state, branch, fresh))
                    return this.stopActing(orderId, `PR #${fresh.number} for branch ${branch} no longer matches the PR this delivery created. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(fresh) }, briefVersion);
                state = { ...state, pr: this.toPr(fresh) };
            }
            // Remote branch truth.
            const remoteSha = await lsRemoteBranch(repoPath, state.remoteUrl, branch);
            if (remoteSha && remoteSha !== commit && remoteSha !== state.pushedSha) {
                return this.stopActing(orderId, `A commit was pushed to ${state.remote}/${branch} by someone else (${remoteSha.slice(0, 12)}). Projects did not force-push and stopped acting.`, { state: "hand-changed", pushedSha: remoteSha }, briefVersion);
            }
            if (remoteSha !== commit) {
                const began = this.beginAction(orderId, briefVersion, "publishing");
                if (!began)
                    return;
                attempt = began.attempt;
                try {
                    await pushBranch(repoPath, state.remoteUrl, branch);
                }
                catch (error) {
                    const after = await lsRemoteBranch(repoPath, state.remoteUrl, branch).catch(() => null);
                    if (after && after !== commit && after !== state.pushedSha)
                        return this.stopActing(orderId, `A commit was pushed to ${state.remote}/${branch} by someone else (${after.slice(0, 12)}). Projects did not force-push and stopped acting.`, { state: "hand-changed", pushedSha: after }, briefVersion);
                    throw error;
                }
                let verified;
                verified = await lsRemoteBranch(repoPath, state.remoteUrl, branch);
                if (verified !== commit) {
                    if (verified && verified !== state.pushedSha)
                        return this.stopActing(orderId, `A commit was pushed to ${state.remote}/${branch} by someone else (${verified.slice(0, 12)}). Projects did not force-push and stopped acting.`, { state: "hand-changed", pushedSha: verified }, briefVersion);
                    throw new GithubError(`The branch ${branch} was not at ${commit.slice(0, 12)} on ${state.remote} after the push.`, "network");
                }
                const saved = this.txSave(orderId, { briefVersion, status: "publishing", attempt }, (cur) => ({ ...cur, pushedSha: commit, retry: undefined, branch }));
                if (!saved.saved)
                    return;
                state = saved.state;
            }
            else if (state.pushedSha !== commit || state.branch !== branch) {
                const saved = this.txSave(orderId, { briefVersion, status: "publishing", attempt }, (cur) => ({ ...cur, pushedSha: commit, retry: undefined, branch }));
                if (!saved.saved)
                    return;
                state = saved.state;
            }
            // Ensure exactly one open PR for the branch.
            let pr;
            if (state.pr) {
                const fresh = await readPr(repoPath, state.repo, state.pr.number);
                if (fresh.state !== "OPEN")
                    return this.stopActing(orderId, `PR #${fresh.number} was ${fresh.state.toLowerCase()} by hand. Projects stopped acting.`, { state: fresh.state === "MERGED" ? "merged" : "closed", pr: this.toPr(fresh) }, briefVersion);
                if (!this.ownsPrIdentity(order, state, branch, fresh))
                    return this.stopActing(orderId, `PR #${fresh.number} for branch ${branch} no longer matches the PR this delivery created. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(fresh) }, briefVersion);
                pr = fresh;
            }
            else {
                const list = await listPrsForHead(repoPath, state.repo, branch);
                const open = list.filter((p) => p.state === "OPEN");
                const closed = list.find((p) => p.state === "MERGED" || p.state === "CLOSED");
                if (open.length > 1)
                    return this.stopActing(orderId, `Several open pull requests already exist for ${branch}; Projects did not choose between them.`, { state: "hand-changed" }, briefVersion);
                if (open.length === 1) {
                    const candidate = await readPr(repoPath, state.repo, open[0].number);
                    const sameRepo = !candidate.isCrossRepository && candidate.headRepo.toLowerCase() === state.repo.toLowerCase();
                    if (!this.ownsPrIdentity(order, state, branch, candidate) || candidate.head !== commit) {
                        const hasNonce = this.hasPrNonceMarker(order.id, state.nonce, candidate.body);
                        const where = !sameRepo ? `is from fork ${candidate.headRepo || "another repository"}`
                            : !hasNonce ? "does not carry this delivery's ownership nonce" : "was not created by this delivery";
                        return this.stopActing(orderId, `An existing open PR #${candidate.number} for branch ${branch} ${where}. Projects did not adopt, comment on or merge a PR it did not create. Close it before starting a new delivery.`, { state: "hand-changed", pr: this.toPr(candidate) }, briefVersion);
                    }
                    pr = candidate;
                }
                else if (closed)
                    return this.stopActing(orderId, `PR #${closed.number} for ${branch} was already ${closed.state.toLowerCase()} by hand. Projects stopped acting.`, { state: closed.state === "MERGED" ? "merged" : "closed", pr: this.toPr(closed) }, briefVersion);
                else {
                    const began = this.beginAction(orderId, briefVersion, "publishing");
                    if (!began)
                        return;
                    attempt = began.attempt;
                    const payload = this.publicPrPayload(began.order, began.state);
                    const createdNumber = await createPr(repoPath, state.repo, { ...payload, head: branch, base: state.base });
                    const created = await readPr(repoPath, state.repo, createdNumber);
                    if (!this.ownsPrIdentity(began.order, began.state, branch, created) || created.head !== commit) {
                        return this.stopActing(orderId, `PR #${createdNumber} read back after creation did not match this delivery (head ${created.head.slice(0, 12)}, repo ${created.headRepo}). Projects stopped rather than use another PR.`, { state: "hand-changed", pr: this.toPr(created) }, briefVersion);
                    }
                    pr = created;
                    const saved = this.txSave(orderId, { briefVersion, status: "publishing", attempt }, (cur) => ({ ...cur, pr: this.toPr(pr), pushedSha: commit, retry: undefined, branch }));
                    if (!saved.saved)
                        return;
                    state = saved.state;
                }
            }
            if (!pr)
                throw new GithubError("No pull request exists for the delivery branch.", "other");
            if (pr.base !== state.base)
                return this.stopActing(orderId, `PR #${pr.number} base is ${pr.base}, not ${state.base}. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
            if (pr.head !== commit) {
                const remoteNow = await lsRemoteBranch(repoPath, state.remoteUrl, branch).catch(() => null);
                if (remoteNow && remoteNow !== commit && remoteNow !== state.pushedSha)
                    return this.stopActing(orderId, `PR #${pr.number} head is ${pr.head.slice(0, 12)}, not the delivery commit ${commit.slice(0, 12)}; someone pushed to the branch. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr), pushedSha: remoteNow }, briefVersion);
                throw new GithubError(`PR #${pr.number} head is ${pr.head.slice(0, 12)}, not ${commit.slice(0, 12)} yet.`, "network");
            }
            const current = this.state(this.host.readOrder(orderId));
            const saved = this.txSave(orderId, { briefVersion, status: "publishing", attempt: Number(current.attempt ?? 0) }, (cur) => ({ ...cur, pr: this.toPr(pr), pushedSha: commit, branch, state: "published", retry: undefined }));
            if (!saved.saved)
                return;
            this.host.publishDone(orderId, briefVersion);
        }
        catch (error) {
            await this.failAction(orderId, "publish", error, attempt, briefVersion, "publishing");
        }
    }
    // Review comments ------------------------------------------------------------------------------------------------------------
    expectedReviewBody(order, review) {
        const findings = JSON.parse(review.findings_json);
        return publicReviewComment({
            orderId: order.id, briefVersion: Number(review.brief_version), phaseIndex: Number(review.phase_index), round: Number(review.round),
            threadId: review.thread_id, verdict: review.verdict, version: review.version, findings, localPaths: this.localPaths(order),
        });
    }
    /** Re-reads the PR before a public comment/handover; a closed, merged or moved PR stops action and records the truth. */
    async verifyReviewPr(orderId, briefVersion, state, action) {
        const prNumber = this.prNumber(state);
        if (!prNumber)
            return false;
        const order = this.host.readOrder(orderId);
        const repoPath = this.repoCwd(order);
        const pr = await readPr(repoPath, state.repo, prNumber);
        const expectedHead = state.mode === "publish" ? (state.pr?.head ?? "") : (state.prInput?.head ?? "");
        const expectedBase = state.base ?? (state.mode === "review" ? state.prInput?.base : state.pr?.base) ?? "";
        if (pr.state === "MERGED") {
            this.stopActing(orderId, `PR #${prNumber} was merged by hand while ${action}. Projects stopped acting.`, { state: "merged", pr: this.toPr(pr) }, briefVersion);
            return false;
        }
        if (pr.state === "CLOSED") {
            this.stopActing(orderId, `PR #${prNumber} was closed by hand while ${action}. Projects stopped acting and posted nothing more.`, { state: "closed", pr: this.toPr(pr) }, briefVersion);
            return false;
        }
        if (pr.state !== "OPEN") {
            this.stopActing(orderId, `PR #${prNumber} is ${pr.state || "not open"}; Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
            return false;
        }
        if (expectedHead && pr.head !== expectedHead) {
            this.stopActing(orderId, `PR #${prNumber} head changed to ${pr.head.slice(0, 12)} (was ${expectedHead.slice(0, 12)}) while ${action}. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
            return false;
        }
        if (expectedBase && pr.base !== expectedBase) {
            this.stopActing(orderId, `PR #${prNumber} base changed to ${pr.base} (was ${expectedBase}) while ${action}. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
            return false;
        }
        return true;
    }
    stopForCommentAmbiguity(orderId, message, briefVersion) {
        const order = this.host.readOrder(orderId);
        const current = this.state(order);
        if (!current)
            return;
        const saved = this.txSave(orderId, { briefVersion, status: "reviewing", attempt: Number(current.attempt ?? 0) }, (cur) => ({
            ...cur, state: "hand-changed", message, retry: undefined, ci: undefined, publish: undefined,
        }));
        if (!saved.saved)
            return;
        const latest = this.host.readOrder(orderId);
        this.host.stopForGithub(orderId, message);
        this.host.say(latest, message);
        this.host.attention(latest, `${orderId}: ${message}`, "github");
    }
    async commentsStep(orderId) {
        const order = this.host.readOrder(orderId);
        const briefVersion = Number(order.brief_version);
        let state = this.state(order);
        let attempt = Number(state.attempt ?? 0);
        try {
            const reviews = this.store.all("SELECT * FROM work_order_reviews WHERE work_order_id=? ORDER BY created_at, phase_index, round", orderId);
            if (!reviews.length)
                return;
            const prNumber = this.prNumber(state);
            if (!prNumber)
                return;
            if (!await this.verifyReviewPr(orderId, briefVersion, state, "reviews were being posted"))
                return;
            const repoPath = this.repoCwd(order);
            const comments = await listPrComments(repoPath, state.repo, prNumber);
            const found = [];
            for (const r of reviews) {
                const marker = commentMarker(orderId, Number(r.brief_version), Number(r.phase_index), Number(r.round), r.thread_id, r.version);
                const expected = this.expectedReviewBody(this.host.readOrder(orderId), r);
                const match = matchPostedComment(comments, expected, marker);
                if (match === "ambiguous") {
                    this.stopForCommentAmbiguity(orderId, `A PR #${prNumber} comment contains the delivery marker for review ${r.thread_id} but does not exactly match the expected review comment. Projects stopped rather than guess whether it was already posted.`, briefVersion);
                    return;
                }
                if (match === "found")
                    found.push(marker);
            }
            if (found.length) {
                const saved = this.txSave(orderId, { briefVersion, status: "reviewing", attempt }, (cur) => ({ ...cur, comments: [...new Set([...(cur.comments ?? []), ...found])], retry: undefined }));
                if (!saved.saved)
                    return;
                state = saved.state;
                attempt = Number(state.attempt ?? 0);
            }
            for (const r of reviews) {
                const marker = commentMarker(orderId, Number(r.brief_version), Number(r.phase_index), Number(r.round), r.thread_id, r.version);
                if ((state.comments ?? []).includes(marker))
                    continue;
                let latest = this.host.readOrder(orderId);
                let current = this.state(latest);
                if (!current || Number(latest.brief_version) !== briefVersion || latest.status !== "reviewing" || current.retry?.asked)
                    return;
                if (!await this.verifyReviewPr(orderId, briefVersion, current, "a review comment was about to be posted"))
                    return;
                latest = this.host.readOrder(orderId);
                current = this.state(latest);
                if (!current || Number(latest.brief_version) !== briefVersion || latest.status !== "reviewing")
                    return;
                const began = this.beginAction(orderId, briefVersion, "reviewing");
                if (!began)
                    return;
                attempt = began.attempt;
                const pr = this.prNumber(began.state);
                if (!pr)
                    return;
                const body = this.expectedReviewBody(latest, r);
                await postPrComment(repoPath, began.state.repo, pr, body);
                const saved = this.txSave(orderId, { briefVersion, status: "reviewing", attempt }, (cur) => ({ ...cur, comments: [...new Set([...(cur.comments ?? []), marker])], retry: undefined }));
                if (!saved.saved)
                    return;
                state = saved.state;
            }
            const afterOrder = this.host.readOrder(orderId);
            const afterState = this.state(afterOrder);
            if (!afterState || Number(afterOrder.brief_version) !== briefVersion || afterOrder.status !== "reviewing")
                return;
            if (afterState.retry) {
                const saved = this.txSave(orderId, { briefVersion, status: "reviewing", attempt: Number(afterState.attempt ?? 0) }, (cur) => ({ ...cur, retry: undefined }));
                if (!saved.saved)
                    return;
            }
            if (!await this.verifyReviewPr(orderId, briefVersion, afterState, "reviews were being handed over"))
                return;
            const finalOrder = this.host.readOrder(orderId);
            if (finalOrder.status !== "reviewing" || Number(finalOrder.brief_version) !== briefVersion)
                return;
            this.host.reviewsReady(orderId, briefVersion);
        }
        catch (error) {
            await this.failAction(orderId, "comments", error, attempt, briefVersion, "reviewing");
        }
    }
    // CI -------------------------------------------------------------------------------------------------------------------------
    evaluateChecks(checks, wanted) {
        const stateOf = (c) => `${c.bucket} ${c.state}`.toLowerCase();
        const failed = (c) => /fail|cancel|timed_out|timedout|error|action_required/.test(stateOf(c));
        const passed = (c) => /pass|success|neutral|skip/.test(stateOf(c)) && !failed(c);
        const label = (c) => `${c.name || "(unnamed check)"} (${c.state || c.bucket || "unknown"})`;
        if (wanted && wanted.length) {
            const missing = [], pending = [], bad = [];
            let relevant = false;
            for (const name of wanted) {
                const matches = checks.filter((c) => c.name === name);
                if (!matches.length) {
                    missing.push(name);
                    continue;
                }
                relevant = true;
                if (matches.some(failed))
                    bad.push(...matches.filter(failed).map(label));
                else if (matches.some((c) => !passed(c)))
                    pending.push(...matches.filter((c) => !passed(c)).map(label));
            }
            if (bad.length)
                return { status: "failed", detail: bad.join(", "), relevant };
            if (pending.length || missing.length)
                return { status: "pending", detail: [...pending, ...missing.map((m) => `${m} (missing)`)].join(", "), relevant };
            return { status: "passed", detail: wanted.join(", "), relevant };
        }
        if (!checks.length)
            return { status: "pending", detail: "no checks exist yet", relevant: false };
        const bad = checks.filter(failed), pending = checks.filter((c) => !passed(c) && !failed(c));
        if (bad.length)
            return { status: "failed", detail: bad.map(label).join(", "), relevant: true };
        if (pending.length)
            return { status: "pending", detail: pending.map(label).join(", "), relevant: true };
        return { status: "passed", detail: checks.map(label).join(", "), relevant: true };
    }
    async checkState(order, state, prNumber) {
        const repoPath = this.repoCwd(order);
        const workflow = this.host.workflow(order);
        let wanted = Array.isArray(workflow.ciChecks) && workflow.ciChecks.length ? workflow.ciChecks : await requiredCheckNames(repoPath, state.repo, state.base ?? "main");
        const checks = await prChecks(repoPath, state.repo, prNumber);
        const evaluated = this.evaluateChecks(checks, wanted);
        return { ...evaluated, checks, wanted };
    }
    async ciStep(orderId) {
        let order = this.host.readOrder(orderId);
        let state = this.state(order);
        const briefVersion = Number(order.brief_version);
        const ci = state.ci;
        if (!ci)
            return;
        const prNum = state.pr?.number;
        let attempt = Number(state.attempt ?? 0);
        try {
            if (!prNum)
                throw new GithubError("No pull request is recorded for this CI wait.", "other");
            const repoPath = this.repoCwd(order);
            const began = this.beginAction(orderId, briefVersion, "ci");
            if (!began)
                return;
            attempt = began.attempt;
            state = began.state;
            const pr = await readPr(repoPath, state.repo, prNum);
            if (pr.state !== "OPEN")
                return this.stopActing(orderId, `PR #${prNum} was ${pr.state.toLowerCase()} by hand while checks were running. Projects stopped acting.`, { state: pr.state === "MERGED" ? "merged" : "closed", pr: this.toPr(pr) }, briefVersion);
            if (pr.head !== ci.commit)
                return this.stopActing(orderId, `PR #${prNum} head changed to ${pr.head.slice(0, 12)}, not the approved commit ${ci.commit.slice(0, 12)}. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
            const result = await this.checkState(order, state, prNum);
            const now = Date.now();
            if (result.status === "failed") {
                const saved = this.txSave(orderId, { briefVersion, status: "ci", attempt }, (cur) => ({ ...cur, ci: { ...(cur.ci ?? ci), status: "failed", detail: result.detail }, retry: undefined }));
                if (!saved.saved)
                    return;
                this.host.reworkForGithub(orderId, briefVersion, ci.commit, `GitHub checks failed on ${ci.commit}: ${result.detail}`, "ci");
                return;
            }
            if (result.status === "passed") {
                const saved = this.txSave(orderId, { briefVersion, status: "ci", attempt }, (cur) => ({ ...cur, ci: { ...(cur.ci ?? ci), status: "passed", detail: result.detail, nextAt: undefined }, retry: undefined }));
                if (!saved.saved)
                    return;
                this.host.ciPassed(orderId, briefVersion, ci.commit);
                return;
            }
            const waited = now - Number(ci.since ?? now);
            if (!result.relevant && waited >= this.timings.githubCiNoChecksMs) {
                this.askNoChecks(orderId, briefVersion, attempt, prNum, ci.commit, result.detail, waited);
                return;
            }
            const polls = Number(ci.polls ?? 0) + 1;
            const delay = retryDelayMs(polls, this.timings.githubPollMs, this.timings.githubPollMaxMs);
            const saved = this.txSave(orderId, { briefVersion, status: "ci", attempt }, (cur) => ({ ...cur, ci: { ...(cur.ci ?? ci), status: "waiting", detail: result.detail, polls, nextAt: now + delay }, retry: undefined }));
            if (!saved.saved)
                return;
            this.schedule(orderId, delay);
        }
        catch (error) {
            await this.failAction(orderId, "ci", error, attempt, briefVersion, "ci");
        }
    }
    askNoChecks(orderId, briefVersion, attempt, prNumber, commit, detail, waited) {
        let decisionId = null;
        let savedOrder = null;
        this.store.tx(() => {
            const order = this.host.readOrder(orderId);
            if (Number(order.brief_version) !== briefVersion || order.status !== "ci")
                return;
            const state = this.state(order);
            if (!state || Number(state.attempt ?? 0) !== attempt || !state.ci)
                return;
            const next = { ...state, ci: { ...state.ci, status: "none", detail: "no checks appeared", polls: 0, since: Date.now(), nextAt: undefined }, retry: undefined };
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
            const member = this.host.members(orderId).find((m) => m.role === "implementer") ?? this.host.members(orderId)[0];
            if (!member)
                return;
            const mins = Math.max(1, Math.round(waited / 60_000));
            const question = `No GitHub checks appeared on PR #${prNumber} for ${commit.slice(0, 12)} after ${mins >= 2 ? `${mins} minutes` : `${Math.round(waited / 1000)} seconds`}. Keep waiting or stop ${orderId}?`;
            decisionId = this.router.insertDecision({
                threadId: member.thread_id, runId: null, source: "work_order", kind: "question", workOrderId: orderId,
                question, options: [{ id: "continue", label: "Keep waiting" }, { id: "stop", label: "Stop" }], freeform: true,
            });
            this.host.setStatus(orderId, "waiting_user", `No GitHub checks appeared on PR #${prNumber}; waiting for your answer.`, { phaseIndex: order.phase_index, round: order.round, resumeStatus: "ci", waitingAction: "ci_no_checks" });
            savedOrder = order;
        });
        if (decisionId && savedOrder)
            this.host.attention(this.host.readOrder(orderId), `${orderId}: no GitHub checks appeared on PR #${prNumber} after a fair wait.`, "github");
    }
    // Merge ----------------------------------------------------------------------------------------------------------------------
    async mergeStep(orderId) {
        let order = this.host.readOrder(orderId);
        let state = this.state(order);
        let info = this.host.mergeInfo(order);
        if (!state || state.mode !== "publish" || !info || !["pending", "merging"].includes(info.state) || order.status !== "done")
            return;
        if (state.retry?.asked)
            return;
        const briefVersion = Number(order.brief_version);
        const delay = this.nextDelay(order, state);
        if (delay > 5) {
            this.schedule(orderId, delay);
            return;
        }
        let attempt = Number(state.attempt ?? 0);
        const repoPath = this.repoCwd(order);
        const prNum = state.pr?.number;
        try {
            const readiness = this.host.mergeReadiness(orderId, true);
            if (!readiness.ok) {
                const message = readiness.reason ?? "Merge gates did not pass.";
                this.host.saveMerge(orderId, { ...info, state: "blocked", message });
                this.host.finishMergeOutcome(orderId, { kind: "blocked", message });
                return;
            }
            if (!prNum)
                throw new GithubError("No pull request is recorded for this merge.", "other");
            const commit = info.commit ?? state.pr?.head ?? "";
            const pr = await readPr(repoPath, state.repo, prNum);
            if (pr.state === "MERGED") {
                // Recovery must verify the approved head and gates before calling this a Projects merge.
                let why = "";
                if (!commit)
                    why = "no approved commit is recorded";
                else if (pr.head !== commit)
                    why = `PR #${prNum} head is ${pr.head.slice(0, 12)}, not the approved ${commit.slice(0, 12)}`;
                else if (state.base && pr.base !== state.base)
                    why = `PR #${prNum} base is ${pr.base}, not ${state.base}`;
                else {
                    const check = await this.checkState(order, state, prNum);
                    if (check.status !== "passed")
                        why = `checks are ${check.status} (${check.detail})`;
                    else {
                        const ready = this.host.mergeReadiness(orderId, true);
                        if (!ready.ok)
                            why = ready.reason ?? "merge gates changed";
                    }
                }
                if (why) {
                    this.stopActing(orderId, `PR #${prNum} is merged on GitHub, but Projects could not confirm the approved commit and gates (${why}). Recorded as hand-changed, not a Projects merge.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
                    return;
                }
                if (info.state === "pending") {
                    this.stopActing(orderId, `PR #${prNum} was merged on GitHub by hand before Projects merged it (merge commit ${(pr.mergeCommit ?? pr.head).slice(0, 12)}). Projects stopped acting and recorded the truth.`, { state: "merged", pr: this.toPr(pr) }, briefVersion);
                    return;
                }
                const message = `PR #${prNum} is already merged on GitHub (merge commit ${(pr.mergeCommit ?? pr.head).slice(0, 12)}). Projects did not merge it again.`;
                const saved = this.txSave(orderId, { briefVersion, status: "done", attempt }, (cur) => ({ ...cur, state: "merged", pr: this.toPr(pr), ci: cur.ci ? { ...cur.ci, commit, status: "passed" } : cur.ci, retry: undefined, message }));
                this.host.saveMerge(orderId, { ...info, state: "merged", commit: pr.mergeCommit ?? info.commit, target: state.base, briefVersion, mergedAt: Date.now(), message });
                if (saved.saved)
                    this.host.finishMergeOutcome(orderId, { kind: "merged", target: state.base ?? pr.base, commit: pr.mergeCommit ?? info.commit ?? pr.head, already: true, message });
                return;
            }
            if (pr.state === "CLOSED") {
                this.stopActing(orderId, `PR #${prNum} was closed by hand before it could be merged. Projects stopped acting and merged nothing.`, { state: "closed", pr: this.toPr(pr) }, briefVersion);
                return;
            }
            if (pr.state !== "OPEN")
                return this.stopActing(orderId, `PR #${prNum} is ${pr.state || "not open"}; Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
            if (pr.head !== commit)
                return this.stopActing(orderId, `PR #${prNum} head is ${pr.head.slice(0, 12)}; someone pushed to it after the approved commit ${commit.slice(0, 12)}. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
            if (state.base && pr.base !== state.base)
                return this.stopActing(orderId, `PR #${prNum} base changed to ${pr.base}, not ${state.base}. Projects stopped acting.`, { state: "hand-changed", pr: this.toPr(pr) }, briefVersion);
            // Fresh CI truth before merging; a pending result keeps the consented merge pending, never blocked.
            const check = await this.checkState(order, state, prNum);
            if (check.status === "failed") {
                const saved = this.txSave(orderId, { briefVersion, status: "done", attempt }, (cur) => ({ ...cur, ci: { ...(cur.ci ?? { commit, status: "failed" }), commit, status: "failed", detail: check.detail }, retry: undefined }));
                if (!saved.saved)
                    return;
                this.host.reworkForGithub(orderId, briefVersion, commit, `GitHub checks failed on ${commit}: ${check.detail}`, "ci");
                return;
            }
            if (check.status !== "passed") {
                const polls = Number(state.ci?.polls ?? 0) + 1;
                const wait = retryDelayMs(polls, this.timings.githubPollMs, this.timings.githubPollMaxMs);
                this.txSave(orderId, { briefVersion, status: "done", attempt }, (cur) => ({ ...cur, pr: this.toPr(pr), ci: { commit, status: "waiting", detail: check.detail, polls, nextAt: Date.now() + wait }, retry: undefined }));
                this.schedule(orderId, wait);
                return;
            }
            if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
                this.host.reworkForGithub(orderId, briefVersion, commit, `The base branch ${state.base} moved and PR #${prNum} now has conflicts. Bring ${state.base} into the branch, resolve conflicts, run the check, commit and call submit_work.`, "target");
                return;
            }
            if (pr.mergeStateStatus === "BEHIND") {
                const strict = state.base ? await branchRequiresUpToDate(repoPath, state.repo, state.base) : false;
                if (strict) {
                    this.host.reworkForGithub(orderId, briefVersion, commit, `GitHub requires PR #${prNum} to be up to date with ${state.base}. Bring ${state.base} into the branch, resolve conflicts, run the check, commit and call submit_work.`, "target");
                    return;
                }
            }
            if (pr.mergeable === "UNKNOWN") {
                this.schedule(orderId, this.timings.githubPollMs);
                return;
            }
            const began = this.beginAction(orderId, briefVersion, "done");
            if (!began)
                return;
            attempt = began.attempt;
            let proceeded = false;
            this.store.tx(() => {
                const latest = this.host.readOrder(orderId);
                const curState = this.state(latest);
                const curInfo = this.host.mergeInfo(latest);
                if (Number(latest.brief_version) !== briefVersion || latest.status !== "done" || !curInfo || !["pending", "merging"].includes(curInfo.state))
                    return;
                if (!curState || Number(curState.attempt ?? 0) !== attempt)
                    return;
                const nextState = { ...curState, pr: this.toPr(pr), ci: { commit, status: "passed", detail: check.detail }, retry: undefined };
                this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(nextState), Date.now(), orderId);
                this.host.saveMerge(orderId, { ...curInfo, state: "merging", commit, target: state.base, briefVersion, consent: true });
                proceeded = true;
            });
            if (!proceeded)
                return;
            const method = (this.host.workflow(order).mergeMethod === "merge" ? "merge" : this.host.workflow(order).mergeMethod === "rebase" ? "rebase" : "squash");
            const result = await mergePr(repoPath, state.repo, prNum, commit, method);
            // Look at what is true now, whatever gh said.
            const after = await readPr(repoPath, state.repo, prNum);
            if (after.state === "MERGED") {
                if (after.head !== commit)
                    return this.stopActing(orderId, `PR #${prNum} merged with head ${after.head.slice(0, 12)}, not the approved ${commit.slice(0, 12)}. Projects did not record a Projects merge.`, { state: "hand-changed", pr: this.toPr(after) }, briefVersion);
                const mergedCommit = after.mergeCommit ?? commit;
                const message = `Merged PR #${prNum} through GitHub (${method}) into ${state.base} at ${mergedCommit.slice(0, 12)}. Your local ${state.base} branch was not changed; update it with: git fetch ${state.remote} && git checkout ${state.base} && git merge --ff-only ${state.remote}/${state.base}`;
                const saved = this.txSave(orderId, { briefVersion, status: "done", attempt }, (cur) => ({ ...cur, state: "merged", pr: this.toPr(after), ci: cur.ci ? { ...cur.ci, commit, status: "passed" } : cur.ci, retry: undefined, message }));
                const latestInfo = this.host.mergeInfo(this.host.readOrder(orderId)) ?? { ...info, state: "merging" };
                this.host.saveMerge(orderId, { ...latestInfo, state: "merged", commit: mergedCommit, target: state.base, briefVersion, consent: true, mergedAt: Date.now(), message });
                if (saved.saved)
                    this.host.finishMergeOutcome(orderId, { kind: "merged", target: state.base ?? after.base, commit: mergedCommit, already: false, message });
                return;
            }
            if (after.state === "CLOSED")
                return this.stopActing(orderId, `PR #${prNum} was closed by hand instead of merging. Projects stopped acting and merged nothing.`, { state: "closed", pr: this.toPr(after) }, briefVersion);
            if (after.head !== commit)
                return this.stopActing(orderId, `PR #${prNum} head changed to ${after.head.slice(0, 12)} while merging (someone pushed). Projects stopped acting and merged nothing.`, { state: "hand-changed", pr: this.toPr(after) }, briefVersion);
            if (after.state !== "OPEN")
                return this.stopActing(orderId, `PR #${prNum} is ${after.state || "not open"}; Projects stopped acting and merged nothing.`, { state: "hand-changed", pr: this.toPr(after) }, briefVersion);
            const detail = (result.stderr || result.stdout || `exit ${String(result.code)}`).slice(0, 1200);
            const rejected = /conflict|not up to date|out of date|behind|dirty|merge conflict/i.test(detail);
            const branchRule = /branch protection|required status|required review|review is required|not mergeable|protected branch|changes requested|approving review/i.test(detail);
            if (rejected) {
                this.host.reworkForGithub(orderId, briefVersion, commit, `GitHub refused the merge of PR #${prNum}: ${detail}`, "target");
                return;
            }
            if (branchRule) {
                const message = `GitHub did not merge PR #${prNum}: ${detail}`;
                const saved = this.txSave(orderId, { briefVersion, status: "done", attempt }, (cur) => ({ ...cur, message, retry: undefined }));
                const latestInfo = this.host.mergeInfo(this.host.readOrder(orderId)) ?? { ...info, state: "merging" };
                this.host.saveMerge(orderId, { ...latestInfo, state: "blocked", commit, target: state.base, briefVersion, message });
                if (saved.saved)
                    this.host.finishMergeOutcome(orderId, { kind: "blocked", message });
                return;
            }
            if (this.isNetworkText(detail))
                throw new GithubError(`gh pr merge failed: ${detail}`, "network");
            throw new GithubError(`gh pr merge did not merge PR #${prNum} and it is still open: ${detail}`, "other");
        }
        catch (error) {
            await this.failAction(orderId, "merge", error, attempt, briefVersion, "done");
        }
    }
    isNetworkText(text) {
        return /network|dial tcp|no such host|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|50[234]|bad gateway|service unavailable|connection reset|connection refused|rate limit/i.test(text);
    }
    truthPr(pr) { return pr ? this.toPr(pr) : undefined; }
    stopActing(orderId, message, truth, briefVersion) {
        const order = this.host.readOrder(orderId);
        const state = this.state(order);
        if (!state)
            return;
        const brief = briefVersion ?? Number(order.brief_version);
        const merged = truth.state === "merged";
        const saved = this.txSave(orderId, { briefVersion: brief }, (cur) => ({
            ...cur, state: truth.state, message, pr: truth.pr ?? cur.pr, pushedSha: truth.pushedSha ?? cur.pushedSha,
            retry: undefined, ci: undefined, publish: undefined,
        }));
        if (!saved.saved)
            return;
        const latest = this.host.readOrder(orderId);
        if (state.mode === "publish") {
            const info = this.host.mergeInfo(latest);
            if (merged) {
                const mergeState = { ...(info ?? {}), state: "merged", commit: truth.pr?.mergeCommit ?? info?.commit, target: state.base, briefVersion: brief, mergedAt: Date.now(), message };
                this.host.saveMerge(orderId, mergeState);
            }
            else if (info && ["pending", "merging", "asked"].includes(info.state)) {
                this.host.saveMerge(orderId, { ...info, state: "hand-changed", message, briefVersion: brief });
            }
        }
        if (latest.status !== "done" && latest.status !== "stopped")
            this.host.stopForGithub(orderId, message);
        else if (latest.status === "done")
            this.host.cancelDecisionsForGithub(orderId);
        this.host.say(latest, message);
        if (latest.status === "done")
            this.host.attention(latest, `${orderId}: ${message}`, "github");
    }
    // Network retry and ask ------------------------------------------------------------------------------------------------------
    blockForSecret(orderId, briefVersion, message, status) {
        const order = this.host.readOrder(orderId);
        const state = this.state(order);
        if (!state || Number(order.brief_version) !== briefVersion)
            return;
        const saved = this.txSave(orderId, { briefVersion, status, attempt: Number(state.attempt ?? 0) }, (cur) => ({
            ...cur, state: "blocked", message, retry: undefined, ci: undefined, publish: undefined,
        }));
        if (!saved.saved)
            return;
        const latest = this.host.readOrder(orderId);
        this.host.stopForGithub(orderId, message);
        this.host.say(latest, message);
        this.host.attention(latest, `${orderId}: ${message}`, "github");
    }
    async failAction(orderId, action, error, attempt, briefVersion, status) {
        const order = this.host.readOrder(orderId);
        const state = this.state(order);
        if (!state || Number(order.brief_version) !== briefVersion)
            return;
        if (error instanceof GithubError && error.kind === "secret") {
            this.blockForSecret(orderId, briefVersion, error.message, status);
            return;
        }
        const lastError = (error?.message ?? String(error)).slice(0, 600);
        const attempts = Number(state.retry?.attempts ?? 0) + 1;
        const maxAttempts = Math.max(1, Math.round(this.timings.githubRetryAttempts));
        if (attempts <= maxAttempts) {
            const wait = retryDelayMs(attempts, this.timings.githubRetryMs, this.timings.githubRetryMaxMs);
            const saved = this.txSave(orderId, { briefVersion, status, attempt }, (cur) => ({ ...cur, retry: { action, attempts, nextAt: Date.now() + wait, lastError } }));
            if (saved.saved)
                this.schedule(orderId, wait);
            return;
        }
        // Out of retries: ask the user, without skipping the action or changing status for a done delivery.
        let decisionId = null;
        let askedOrder = null;
        const isMerge = order.status === "done";
        this.store.tx(() => {
            const latest = this.host.readOrder(orderId);
            if (Number(latest.brief_version) !== briefVersion)
                return;
            const cur = this.state(latest);
            if (!cur)
                return;
            const member = this.host.members(orderId).find((m) => m.role === "implementer") ?? this.host.members(orderId)[0];
            if (!member)
                return;
            const what = action === "publish" ? "push the branch or open the PR" : action === "merge" ? "merge the PR" : action === "comments" ? "post a review comment" : action === "ci" ? "read the CI checks" : action;
            const question = `GitHub could not be reached to ${what} after ${attempts} tries: ${lastError}. Try again or stop ${orderId}?`;
            decisionId = this.router.insertDecision({
                threadId: member.thread_id, runId: null, source: "work_order", kind: "question", workOrderId: orderId, keepThreadState: isMerge,
                question, options: [{ id: "continue", label: "Try again" }, { id: "stop", label: "Stop" }], freeform: true,
            });
            const next = { ...cur, attempt: Number(cur.attempt ?? 0) + 1, retry: { action, attempts, lastError, asked: true, decisionId: decisionId } };
            this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
            if (isMerge) {
                this.store.run("UPDATE work_orders SET waiting_action='github_retry', updated_at=? WHERE id=?", Date.now(), orderId);
                this.store.emit("work_order_updated", null, { id: orderId, githubWaiting: true });
            }
            else {
                this.host.setStatus(orderId, "waiting_user", `GitHub could not be reached to ${what} after ${attempts} tries: ${lastError}`, { resumeStatus: status, waitingAction: "github_retry" });
            }
            askedOrder = latest;
        });
        if (decisionId && askedOrder)
            this.host.attention(this.host.readOrder(orderId), `${orderId}: GitHub could not be reached to ${action} after ${attempts} tries.`, "github");
    }
    /** Continue after a GitHub retry or no-checks question. Called inside DeliveryManager.onDecision. */
    decisionContinue(orderId, action) {
        const order = this.host.readOrder(orderId);
        if (action === "github_retry") {
            const target = order.status === "waiting_user" ? order.resume_status : order.status;
            this.store.tx(() => {
                const latest = this.host.readOrder(orderId);
                const cur = this.state(latest);
                if (!cur)
                    return;
                const next = { ...cur, attempt: Number(cur.attempt ?? 0) + 1, retry: undefined };
                this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
                if (latest.status === "waiting_user" && target && target !== "done") {
                    this.host.setStatus(orderId, target, "Continuing after GitHub trouble", { resumeStatus: null, waitingAction: null });
                }
                else {
                    this.store.run("UPDATE work_orders SET waiting_action=NULL, updated_at=? WHERE id=?", Date.now(), orderId);
                    this.store.emit("work_order_updated", null, { id: orderId, githubWaiting: false });
                }
            });
            this.kick(orderId);
        }
        else if (action === "ci_no_checks") {
            this.store.tx(() => {
                const latest = this.host.readOrder(orderId);
                const cur = this.state(latest);
                if (!cur)
                    return;
                const next = { ...cur, attempt: Number(cur.attempt ?? 0) + 1, retry: undefined, ci: cur.ci ? { ...cur.ci, status: "waiting", since: Date.now(), polls: 0, nextAt: undefined, detail: undefined } : undefined };
                this.store.run("UPDATE work_orders SET github_json=?, updated_at=? WHERE id=?", JSON.stringify(next), Date.now(), orderId);
                this.host.setStatus(orderId, "ci", "Waiting for GitHub checks again", { resumeStatus: null, waitingAction: null });
            });
            this.schedule(orderId, this.timings.githubPollMs);
        }
    }
    /** True when a delivery or its GitHub state still needs the supervisor alive. */
    hasActive() {
        if (this.timers.size > 0 || this.inFlight.size > 0)
            return true;
        for (const order of this.store.all("SELECT * FROM work_orders WHERE github_json IS NOT NULL AND status IN ('publishing','reviewing','ci')")) {
            const state = this.state(order);
            if (state && state.mode !== "read")
                return true;
        }
        return false;
    }
}
