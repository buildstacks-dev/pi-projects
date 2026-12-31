import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { addDetachedWorktree, authorIfMissing, copyIgnored, ensureBranchWorktree, freeBranch, git as rawGit, resolveCommit, removeDetachedWorktree, removeWorktree, worktreeStatus, } from "../git/worktrees.js";
import { formatCheckFailure, formatDeliveryMessage, formatDeliveryReminder, formatPhaseTask, formatReviewRequest, formatReviewsHandover, titleFrom, } from "../protocol/relay.js";
import { WireError } from "../protocol/wire.js";
import { isInside, realOrSelf } from "../config/paths.js";
import { checkedPath, isSensitive, stageArtifact } from "./artifacts.js";
import { allowedRoots } from "./core.js";
import { CheckRunner } from "./check-runner.js";
import { chooseBackup, classifyModelFailure, providerOf } from "./deliver-backups.js";
import { checkMergeFolder, checkMergeIncoming, fastForward, incomingConflicts, inspectMergeTarget, mergePlan, mergeStateOf } from "./deliver-merge.js";
import { catalog, loadWorkflows, resolveDeliveryWorkflow, snapshotWorkflow, } from "./deliver-config.js";
import { modelName } from "./router.js";
import { parseModelCatalog } from "./outside.js";
const ACTIVE = ["working", "checking", "reviewing", "fixing"];
const TERMINAL = ["done", "stopped", "failed"];
const MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
const clip = (value, max) => (value.length > max ? `${value.slice(0, max)}\n… (${value.length - max} more characters)` : value);
const safe = (value) => value.replace(/[^a-zA-Z0-9._-]+/g, "-");
/** Read-only copies use 0555 directories; make a tree writable again before removing it. */
function forceRemove(target) {
    if (!existsSync(target))
        return;
    const unlock = (dir) => {
        try {
            chmodSync(dir, 0o700);
        }
        catch { }
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.isSymbolicLink())
                continue;
            const child = path.join(dir, entry.name);
            if (entry.isDirectory())
                unlock(child);
            else
                try {
                    chmodSync(child, 0o600);
                }
                catch { }
        }
    };
    const info = lstatSync(target);
    if (info.isDirectory()) {
        unlock(target);
        rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    }
    else {
        try {
            chmodSync(target, 0o600);
        }
        catch { }
        rmSync(target, { force: true });
    }
}
/** Walks an output folder, refusing empty folders, links outside it, special files and oversized results. */
function inspectOutputFolder(root) {
    const resolvedRoot = realOrSelf(root);
    if (!existsSync(resolvedRoot) || !statSync(resolvedRoot).isDirectory())
        throw new WireError("BAD_REQUEST", `The output folder ${root} does not exist.`);
    const files = [], dirs = [];
    let bytes = 0;
    const walk = (dir, relDir) => {
        for (const name of readdirSync(dir).sort()) {
            const abs = path.join(dir, name), rel = relDir ? `${relDir}/${name}` : name;
            if (isSensitive(abs))
                throw new WireError("BAD_REQUEST", `The output folder has a secret file that cannot be shared: ${rel}`);
            const info = lstatSync(abs);
            if (info.isSymbolicLink()) {
                let real;
                try {
                    real = realpathSync(abs);
                }
                catch {
                    throw new WireError("BAD_REQUEST", `The output folder has a broken link: ${rel}`);
                }
                if (!isInside(real, resolvedRoot))
                    throw new WireError("BAD_REQUEST", `The output folder has a link that leads outside it: ${rel} → ${real}`);
                const target = statSync(real);
                if (target.isDirectory())
                    throw new WireError("BAD_REQUEST", `The output folder has a link to a folder, which is not supported: ${rel}`);
                if (!target.isFile())
                    throw new WireError("BAD_REQUEST", `The output folder has a link that is not a regular file: ${rel}`);
                bytes += target.size;
                if (bytes > MAX_OUTPUT_BYTES)
                    throw new WireError("BAD_REQUEST", "The output folder is larger than 50 MiB. Leave out large or generated files.");
                files.push({ rel, abs: real, size: target.size });
            }
            else if (info.isDirectory()) {
                dirs.push(rel);
                walk(abs, rel);
            }
            else if (info.isFile()) {
                bytes += info.size;
                if (bytes > MAX_OUTPUT_BYTES)
                    throw new WireError("BAD_REQUEST", "The output folder is larger than 50 MiB. Leave out large or generated files.");
                files.push({ rel, abs, size: info.size });
            }
            else
                throw new WireError("BAD_REQUEST", `The output folder has something that is not a regular file: ${rel}`);
        }
        if (files.length > 5000)
            throw new WireError("BAD_REQUEST", "The output folder has more than 5000 files. Leave out generated bulk files.");
    };
    walk(resolvedRoot, "");
    if (!files.length)
        throw new WireError("BAD_REQUEST", `The output folder ${root} is empty. Put at least one file in it before calling submit_work.`);
    const hash = createHash("sha256");
    for (const dir of [...dirs].sort())
        hash.update(`D ${dir}\n`);
    for (const file of [...files].sort((a, b) => a.rel.localeCompare(b.rel))) {
        hash.update(`F ${file.rel} ${file.size}\n`);
        hash.update(readFileSync(file.abs));
    }
    return { version: `files:${hash.digest("hex")}`, files: files.sort((a, b) => a.rel.localeCompare(b.rel)), dirs: dirs.sort() };
}
function snapshotFolder(source, dest, version) {
    const inspected = inspectOutputFolder(source);
    if (inspected.version !== version)
        throw new WireError("BAD_REQUEST", "The output folder changed while it was being submitted. Try submit_work again.");
    if (existsSync(dest)) {
        try {
            if (inspectOutputFolder(dest).version === version)
                return { version, path: dest };
        }
        catch { }
        // A partial or wrong folder must never be trusted under a good hash.
        forceRemove(dest);
    }
    const temp = `${dest}.tmp-${process.pid}-${Date.now()}`;
    try {
        mkdirSync(temp, { recursive: true, mode: 0o700 });
        for (const dir of inspected.dirs)
            mkdirSync(path.join(temp, dir), { recursive: true, mode: 0o755 });
        for (const file of inspected.files) {
            const target = path.join(temp, file.rel);
            mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
            copyFileSync(file.abs, target);
            chmodSync(target, 0o444);
        }
        for (const dir of [...inspected.dirs].sort((a, b) => b.length - a.length))
            chmodSync(path.join(temp, dir), 0o555);
        chmodSync(temp, 0o555);
        if (inspectOutputFolder(temp).version !== version)
            throw new WireError("BAD_REQUEST", "The submitted copy did not match the content hash. Try submit_work again.");
        mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        renameSync(temp, dest);
    }
    catch (error) {
        forceRemove(temp);
        throw error;
    }
    return { version, path: dest };
}
function copyFolderReadonly(source, dest) {
    forceRemove(dest);
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    const walk = (from, to) => {
        for (const name of readdirSync(from).sort()) {
            const src = path.join(from, name), dst = path.join(to, name);
            const info = lstatSync(src);
            const real = info.isSymbolicLink() ? realpathSync(src) : src;
            const target = statSync(real);
            if (target.isDirectory()) {
                mkdirSync(dst, { recursive: true, mode: 0o755 });
                walk(real, dst);
            }
            else {
                copyFileSync(real, dst);
                chmodSync(dst, 0o444);
            }
        }
    };
    walk(source, dest);
    const lock = (dir) => { for (const entry of readdirSync(dir, { withFileTypes: true }))
        if (entry.isDirectory())
            lock(path.join(dir, entry.name)); chmodSync(dir, 0o555); };
    lock(dest);
}
function reviewFolderPath(projectDir, orderId, phaseIndex, position) {
    return path.join(projectDir, "deliver", "reviewers", orderId, `p${phaseIndex}-${position}`);
}
export class DeliveryManager {
    core;
    router;
    runner;
    worktrees;
    checks;
    mergeChain = Promise.resolve();
    outside = () => undefined;
    defaultModel = () => null;
    constructor(core, router, runner, worktrees) {
        this.core = core;
        this.router = router;
        this.runner = runner;
        this.worktrees = worktrees;
        this.checks = new CheckRunner(core, worktrees);
    }
    get store() { return this.core.store; }
    get paths() { return this.core.paths; }
    fail(id, error) { this.core.log.write(`delivery ${id}: ${error?.stack ?? String(error)}`); }
    // Rows and paths ------------------------------------------------------------------------------------------------------------
    find(id) {
        const match = /^d0*(\d+)$/i.exec(String(id ?? "").trim());
        const row = match && this.store.get("SELECT * FROM work_orders WHERE id = ?", "D" + match[1].padStart(2, "0"));
        if (!row)
            throw new WireError("NOT_FOUND", `No delivery ${String(id)} in this project`);
        return row;
    }
    orders() { return this.store.all("SELECT * FROM work_orders ORDER BY created_at DESC, id DESC"); }
    activeOrOne(id) {
        if (id !== undefined && String(id).trim() !== "")
            return this.find(id);
        const active = this.orders().filter((o) => !TERMINAL.includes(o.status));
        if (active.length === 1)
            return active[0];
        if (!active.length) {
            const latest = this.orders()[0];
            if (latest)
                return latest;
            throw new WireError("NOT_FOUND", "There are no deliveries in this project");
        }
        throw new WireError("BAD_REQUEST", `Several deliveries are active (${active.map((o) => o.id).join(", ")}). Name one, for example /project deliver ${active[0].id}.`);
    }
    workflow(order) { return JSON.parse(order.workflow_json); }
    phases(order) { return this.workflow(order).phases; }
    members(orderId) {
        return this.store.all("SELECT * FROM work_order_members WHERE work_order_id=? ORDER BY phase_index, CASE role WHEN 'implementer' THEN 0 ELSE 1 END, position", orderId);
    }
    membersForPhase(orderId, phaseIndex, role) {
        return this.members(orderId).filter((m) => m.phase_index === phaseIndex && (!role || m.role === role));
    }
    implementerForPhase(orderId, phaseIndex) { return this.membersForPhase(orderId, phaseIndex, "implementer")[0]; }
    reviewersForPhase(orderId, phaseIndex) { return this.membersForPhase(orderId, phaseIndex, "reviewer"); }
    roundRow(orderId, phaseIndex, number) {
        return this.store.get("SELECT * FROM work_order_rounds WHERE work_order_id=? AND phase_index=? AND number=?", orderId, phaseIndex, number);
    }
    latestRoundRow(orderId, phaseIndex) {
        return this.store.get("SELECT * FROM work_order_rounds WHERE work_order_id=? AND phase_index=? ORDER BY number DESC LIMIT 1", orderId, phaseIndex);
    }
    reviewsFor(orderId, phaseIndex, round) {
        return this.store.all("SELECT * FROM work_order_reviews WHERE work_order_id=? AND phase_index=? AND round=? ORDER BY thread_id", orderId, phaseIndex, round);
    }
    checkInfo(order, phaseIndex, round) {
        const row = this.roundRow(order.id, phaseIndex, round) ?? this.latestRoundRow(order.id, phaseIndex);
        if (!row?.check_json)
            return null;
        try {
            return JSON.parse(row.check_json);
        }
        catch {
            return null;
        }
    }
    outputWorkDir(order, phaseIndex) { return path.join(this.paths.dir, "deliver", "phase-work", order.id, `p${phaseIndex}`); }
    snapshotDir(order, phaseIndex, version) { return path.join(this.paths.dir, "deliver", "outputs", order.id, `p${phaseIndex}`, safe(version)); }
    inputSnapshotDir(orderId, version) { return path.join(this.paths.dir, "deliver", "outputs", orderId, "input", safe(version)); }
    reviewerFolder(order, member) {
        return member.worktree_path || reviewFolderPath(this.paths.dir, order.id, member.phase_index, member.position);
    }
    checkFolder(order, phaseIndex, round, attempt) { return path.join(this.paths.dir, "deliver", "checks", `${order.id}-p${phaseIndex}-r${round}-${attempt}`); }
    artifactsDir() { return path.join(this.paths.dir, "deliver", "artifacts"); }
    orderCost(orderId) {
        return Number(this.store.get(`SELECT COALESCE(SUM(r.cost_usd),0) AS c FROM runs r JOIN work_order_members m ON m.thread_id=r.thread_id
      WHERE m.work_order_id=?`, orderId)?.c ?? 0);
    }
    /** Pauses a delivery whose estimated cost reached maxCostUsd and asks the user whether to continue. Running turns are not interrupted. */
    pauseForCostIfNeeded(orderId) {
        const order = this.find(orderId);
        const workflow = this.workflow(order);
        const limit = typeof workflow.maxCostUsd === "number" ? workflow.maxCostUsd : null;
        if (limit === null)
            return false;
        if (order.status === "paused")
            return order.waiting_action === "cost";
        if (["done", "stopped", "failed", "waiting_user"].includes(order.status))
            return false;
        if (Number(order.cost_ack) === 1)
            return false;
        const spent = this.orderCost(orderId);
        if (spent < limit)
            return false;
        let paused = false;
        this.store.tx(() => {
            const latest = this.find(orderId);
            if (Number(latest.cost_ack) === 1 || ["done", "stopped", "failed", "waiting_user", "paused"].includes(latest.status))
                return;
            const status = latest.status;
            const reason = `Estimated cost $${spent.toFixed(4)} reached the limit $${limit.toFixed(2)} (an estimate at list price). Paused for you.`;
            this.setStatus(latest.id, "paused", reason, { resumeStatus: status, waitingAction: "cost" });
            const members = this.members(latest.id);
            const primary = members.find((m) => m.role === "implementer" && m.phase_index === latest.phase_index) ?? members.find((m) => m.role === "implementer") ?? members[0];
            if (primary && !this.store.get("SELECT id FROM decisions WHERE work_order_id=? AND status='pending' LIMIT 1", latest.id)) {
                this.router.insertDecision({
                    threadId: primary.thread_id, runId: null, source: "work_order", kind: "question", workOrderId: latest.id,
                    question: `${latest.id} reached its cost limit: about $${spent.toFixed(4)} of $${limit.toFixed(2)} spent (an estimate at list price). Running turns were allowed to finish. Continue or stop?`,
                    options: [{ id: "continue", label: "Continue" }, { id: "stop", label: "Stop" }], freeform: true,
                });
            }
            this.store.emit("work_order_updated", null, { id: latest.id, costLimit: true });
            paused = true;
        });
        return paused;
    }
    mergeInfo(order) { return mergeStateOf(order); }
    saveMerge(orderId, state) {
        this.store.run("UPDATE work_orders SET merge_json=?, updated_at=? WHERE id=?", state ? JSON.stringify(state) : null, Date.now(), orderId);
        this.store.emit("work_order_updated", null, { id: orderId, merge: state?.state ?? null });
    }
    say(order, text) {
        const members = this.members(order.id);
        const primary = members.find((m) => m.role === "implementer" && m.phase_index === this.phases(order).length - 2) ?? members[0];
        if (primary)
            this.runner.postUpdate(primary.thread_id, null, { text, notifyProjectChat: true, artifactIds: [] });
    }
    runsDir(orderId) { return path.join(this.paths.dir, "deliver", "runs", orderId); }
    innerPath(repo, root) {
        if (!repo)
            return "";
        const rel = path.relative(repo, root);
        return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : "";
    }
    phaseDisplay(phase) {
        return {
            name: phase.name, description: phase.description, type: phase.type, output: phase.output, check: phase.check,
            reviewers: phase.type === "review" ? phase.reviewers : undefined, rounds: phase.type === "review" ? phase.rounds : undefined,
            model: phase.type === "work" ? phase.model : phase.reviewerConfigs[0]?.model ?? phase.model,
            models: phase.type === "review" ? phase.reviewerConfigs.map((c) => c.model).filter((m) => !!m) : undefined,
            thinkingLevel: phase.type === "work" ? phase.thinkingLevel : phase.reviewerConfigs[0]?.thinkingLevel ?? phase.thinkingLevel,
            askBeforeNext: phase.askBeforeNext || undefined, instructions: phase.instructions,
        };
    }
    view(row) {
        const workflow = this.workflow(row);
        const phases = workflow.phases;
        const phaseIndex = Math.max(0, Math.min(Number(row.phase_index), Math.max(0, phases.length - 1)));
        const phase = phases[phaseIndex];
        const members = this.members(row.id);
        const reviewIndex = this.currentReviewPhaseIndex(row, phases);
        const reviewPhase = reviewIndex >= 0 ? phases[reviewIndex] : null;
        const round = Number(row.round) || (row.status === "reviewing" || row.status === "fixing" ? 1 : 0);
        const reviews = reviewIndex >= 0 && round ? this.reviewsFor(row.id, reviewIndex, round) : [];
        const findings = reviews.flatMap((r) => { try {
            return JSON.parse(r.findings_json);
        }
        catch {
            return [];
        } });
        const workPhaseIndex = this.currentWorkPhaseIndex(row, phases);
        const workMember = workPhaseIndex >= 0 ? this.implementerForPhase(row.id, workPhaseIndex) : undefined;
        const workRound = row.status === "checking" ? round + 1 : Math.max(1, round);
        const version = workPhaseIndex >= 0 ? (this.roundRow(row.id, workPhaseIndex, workRound) ?? this.latestRoundRow(row.id, workPhaseIndex))?.version ?? null
            : reviewIndex >= 0 ? this.roundRow(row.id, reviewIndex, round)?.version ?? null : null;
        const check = workPhaseIndex >= 0 ? this.checkInfo(row, workPhaseIndex, workRound) : null;
        const branches = members.map((m) => m.branch).filter((b) => !!b);
        const input = row.input_json ? JSON.parse(row.input_json) : null;
        const merge = mergeStateOf(row);
        const workflowAutoMerge = workflow.autoMerge === true && workflow.autoMergeApproved === true;
        const workflowMaxCost = typeof workflow.maxCostUsd === "number" ? workflow.maxCostUsd : null;
        return {
            id: row.id, title: row.title, workflowName: workflow.name, workflowDescription: workflow.description,
            phases: phases.map((p) => this.phaseDisplay(p)), source: row.source, brief: row.brief, briefVersion: row.brief_version,
            phaseIndex, phaseName: phase?.name ?? "", status: row.status, statusReason: row.status_reason ?? null,
            round: Number(row.round) || 0, roundsLimit: reviewPhase?.rounds ?? 0,
            input: input ? (input.kind === "files" ? input.path : input.commit) : null,
            branch: workMember?.branch ?? branches[0] ?? null, branches, targetBranch: row.target_branch ?? null, worktreePath: workMember?.worktree_path ?? null,
            version, checkStatus: check?.status ?? null, checkSummary: check?.note ?? (check?.flaky ? "Check passed on a rerun (flaky)" : null),
            implementerThreadIds: members.filter((m) => m.role === "implementer").map((m) => m.thread_id),
            reviewerThreadIds: members.filter((m) => m.role === "reviewer").map((m) => m.thread_id),
            reviewsIn: reviews.length, reviewsTotal: reviewPhase ? reviewPhase.reviewers : 0, blockingFindings: findings.filter((f) => f.blocking !== false).length,
            costUsd: this.orderCost(row.id), maxCostUsd: workflowMaxCost, autoMerge: workflowAutoMerge,
            mergeState: merge?.state ?? null, mergeMessage: merge?.message ?? null,
            createdAt: row.created_at, updatedAt: row.updated_at, endedAt: row.ended_at ?? null,
        };
    }
    currentReviewPhaseIndex(row, phases) {
        const current = Number(row.phase_index) || 0;
        if (phases[current]?.type === "review")
            return current;
        if (phases[current + 1]?.type === "review" && (row.status === "fixing" || row.status === "waiting_user"))
            return current + 1;
        return -1;
    }
    currentWorkPhaseIndex(row, phases) {
        const current = Number(row.phase_index) || 0;
        if (phases[current]?.type === "work")
            return current;
        if (phases[current]?.type === "review" && current > 0 && phases[current - 1]?.type === "work")
            return current - 1;
        return -1;
    }
    views() { return this.orders().map((o) => this.view(o)); }
    catalog() { return catalog(this.paths); }
    status(id) {
        const order = this.activeOrOne(id);
        const workflow = this.workflow(order);
        return {
            order: this.view(order), workflow: { name: workflow.name, description: workflow.description, source: workflow.source },
            members: this.members(order.id).map((m) => ({ threadId: m.thread_id, role: m.role, phaseIndex: m.phase_index, phaseName: workflow.phases[m.phase_index]?.name ?? "", position: m.position, model: m.model, thinkingLevel: m.thinking_level, branch: m.branch, worktreePath: m.worktree_path, outputDir: m.output_dir })),
            rounds: this.store.all("SELECT * FROM work_order_rounds WHERE work_order_id=? ORDER BY phase_index, number", order.id).map((r) => ({ phaseIndex: r.phase_index, number: r.number, version: r.version, kind: r.kind, summary: r.summary ?? null, testResults: r.test_results ?? null, knownGaps: r.known_gaps ?? null, check: r.check_json ? JSON.parse(r.check_json) : null, createdAt: r.created_at })),
            reviews: this.store.all("SELECT * FROM work_order_reviews WHERE work_order_id=? ORDER BY phase_index, round, thread_id", order.id).map((r) => ({ phaseIndex: r.phase_index, round: r.round, threadId: r.thread_id, version: r.version, briefVersion: r.brief_version, verdict: r.verdict, findings: JSON.parse(r.findings_json), createdAt: r.created_at })),
            answers: this.store.all("SELECT * FROM work_order_answers WHERE work_order_id=? ORDER BY created_at", order.id),
            decisions: this.store.all("SELECT * FROM decisions WHERE work_order_id=? ORDER BY created_at", order.id).map((d) => ({ id: d.id, status: d.status, outcome: d.outcome, answer: d.answer_json ? JSON.parse(d.answer_json) : null, question: d.question })),
        };
    }
    activeOrderForThread(threadId) {
        return this.store.get(`SELECT w.* FROM work_order_members m JOIN work_orders w ON w.id=m.work_order_id
      WHERE m.thread_id=? AND w.status NOT IN ('done','stopped','failed') ORDER BY w.created_at DESC LIMIT 1`, threadId);
    }
    isMember(threadId) { return !!this.store.get("SELECT 1 AS x FROM work_order_members WHERE thread_id=? LIMIT 1", threadId); }
    roleOf(threadId) {
        const member = this.store.get("SELECT * FROM work_order_members WHERE thread_id=? ORDER BY work_order_id DESC LIMIT 1", threadId);
        return member ? { orderId: member.work_order_id, role: member.role, member } : undefined;
    }
    memberFolder(threadId) {
        const found = this.roleOf(threadId);
        if (!found)
            return null;
        const order = this.store.get("SELECT * FROM work_orders WHERE id=?", found.orderId);
        if (!order)
            return null;
        if (found.role === "reviewer")
            return this.reviewerFolder(order, found.member);
        return found.member.worktree_path ?? found.member.output_dir ?? this.store.projectRow().workspace_root;
    }
    workerContext(threadId) {
        const found = this.roleOf(threadId);
        if (!found)
            return null;
        const order = this.store.get("SELECT * FROM work_orders WHERE id=?", found.orderId);
        if (!order)
            return null;
        const workflow = this.workflow(order);
        const phase = workflow.phases[found.member.phase_index];
        if (!phase)
            return null;
        const config = found.role === "reviewer" ? phase.reviewerConfigs?.[Math.max(0, found.member.position - 1)] : null;
        const isCommitWork = found.role === "implementer" && phase.output === "commit";
        return {
            id: order.id, title: order.title, workflowName: workflow.name, role: found.role, status: order.status, round: order.round,
            phaseIndex: found.member.phase_index, phaseName: phase.name, phaseDescription: phase.description, phaseType: phase.type,
            phaseInstructions: phase.instructions, output: phase.type === "work" ? phase.output : null,
            outputDir: phase.type === "work" && phase.output === "files" ? found.member.output_dir : null,
            branch: isCommitWork ? found.member.branch : null, worktreePath: found.member.worktree_path ?? null,
            repo: order.repo ?? null, focus: config?.focus ?? null, brief: order.brief, briefVersion: order.brief_version,
        };
    }
    async workerEnv(threadId) {
        const folder = this.memberFolder(threadId);
        return folder && existsSync(folder) ? authorIfMissing(folder) : {};
    }
    // Preview and creation -----------------------------------------------------------------------------------------------------
    resolutionFingerprint(resolved, overrides, project, b = {}) {
        const threadId = typeof b.threadId === "string" && b.threadId.trim() ? b.threadId.trim() : null;
        let threadBrief = "";
        if (threadId) {
            try {
                threadBrief = String(this.store.requireThread(threadId).brief ?? "").trim();
            }
            catch { }
        }
        const cited = Array.isArray(b.citedMessageIds) ? b.citedMessageIds : Array.isArray(b.userMessageIds) ? b.userMessageIds : b.userMessageId ? [b.userMessageId] : [];
        const payload = {
            workflow: snapshotWorkflow(resolved), display: resolved.display, needsApproval: resolved.needsApproval, overrides,
            defaultModel: project.default_model ?? this.defaultModel(project.workspace_root), defaultThinking: project.default_thinking,
            request: {
                brief: typeof b.brief === "string" && b.brief.trim() ? b.brief.trim() : threadBrief,
                input: typeof b.input === "string" ? b.input.trim() : "",
                title: typeof b.title === "string" ? b.title.trim() : "",
                threadId: threadId ?? "",
                cited: (Array.isArray(cited) ? cited : []).map((id) => String(id)),
                assumptions: typeof b.assumptions === "string" ? b.assumptions : "",
            },
        };
        return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    }
    preview(b) {
        const loaded = this.requireWorkflow(typeof b.workflow === "string" && b.workflow.trim() ? b.workflow.trim() : "build");
        const project = this.store.projectRow();
        const overrides = this.overridesOf(b);
        let resolved;
        try {
            resolved = resolveDeliveryWorkflow(loaded, overrides, project.default_model ?? this.defaultModel(project.workspace_root), project.default_thinking);
        }
        catch (error) {
            throw new WireError("BAD_REQUEST", error.message);
        }
        this.checkOutside(resolved, project);
        const fingerprint = this.resolutionFingerprint(resolved, overrides, project, b);
        // A preview only pins the exact request; it is never approval. The card's key press is recorded by confirmStartCard.
        if (resolved.needsApproval)
            this.store.setState(`start_preview:${fingerprint}`, JSON.stringify({ at: Date.now(), autoMerge: resolved.autoMerge }));
        return {
            workflow: { name: resolved.name, description: resolved.description, source: resolved.source },
            phases: resolved.display, needsApproval: resolved.needsApproval, confirmSeconds: 15,
            needsGit: resolved.phases.some((p) => p.type === "work" && p.output === "commit"),
            autoMerge: resolved.autoMerge, maxCostUsd: resolved.maxCostUsd,
            mergeNote: (() => { const plan = mergePlan(resolved.phases); return plan.canMerge ? null : plan.reason; })(),
            fingerprint,
        };
    }
    /** Records the user's own start-card key press for one exact preview; called by the extension only after the card is approved. */
    confirmStartCard(b) {
        const fingerprint = typeof b.fingerprint === "string" ? b.fingerprint.trim() : "";
        if (!fingerprint)
            throw new WireError("BAD_REQUEST", "fingerprint is required");
        let preview = null;
        try {
            preview = JSON.parse(this.store.state(`start_preview:${fingerprint}`) ?? "null");
        }
        catch {
            preview = null;
        }
        if (!preview)
            throw new WireError("BAD_REQUEST", "Show the start card for this exact request before approving it. Nothing was approved.");
        this.store.setState(`start_card_approved:${fingerprint}`, JSON.stringify({ at: Date.now(), autoMerge: preview.autoMerge === true }));
        return { approved: true };
    }
    requireWorkflow(name) {
        const map = loadWorkflows(this.paths);
        const found = map.get(name);
        if (!found)
            throw new WireError("BAD_REQUEST", `No workflow "${name}". Available: ${[...map.values()].map((w) => w.name).sort().join(", ")}`);
        if (found.errors.length)
            throw new WireError("BAD_REQUEST", found.errors.join("\n"));
        return found;
    }
    overridesOf(b) {
        const out = {};
        if (typeof b.workflow === "string")
            out.workflow = b.workflow;
        if (b.model !== undefined)
            out.model = this.str(b.model, "model");
        if (b.thinkingLevel !== undefined)
            out.thinkingLevel = this.str(b.thinkingLevel, "thinkingLevel");
        if (b.reviewers !== undefined)
            out.reviewers = b.reviewers;
        if (b.rounds !== undefined)
            out.rounds = Number(b.rounds);
        if (typeof b.also === "string")
            out.also = b.also;
        if (typeof b.focus === "string")
            out.focus = b.focus;
        if (b.autoMerge !== undefined) {
            if (typeof b.autoMerge !== "boolean")
                throw new WireError("BAD_REQUEST", "autoMerge must be true or false");
            out.autoMerge = b.autoMerge;
        }
        if (b.maxCostUsd !== undefined) {
            if (typeof b.maxCostUsd !== "number" || !Number.isFinite(b.maxCostUsd) || b.maxCostUsd <= 0 || b.maxCostUsd > 1_000_000)
                throw new WireError("BAD_REQUEST", "maxCostUsd must be a positive number");
            out.maxCostUsd = b.maxCostUsd;
        }
        // Provenance is never taken from model-supplied input: a coordinator/tool override is always coordinator-chosen and needs the user's approval.
        out.overrideSource = "coordinator";
        if (b.phaseOverrides !== undefined) {
            if (!Array.isArray(b.phaseOverrides))
                throw new WireError("BAD_REQUEST", "phaseOverrides must be a list");
            out.phaseOverrides = b.phaseOverrides.map((raw) => {
                if (!raw || typeof raw !== "object" || Array.isArray(raw))
                    throw new WireError("BAD_REQUEST", "Each phase override must be an object");
                const { source: _source, ...rest } = raw;
                return { ...rest, source: "coordinator" };
            });
        }
        return out;
    }
    str(value, field) {
        if (typeof value !== "string" || !value.trim())
            throw new WireError("BAD_REQUEST", `${field} must be text`);
        return value.trim();
    }
    checkOutside(resolved, project) {
        const defaultModel = project.default_model ?? this.defaultModel(project.workspace_root);
        const known = parseModelCatalog(this.store.state("model_catalog")).map((m) => m.model);
        const check = (model, where, backup = false) => {
            if (!model)
                return;
            const outside = this.outside(model);
            if (outside)
                throw new WireError("BAD_REQUEST", `${outside.provider} (${outside.model}) is an outside agent and cannot be an implementer, reviewer or backup model in a delivery. Choose a model with project tools.`);
            modelName(model);
            if (known.length && !known.includes(model))
                throw new WireError("BAD_REQUEST", `Model ${model} ${backup ? `as a backup ${where}` : `for phase "${where}"`} is not available in this Pi. Pick one from Available models or change the workflow.`);
        };
        for (const phase of resolved.phases) {
            const models = phase.type === "work"
                ? [phase.model ?? defaultModel]
                : phase.reviewerConfigs.map((c) => c.model ?? phase.model ?? defaultModel);
            for (const model of models)
                check(model, phase.name);
            for (const backup of phase.backups ?? [])
                check(backup, `phase "${phase.name}"`, true);
            for (const config of phase.reviewerConfigs)
                for (const backup of config.backups ?? [])
                    check(backup, `phase "${phase.name}"`, true);
        }
    }
    async precheckDelivery(b) {
        const loaded = this.requireWorkflow(typeof b.workflow === "string" && b.workflow.trim() ? b.workflow.trim() : "build");
        const project = this.store.projectRow();
        const overrides = this.overridesOf(b);
        let resolved;
        try {
            resolved = resolveDeliveryWorkflow(loaded, overrides, project.default_model ?? this.defaultModel(project.workspace_root), project.default_thinking);
        }
        catch (error) {
            throw new WireError("BAD_REQUEST", error.message);
        }
        this.checkOutside(resolved, project);
        const fingerprint = this.resolutionFingerprint(resolved, overrides, project, b);
        if (typeof b.previewFingerprint === "string" && b.previewFingerprint !== fingerprint)
            throw new WireError("BAD_REQUEST", "The workflow, brief or settings changed after the start card was shown. Nothing was started; show a fresh card and get the user's approval again.");
        if (resolved.autoMerge) {
            if (typeof b.previewFingerprint !== "string" || b.previewFingerprint !== fingerprint)
                throw new WireError("BAD_REQUEST", "Auto-merge needs the user's own approval on the start card for this exact request. Nothing was started; show the card and get the user's approval.");
            let approved = null;
            try {
                approved = JSON.parse(this.store.state(`start_card_approved:${fingerprint}`) ?? "null");
            }
            catch {
                approved = null;
            }
            if (!approved || approved.autoMerge !== true)
                throw new WireError("BAD_REQUEST", "Auto-merge was not approved by the user's key press on the start card. Nothing was started; show the card and get the user's own approval again.");
        }
        const phases = resolved.phases;
        const first = phases[0];
        let input;
        if (first.type === "review") {
            const raw = typeof b.input === "string" ? b.input.trim() : "";
            if (!raw)
                throw new WireError("BAD_REQUEST", `Workflow "${loaded.name}" starts with a review phase, so give an input: a folder path or a commit to review.`);
            const candidate = path.resolve(project.workspace_root, raw);
            if (existsSync(candidate) && statSync(candidate).isDirectory()) {
                // A review-only input is read by the supervisor and copied into project data, so it must be inside the project's allowed folders and never a secret.
                const safeDir = checkedPath(raw, project.workspace_root, allowedRoots(this.store));
                let inspected;
                try {
                    inspected = inspectOutputFolder(safeDir);
                }
                catch (error) {
                    throw new WireError("BAD_REQUEST", error.message);
                }
                input = { kind: "files", source: realOrSelf(safeDir), version: inspected.version };
            }
            else {
                const repo = await this.inspectRepoForDelivery(project);
                if (repo) {
                    try {
                        const commit = await this.worktrees.runGit(() => resolveCommit(repo.repo, raw));
                        input = { kind: "commit", commit, version: commit };
                    }
                    catch {
                        throw new WireError("BAD_REQUEST", `input "${raw}" is neither a folder nor a commit in ${repo.repo}`);
                    }
                }
                else
                    throw new WireError("BAD_REQUEST", `input "${raw}" is not a folder, and ${project.workspace_root} is not a Git repository with a commit.`);
            }
        }
        else if (typeof b.input === "string" && b.input.trim()) {
            throw new WireError("BAD_REQUEST", "input is only for a workflow that starts with a review phase");
        }
        const needsGit = phases.some((p) => p.type === "work" && p.output === "commit") || input?.kind === "commit";
        let git;
        if (needsGit) {
            const repo = await this.inspectRepoForDelivery(project);
            if (!repo)
                throw new WireError("NEEDS_GIT", `${project.workspace_root} needs a Git repository with a commit for this workflow's commit output.`);
            git = repo;
        }
        return { workflow: loaded, resolved, overrides, git, input };
    }
    async inspectRepoForDelivery(project) {
        try {
            const { inspectRepo } = await import("../git/worktrees.js");
            const repo = await inspectRepo(project.workspace_root);
            return repo.state === "ready" ? { repo: repo.root, head: repo.head, branch: repo.branch } : null;
        }
        catch {
            return null;
        }
    }
    create(b, pre) {
        const project = this.store.projectRow();
        const threadSource = b.threadId ? this.store.requireThread(b.threadId) : undefined;
        let brief = typeof b.brief === "string" ? b.brief.trim() : "";
        if (!brief && threadSource)
            brief = String(threadSource.brief).trim();
        if (!brief)
            throw new WireError("BAD_REQUEST", "brief is required");
        if (brief.length > 20_000)
            throw new WireError("BAD_REQUEST", "brief is longer than 20000 characters");
        let title = typeof b.title === "string" && b.title.trim() ? b.title.trim() : titleFrom(brief);
        if (title.length < 3)
            title = titleFrom(brief);
        if (title.length > 80)
            title = title.slice(0, 80);
        const citedRaw = Array.isArray(b.citedMessageIds) ? b.citedMessageIds : Array.isArray(b.userMessageIds) ? b.userMessageIds : [];
        let cited = [...new Set(citedRaw.map((id) => this.router.message(id).id))];
        if (!cited.length && threadSource) {
            const task = this.store.get("SELECT cited_message_ids_json FROM deliveries WHERE thread_id=? AND origin='task' ORDER BY created_at LIMIT 1", threadSource.id);
            if (task)
                cited = JSON.parse(task.cited_message_ids_json);
        }
        if (!cited.length)
            throw new WireError("BAD_REQUEST", "Cite at least one user message that asks for this delivery");
        for (const id of cited)
            if (this.router.message(id).author !== "user")
                throw new WireError("BAD_REQUEST", `${id} was not written by the user, so it cannot be the source of a delivery`);
        const id = this.store.nextId("D");
        const now = Date.now();
        let inputJson = null;
        if (pre.input) {
            if (pre.input.kind === "files") {
                const dest = this.inputSnapshotDir(id, pre.input.version);
                snapshotFolder(pre.input.source, dest, pre.input.version);
                inputJson = { kind: "files", version: pre.input.version, path: dest, source: pre.input.source };
            }
            else
                inputJson = { kind: "commit", version: pre.input.commit, commit: pre.input.commit };
        }
        const phases = pre.resolved.phases;
        const first = phases[0];
        const status = first.type === "review" ? "reviewing" : "working";
        const round = first.type === "review" ? 1 : 0;
        let snapshot = snapshotWorkflow(pre.resolved);
        if (snapshot.autoMerge) {
            const expected = this.resolutionFingerprint(pre.resolved, pre.overrides, project, b);
            const key = `start_card_approved:${expected}`;
            const row = this.store.get("SELECT value FROM project_state WHERE key=?", key);
            let record = null;
            try {
                record = row ? JSON.parse(row.value) : null;
            }
            catch {
                record = null;
            }
            if (!record || record.autoMerge !== true || b.previewFingerprint !== expected)
                throw new WireError("BAD_REQUEST", "The start card approval for auto-merge is missing or changed. Nothing was started; show a fresh card and get the user's own approval again.");
            if (!this.store.run("DELETE FROM project_state WHERE key=?", key))
                throw new WireError("BAD_REQUEST", "The start card approval for auto-merge was already used. Nothing was started; show a fresh card and get the user's own approval again.");
            snapshot = { ...snapshot, autoMergeApproved: true };
        }
        this.store.run(`INSERT INTO work_orders (id,project_id,title,workflow_name,workflow_json,source,brief,brief_version,cited_message_ids_json,overrides_json,
      phase_index,status,status_reason,resume_status,waiting_action,round,input_json,repo,target_branch,base_commit,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,1,?,?,0,?,'Starting',NULL,NULL,?,?,?,?,?,?,?)`, id, this.store.projectId, title, pre.workflow.name, JSON.stringify(snapshot), threadSource ? `thread:${threadSource.id}` : "chat", brief, JSON.stringify(cited), JSON.stringify(pre.overrides), status, round, inputJson ? JSON.stringify(inputJson) : null, pre.git?.repo ?? null, pre.git?.branch ?? null, pre.git?.head ?? null, now, now);
        if (first.type === "review" && inputJson) {
            this.store.run("INSERT INTO work_order_rounds (work_order_id,phase_index,number,version,kind,check_json,created_at) VALUES (?,?,?,?,?,?,?)", id, 0, 1, inputJson.version, inputJson.kind, JSON.stringify({ status: "none", note: "Input supplied by the user." }), now);
        }
        const inner = this.innerPath(pre.git?.repo ?? null, project.workspace_root);
        const addThread = (phaseIndex, phase, role, position, model, thinking, focus, modelPinned = false) => {
            const threadId = this.store.nextId("T");
            const suffix = role === "reviewer" ? (phase.reviewers > 1 ? ` · review ${position}` : " · review") : "";
            const threadTitle = `${id} · ${phase.name}${suffix}`.slice(0, 80);
            let cwd, worktreePath = null, outputDir = null;
            if (role === "implementer" && phase.output === "commit") {
                worktreePath = path.join(this.paths.dir, "worktrees", `${id}-p${phaseIndex}-implementer`);
                cwd = path.join(worktreePath, inner);
            }
            else if (role === "implementer") {
                outputDir = this.outputWorkDir({ id }, phaseIndex);
                cwd = project.workspace_root;
            }
            else {
                worktreePath = reviewFolderPath(this.paths.dir, id, phaseIndex, position);
                const subjectIsCommit = phaseIndex > 0 ? phases[phaseIndex - 1]?.output === "commit" : pre.input?.kind === "commit";
                cwd = subjectIsCommit && pre.git ? path.join(worktreePath, inner) : worktreePath;
            }
            this.store.run(`INSERT INTO threads (id,project_id,title,brief,state,cwd,session_file,model,model_reason,thinking_level,last_activity_at,created_at)
        VALUES (?,?,?,?,'idle',?,?,?,?,?,?,?)`, threadId, this.store.projectId, threadTitle, brief, cwd, path.join(this.paths.sessions, `${threadId}.jsonl`), model, `Delivery ${id}: ${phase.name}`, thinking, now, now);
            this.store.run(`INSERT INTO work_order_members (work_order_id,thread_id,role,phase_index,position,focus,model,thinking_level,branch,worktree_path,output_dir,model_pinned)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, threadId, role, phaseIndex, position, focus, model, thinking, null, worktreePath, outputDir, modelPinned ? 1 : 0);
            this.store.emit("thread_created", threadId, { title: threadTitle, dependsOn: [], delivery: id, role, phaseIndex });
            return threadId;
        };
        for (const [phaseIndex, phase] of phases.entries()) {
            if (phase.type === "work") {
                const thinking = phase.thinkingLevel ?? project.default_thinking;
                const pinned = phase.origins?.model === "coordinator" || phase.origins?.model === "user";
                addThread(phaseIndex, phase, "implementer", 0, phase.model ?? null, thinking, null, pinned);
            }
            else {
                for (let i = 0; i < phase.reviewers; i++) {
                    const config = phase.reviewerConfigs[i] ?? { model: null, thinkingLevel: null, focus: null };
                    const thinking = config.thinkingLevel ?? phase.thinkingLevel ?? project.default_thinking;
                    const origin = phase.origins?.reviewerModels?.[i] ?? "default";
                    addThread(phaseIndex, phase, "reviewer", i + 1, config.model ?? phase.model ?? null, thinking, config.focus ?? null, origin === "coordinator" || origin === "user");
                }
            }
        }
        this.store.emit("work_order_updated", null, { id, title, workflow: pre.workflow.name, status });
        this.store.after(() => { void this.start(id).catch((error) => this.fail(id, error)); });
        return { workOrderId: id, title, workflow: pre.workflow.name, phases: phases.map((p) => p.name), status };
    }
    async start(orderId) {
        this.writeWorkflowCopy(this.find(orderId));
        await this.advance(orderId);
    }
    writeWorkflowCopy(order) {
        const workflow = this.workflow(order);
        const dir = path.join(this.runsDir(order.id), "workflow");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        for (const [index, phase] of workflow.phases.entries()) {
            const name = phase.instructionsFile ? `${index + 1}-${safe(path.basename(phase.instructionsFile))}` : `phase-${index + 1}-${safe(phase.name)}.md`;
            writeFileSync(path.join(dir, name), phase.instructions, { mode: 0o600 });
        }
        writeFileSync(path.join(dir, "workflow.json"), JSON.stringify({ name: workflow.name, description: workflow.description, source: workflow.source,
            autoMerge: workflow.autoMerge === true, maxCostUsd: workflow.maxCostUsd ?? null,
            phases: workflow.phases.map((p, i) => ({ ...p, instructionsFile: p.instructionsFile ? `${i + 1}-${safe(path.basename(p.instructionsFile))}` : `phase-${i + 1}-${safe(p.name)}.md` })) }, null, 2), { mode: 0o600 });
    }
    // State helpers -------------------------------------------------------------------------------------------------------------
    setStatus(orderId, status, reason, extra = {}) {
        const order = this.find(orderId);
        const phaseIndex = extra.phaseIndex ?? order.phase_index;
        const round = extra.round ?? order.round;
        const resumeStatus = extra.resumeStatus === undefined ? order.resume_status : extra.resumeStatus;
        const waitingAction = extra.waitingAction === undefined ? order.waiting_action : extra.waitingAction;
        const ended = extra.ended === undefined ? (status === "done" || status === "stopped" || status === "failed" ? Date.now() : null) : extra.ended;
        this.store.run("UPDATE work_orders SET status=?, status_reason=?, phase_index=?, round=?, resume_status=?, waiting_action=?, ended_at=?, updated_at=? WHERE id=?", status, reason, phaseIndex, round, resumeStatus, waitingAction, ended, Date.now(), orderId);
        this.store.emit("work_order_updated", null, { id: orderId, status, reason, phaseIndex });
    }
    attention(order, reason, kind = "delivery") {
        const members = this.members(order.id);
        const primary = members.find((m) => m.phase_index === order.phase_index) ?? members[0];
        this.store.emit("work_order_attention", primary?.thread_id ?? null, { id: order.id, title: order.title, reason, status: order.status, kind, threadId: primary?.thread_id ?? null });
    }
    inputsBefore(order, beforePhaseIndex) {
        const phases = this.phases(order);
        const inputs = [];
        for (let i = 0; i < beforePhaseIndex; i++) {
            const phase = phases[i];
            if (phase.type === "work") {
                const row = this.latestRoundRow(order.id, i);
                if (row)
                    inputs.push({ name: phase.name, kind: row.kind, value: row.kind === "files" ? this.snapshotDir(order, i, row.version) : row.version, phase: phase.name });
            }
            else {
                const summary = this.reviewSummaryFile(order, i);
                if (summary)
                    inputs.push({ name: phase.name, kind: "files", value: summary, phase: phase.name });
            }
        }
        return inputs;
    }
    reviewSummaryFile(order, phaseIndex) {
        const rows = this.store.all("SELECT * FROM work_order_reviews WHERE work_order_id=? AND phase_index=? ORDER BY round, thread_id", order.id, phaseIndex);
        if (!rows.length)
            return null;
        const dir = path.join(this.runsDir(order.id), "phases");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, `p${phaseIndex}-reviews.md`);
        const lines = [`# ${order.id} · ${this.phases(order)[phaseIndex].name}`, ""];
        for (const r of rows) {
            lines.push(`## Round ${r.round} · ${r.thread_id} · ${r.verdict}`, "");
            for (const f of JSON.parse(r.findings_json))
                lines.push(`- ${f.id} [${f.blocking ? "blocking" : "optional"}] ${f.what}`);
            lines.push("");
        }
        writeFileSync(file, lines.join("\n"), { mode: 0o600 });
        return file;
    }
    phaseMember(order, phaseIndex, role) {
        return role === "implementer" ? this.implementerForPhase(order.id, phaseIndex) : this.reviewersForPhase(order.id, phaseIndex)[0];
    }
    // Advancing ------------------------------------------------------------------------------------------------------------------
    async resume() {
        for (const order of this.orders()) {
            if (order.status === "checking") {
                const row = this.roundRow(order.id, order.phase_index, this.checkRoundNumber(order));
                const check = row?.check_json ? JSON.parse(row.check_json) : null;
                if (check?.pid)
                    await this.checks.killOrphan(check.pid, check.pid_started_at);
            }
        }
        for (const order of this.orders())
            if (ACTIVE.includes(order.status))
                void this.advance(order.id).catch((error) => this.fail(order.id, error));
        for (const order of this.orders()) {
            const merge = this.mergeInfo(order);
            if (merge && ["pending", "merging"].includes(merge.state) && order.status === "done")
                this.scheduleMerge(order.id);
            else if (merge?.state === "merged" && merge.commit && order.status === "done")
                void this.cleanupAfterMerge(order, merge.commit).then((note) => { if (note)
                    this.say(this.find(order.id), note); }).catch(() => { });
        }
    }
    async advance(orderId) {
        const order = this.find(orderId);
        if (order.status === "working" || order.status === "fixing")
            return this.advanceWorkPhase(order);
        if (order.status === "checking")
            return this.advanceChecking(order);
        if (order.status === "reviewing")
            return this.advanceReviewing(order);
    }
    async ensureWorkResources(order, member) {
        const phase = this.phases(order)[member.phase_index];
        const project = this.store.projectRow();
        const inner = this.innerPath(order.repo ?? null, project.workspace_root);
        if (phase.output === "commit") {
            let branch = member.branch;
            let folder = member.worktree_path;
            if (!folder) {
                folder = path.join(this.paths.dir, "worktrees", `${order.id}-p${member.phase_index}-implementer`);
                this.store.tx(() => this.store.run("UPDATE work_order_members SET worktree_path=? WHERE work_order_id=? AND thread_id=?", folder, order.id, member.thread_id));
                member.worktree_path = folder;
            }
            if (!branch) {
                const slug = String(order.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
                branch = await this.worktrees.runGit(() => freeBranch(order.repo, `deliver/${order.id.toLowerCase()}-p${member.phase_index}${slug ? `-${slug}` : ""}`));
                this.store.tx(() => this.store.run("UPDATE work_order_members SET branch=? WHERE work_order_id=? AND thread_id=?", branch, order.id, member.thread_id));
                member.branch = branch;
            }
            let copiedEntries = [];
            const created = await this.worktrees.runGit(async () => {
                const fresh = await ensureBranchWorktree(order.repo, folder, branch, order.base_commit ?? undefined);
                if (fresh)
                    copiedEntries = (await copyIgnored(order.repo, folder)).copied;
                return fresh;
            });
            if (created) {
                const files = {}, dirs = [];
                for (const rawEntry of copiedEntries) {
                    const entry = rawEntry.replace(/ \(\d+ listed files?\)$/, "");
                    if (entry.endsWith("/")) {
                        dirs.push(entry);
                        continue;
                    }
                    const abs = path.join(folder, entry);
                    if (existsSync(abs))
                        try {
                            files[entry] = createHash("sha256").update(readFileSync(abs)).digest("hex");
                        }
                        catch { }
                }
                this.store.tx(() => this.store.setState(`delivery_copied:${order.id}:${member.thread_id}`, JSON.stringify({ files, dirs })));
            }
            this.store.tx(() => this.store.run("UPDATE threads SET cwd=?, rev=rev+1 WHERE id=?", path.join(folder, inner), member.thread_id));
            return { outputWhere: created ? `${folder} on branch ${branch}` : `branch ${branch} in ${folder}`, branch };
        }
        const outputDir = member.output_dir || this.outputWorkDir(order, member.phase_index);
        mkdirSync(outputDir, { recursive: true, mode: 0o700 });
        if (!member.output_dir)
            this.store.tx(() => this.store.run("UPDATE work_order_members SET output_dir=? WHERE work_order_id=? AND thread_id=?", outputDir, order.id, member.thread_id));
        this.store.tx(() => this.store.run("UPDATE threads SET cwd=?, rev=rev+1 WHERE id=?", project.workspace_root, member.thread_id));
        return { outputWhere: outputDir, branch: null };
    }
    workLocation(order, member) {
        const phase = this.phases(order)[member.phase_index];
        if (phase.output === "files")
            return `Put the result here: ${member.output_dir ?? this.outputWorkDir(order, member.phase_index)}`;
        return `Commit on branch ${member.branch} in ${member.worktree_path}`;
    }
    async advanceWorkPhase(order) {
        const phaseIndex = order.phase_index;
        const phase = this.phases(order)[phaseIndex];
        if (!phase || phase.type !== "work")
            return;
        const member = this.implementerForPhase(order.id, phaseIndex);
        if (!member)
            return;
        const resources = await this.ensureWorkResources(order, member);
        const latest = this.find(order.id);
        if (latest.status !== order.status || latest.phase_index !== phaseIndex)
            return;
        const thread = this.store.threadRow(member.thread_id);
        if (!thread)
            return;
        if (this.pauseForCostIfNeeded(order.id))
            return;
        const pending = this.store.get("SELECT id FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted') LIMIT 1", member.thread_id);
        if (pending) {
            if (["interrupted", "failed", "stopped", "idle"].includes(thread.state))
                this.store.tx(() => this.store.setThreadState(member.thread_id, "queued"));
            return;
        }
        if (thread.state === "running" || thread.state === "stopping")
            return;
        const prior = this.store.get("SELECT 1 AS x FROM deliveries WHERE thread_id=? LIMIT 1", member.thread_id);
        const inputs = this.inputsBefore(latest, phaseIndex);
        const payload = prior
            ? formatDeliveryMessage({ delivery: "{{delivery}}", kind: "continue",
                text: `Continue phase "${phase.name}" of ${latest.id} with brief version ${latest.brief_version}. Anything from an earlier brief version no longer counts.\n${phase.output === "files" ? `Put the result here: ${resources.outputWhere}` : `Commit on branch ${resources.branch} in ${member.worktree_path}`}` + `\n${inputs.map((i) => `Input from "${i.name}": ${i.kind} ${i.value}`).join("\n")}\nCall submit_work once when ready; do not call resolve_self.` })
            : formatPhaseTask({ delivery: "{{delivery}}", orderId: latest.id, phaseIndex, phaseName: phase.name, phaseDescription: phase.description,
                output: phase.output, outputWhere: resources.outputWhere, branch: resources.branch, inputs, instructions: phase.instructions });
        this.store.tx(() => {
            this.store.run("UPDATE work_order_members SET reminders=0, retries=0 WHERE work_order_id=? AND thread_id=?", latest.id, member.thread_id);
            this.router.createDelivery({
                threadId: member.thread_id, origin: "system", payload, reason: `${prior ? "phase continue" : "phase task"} ${latest.id} p${phaseIndex}`,
                wakeFrom: "user",
            });
            this.store.emit("work_order_updated", null, { id: latest.id, phase: phaseIndex });
        });
    }
    checkRoundNumber(order) {
        return this.mergeInfo(order)?.state === "reconfirm" ? Number(order.round) : Number(order.round) + 1;
    }
    async advanceChecking(order) {
        const roundNumber = this.checkRoundNumber(order);
        const row = this.roundRow(order.id, order.phase_index, roundNumber);
        if (!row)
            return;
        const check = row.check_json ? JSON.parse(row.check_json) : null;
        const current = check && check.version === row.version && check.kind === row.kind;
        if (current && ["passed", "failed", "none", "setup_failed"].includes(check.status)) {
            this.store.tx(() => {
                const latest = this.find(order.id);
                if (latest.status !== "checking" || latest.phase_index !== order.phase_index || this.checkRoundNumber(latest) !== roundNumber)
                    return;
                this.applyCheckResult(latest, order.phase_index, roundNumber, check);
            });
            return;
        }
        if (current && check.status === "running" && check.label && this.checks.isRunning(check.label))
            return;
        await this.runCheck(order.id, order.phase_index, roundNumber);
    }
    async runCheck(orderId, phaseIndex, roundNumber) {
        const order = this.find(orderId);
        const phase = this.phases(order)[phaseIndex];
        const row = this.roundRow(orderId, phaseIndex, roundNumber);
        if (!row)
            return;
        const runVersion = row.version, runKind = row.kind;
        const runId = randomUUID();
        const label = `${order.id}-p${phaseIndex}-r${roundNumber}-${runId.slice(0, 8)}`;
        const previous = row.check_json ? JSON.parse(row.check_json) : {};
        if (previous.pid)
            await this.checks.killOrphan(previous.pid, previous.pid_started_at);
        const folder = this.checkFolder(order, phaseIndex, roundNumber, runId.slice(0, 8));
        const sourceDir = runKind === "files" ? this.snapshotDir(order, phaseIndex, runVersion) : undefined;
        if (runKind === "files" && !existsSync(sourceDir))
            throw new WireError("BAD_REQUEST", `The submitted output folder for ${order.id} is missing`);
        let started = false;
        this.store.tx(() => {
            const cur = this.roundRow(orderId, phaseIndex, roundNumber);
            // A superseded submission/round must not be overwritten or checked.
            if (!cur || cur.version !== runVersion || cur.kind !== runKind)
                return;
            started = true;
            this.store.run("UPDATE work_order_rounds SET check_json=? WHERE work_order_id=? AND phase_index=? AND number=?", JSON.stringify({ status: "running", version: runVersion, kind: runKind, runId, label, attempts: 0, command: phase.check ? [phase.check] : [] }), orderId, phaseIndex, roundNumber);
            this.store.emit("work_order_updated", null, { id: orderId, checking: runVersion });
        });
        if (!started)
            return;
        const logBase = path.join(this.paths.dir, "deliver", "checks", label);
        const result = await this.checks.run({
            label, kind: runKind, repo: order.repo ?? undefined, commit: runKind === "commit" ? runVersion : undefined,
            sourceDir, folder, command: phase.check,
            onRunning: (info) => this.store.tx(() => {
                const cur = this.roundRow(orderId, phaseIndex, roundNumber);
                if (!cur || cur.version !== runVersion || cur.kind !== runKind)
                    return;
                const base = cur.check_json ? JSON.parse(cur.check_json) : {};
                if (base.runId !== runId)
                    return;
                this.store.run("UPDATE work_order_rounds SET check_json=? WHERE work_order_id=? AND phase_index=? AND number=?", JSON.stringify({ ...base, status: "running", version: runVersion, kind: runKind, runId, label, pid: info.pid, pid_started_at: info.pid_started_at, logPath: info.logPath, attempt: info.attempt }), orderId, phaseIndex, roundNumber);
            }),
        }, logBase).catch((error) => ({ status: "setup_failed", command: phase.check ? [phase.check] : [], attempts: 1, flaky: false, note: `Could not run the check: ${error.message}`, tail: "", logPath: null }));
        const saved = { ...result, version: runVersion, kind: runKind, runId, tail: clip(result.tail ?? "", 4000) };
        this.store.tx(() => {
            const cur = this.roundRow(orderId, phaseIndex, roundNumber);
            // Only this exact attempt on this exact version may record or apply a result.
            if (!cur || cur.version !== runVersion || cur.kind !== runKind)
                return;
            const base = cur.check_json ? JSON.parse(cur.check_json) : {};
            if (base.runId !== runId)
                return;
            this.store.run("UPDATE work_order_rounds SET check_json=? WHERE work_order_id=? AND phase_index=? AND number=?", JSON.stringify(saved), orderId, phaseIndex, roundNumber);
            const latest = this.find(orderId);
            if (latest.status !== "checking" || latest.phase_index !== phaseIndex || this.checkRoundNumber(latest) !== roundNumber)
                return;
            this.applyCheckResult(latest, phaseIndex, roundNumber, saved);
        });
        await this.checks.cleanup({ kind: runKind, repo: order.repo ?? undefined, folder }).catch(() => { });
    }
    applyCheckResult(order, workPhaseIndex, roundNumber, result) {
        const phases = this.phases(order);
        const phase = phases[workPhaseIndex];
        const nextIndex = workPhaseIndex + 1;
        const next = phases[nextIndex];
        const reconfirming = this.mergeInfo(order)?.state === "reconfirm";
        if (result.status === "stopped")
            return;
        if (result.status === "setup_failed") {
            const reason = result.note ?? "The check could not run.";
            this.setStatus(order.id, "waiting_user", reason, { waitingAction: "check_setup", phaseIndex: workPhaseIndex });
            this.attention(this.find(order.id), `${order.id}: ${reason}`, "check");
            return;
        }
        const passed = result.status === "passed" || result.status === "none";
        if (passed) {
            if (next?.type === "review" || next) {
                if (this.pauseForCostIfNeeded(order.id))
                    return;
            }
            if (next?.type === "review") {
                this.store.run("UPDATE work_orders SET round=? WHERE id=?", roundNumber, order.id);
                const latest = this.find(order.id);
                if (phase.askBeforeNext && !reconfirming) {
                    this.waitContinue(latest, workPhaseIndex, `before "${next.name}"`, roundNumber);
                    return;
                }
                this.setStatus(latest.id, "reviewing", `Phase "${next.name}": reviewing ${result.version.slice(0, 24)}`, { phaseIndex: nextIndex, round: roundNumber, waitingAction: null });
                this.store.after(() => { void this.dispatchReviews(latest.id, nextIndex, roundNumber).catch((error) => this.fail(latest.id, error)); });
                return;
            }
            if (phase.askBeforeNext && !reconfirming) {
                this.store.run("UPDATE work_orders SET round=? WHERE id=?", roundNumber, order.id);
                this.waitContinue(this.find(order.id), workPhaseIndex, next ? `before "${next.name}"` : "before finishing", roundNumber);
                return;
            }
            this.advanceAfterCompletedPhase(this.find(order.id), workPhaseIndex);
            return;
        }
        const fixing = roundNumber > 1;
        this.setStatus(order.id, fixing ? "fixing" : "working", `Check failed on ${result.version.slice(0, 24)}`, { phaseIndex: workPhaseIndex, waitingAction: null });
        const member = this.implementerForPhase(order.id, workPhaseIndex);
        if (member) {
            this.store.run("UPDATE work_order_members SET reminders=0 WHERE work_order_id=? AND thread_id=?", order.id, member.thread_id);
            const payload = formatCheckFailure({
                delivery: "{{delivery}}", orderId: order.id, phaseIndex: workPhaseIndex, phaseName: phase.name, version: result.version, kind: result.kind,
                attempts: result.attempts, commands: result.command, logPath: result.logPath, tail: clip(result.tail ?? "", 3000),
                outputWhere: result.kind === "files" ? (member.output_dir ?? this.outputWorkDir(order, workPhaseIndex)) : `branch ${member.branch ?? "(planned)"} in ${member.worktree_path}`,
            });
            this.router.createDelivery({ threadId: member.thread_id, origin: "system", payload, reason: `check failed ${order.id} p${workPhaseIndex} r${roundNumber}`, wakeFrom: "user" });
        }
        this.store.emit("work_order_updated", null, { id: order.id, checkFailed: result.version });
    }
    waitContinue(order, completedPhaseIndex, beforeText, roundNumber) {
        const phase = this.phases(order)[completedPhaseIndex];
        const extraRound = roundNumber ?? order.round;
        this.setStatus(order.id, "waiting_user", `Waiting for the user ${beforeText} after "${phase.name}".`, {
            phaseIndex: completedPhaseIndex, round: extraRound, waitingAction: "continue",
        });
        const pending = this.store.get("SELECT id FROM decisions WHERE work_order_id=? AND status='pending'", order.id);
        if (!pending) {
            const primary = this.phaseMember(order, completedPhaseIndex, "implementer") ?? this.membersForPhase(order.id, completedPhaseIndex, "reviewer")[0] ?? this.members(order.id)[0];
            if (primary)
                this.router.insertDecision({
                    threadId: primary.thread_id, runId: null, source: "work_order", kind: "question", workOrderId: order.id,
                    question: `Continue after "${phase.name}" (${order.id})? The workflow waits for your answer before going on.`,
                    options: [{ id: "continue", label: "Continue" }, { id: "stop", label: "Stop" }], freeform: true,
                });
        }
        this.store.emit("work_order_updated", null, { id: order.id, waitingForUser: true });
    }
    advanceAfterCompletedPhase(order, completedPhaseIndex) {
        const phases = this.phases(order);
        const nextIndex = completedPhaseIndex + 1;
        if (nextIndex >= phases.length) {
            this.finalizeDone(order, "Completed all phases");
            return;
        }
        if (this.pauseForCostIfNeeded(order.id))
            return;
        const next = phases[nextIndex];
        if (next.type === "review") {
            if (order.round < 1)
                this.store.run("UPDATE work_orders SET round=1 WHERE id=?", order.id);
            const latest = this.find(order.id);
            this.setStatus(latest.id, "reviewing", `Phase "${next.name}": reviewing ${String(this.roundRow(latest.id, completedPhaseIndex, latest.round)?.version ?? "").slice(0, 24)}`, { phaseIndex: nextIndex, round: latest.round, waitingAction: null });
            this.store.after(() => { void this.dispatchReviews(latest.id, nextIndex, latest.round).catch((error) => this.fail(latest.id, error)); });
            return;
        }
        this.setStatus(order.id, "working", `Phase "${next.name}": working`, { phaseIndex: nextIndex, round: 0, waitingAction: null });
        this.store.after(() => { void this.advance(order.id).catch((error) => this.fail(order.id, error)); });
    }
    async advanceReviewing(order) {
        const phaseIndex = order.phase_index;
        const round = order.round;
        const reviewers = this.reviewersForPhase(order.id, phaseIndex);
        const reviews = this.reviewsFor(order.id, phaseIndex, round);
        if (reviews.length >= reviewers.length) {
            this.store.tx(() => this.processReviews(order.id, phaseIndex, round));
            return;
        }
        await this.dispatchReviews(order.id, phaseIndex, round);
    }
    subjectFor(order, reviewPhaseIndex, round) {
        if (reviewPhaseIndex === 0) {
            const row = this.roundRow(order.id, 0, round);
            if (!row)
                return null;
            const input = order.input_json ? JSON.parse(order.input_json) : null;
            return { kind: row.kind, version: row.version, sourceDir: row.kind === "files" ? (input?.path ?? this.inputSnapshotDir(order.id, row.version)) : null };
        }
        const workIndex = reviewPhaseIndex - 1;
        const row = this.roundRow(order.id, workIndex, round);
        if (!row)
            return null;
        return { kind: row.kind, version: row.version, sourceDir: row.kind === "files" ? this.snapshotDir(order, workIndex, row.version) : null };
    }
    async dispatchReviews(orderId, phaseIndex, round) {
        let order = this.find(orderId);
        if (order.status !== "reviewing" || order.phase_index !== phaseIndex || order.round !== round)
            return;
        if (this.pauseForCostIfNeeded(orderId))
            return;
        const phase = this.phases(order)[phaseIndex];
        const subject = this.subjectFor(order, phaseIndex, round);
        if (!subject)
            return;
        const reviewers = this.reviewersForPhase(orderId, phaseIndex);
        const existing = new Set(this.reviewsFor(orderId, phaseIndex, round).map((r) => r.thread_id));
        const missing = reviewers.filter((m) => !existing.has(m.thread_id));
        if (!missing.length) {
            this.store.tx(() => this.processReviews(orderId, phaseIndex, round));
            return;
        }
        const project = this.store.projectRow();
        const inner = this.innerPath(order.repo ?? null, project.workspace_root);
        const reviewPending = (threadId) => {
            const thread = this.store.threadRow(threadId);
            const busy = !!thread && ["running", "queued", "stopping"].includes(thread.state);
            const statuses = busy ? "'queued','accepted','applied'" : "'queued','accepted'";
            return this.store.get(`SELECT id FROM deliveries WHERE thread_id=? AND status IN (${statuses}) AND routing_reason LIKE ? LIMIT 1`, threadId, `review%${orderId} p${phaseIndex} R${round}`);
        };
        for (const member of missing) {
            const folder = this.reviewerFolder(order, member);
            const pending = reviewPending(member.thread_id);
            if (!(pending && existsSync(folder))) {
                if (subject.kind === "commit") {
                    await this.worktrees.runGit(async () => {
                        await addDetachedWorktree(order.repo, folder, subject.version);
                        await copyIgnored(order.repo, folder);
                    });
                    this.store.tx(() => this.store.run("UPDATE threads SET cwd=?, rev=rev+1 WHERE id=?", path.join(folder, inner), member.thread_id));
                }
                else {
                    copyFolderReadonly(subject.sourceDir, folder);
                    this.store.tx(() => this.store.run("UPDATE threads SET cwd=?, rev=rev+1 WHERE id=?", folder, member.thread_id));
                }
                this.store.tx(() => this.store.run("UPDATE work_order_members SET worktree_path=? WHERE work_order_id=? AND thread_id=?", folder, orderId, member.thread_id));
            }
        }
        this.store.tx(() => {
            order = this.find(orderId);
            if (order.status !== "reviewing" || order.phase_index !== phaseIndex || order.round !== round)
                return;
            const check = phaseIndex === 0 ? null : this.checkInfo(order, phaseIndex - 1, round);
            const checkText = check ? `${check.status}${check.flaky ? " (flaky, passed on rerun)" : ""}${check.note ? ` — ${clip(String(check.note), 160)}` : ""}` : null;
            for (const member of missing) {
                const pending = reviewPending(member.thread_id);
                if (pending) {
                    const thread = this.store.threadRow(member.thread_id);
                    if (thread && ["interrupted", "failed", "stopped", "idle"].includes(thread.state))
                        this.store.setThreadState(member.thread_id, "queued");
                    continue;
                }
                const thread = this.store.threadRow(member.thread_id);
                if (thread?.state === "resolved")
                    this.store.setThreadState(member.thread_id, "idle");
                const subjectRow = this.roundRow(orderId, phaseIndex === 0 ? 0 : phaseIndex - 1, round);
                const prior = this.store.get("SELECT id FROM deliveries WHERE thread_id=? AND origin='system' AND routing_reason LIKE ? AND created_at >= ? LIMIT 1", member.thread_id, `review ${orderId} p${phaseIndex} R${round}%`, Number(subjectRow?.created_at ?? 0));
                const config = phase.reviewerConfigs[Math.max(0, member.position - 1)];
                const payload = formatReviewRequest({
                    delivery: "{{delivery}}", orderId, phaseIndex, phaseName: phase.name, phaseDescription: phase.description, round,
                    version: subject.version, kind: subject.kind, where: this.reviewerFolder(order, member), briefVersion: order.brief_version,
                    focus: config?.focus ?? null, checks: checkText, inputs: this.inputsBefore(order, phaseIndex), instructions: phase.instructions, continuation: !!prior,
                });
                this.store.run("UPDATE work_order_members SET reminders=0 WHERE work_order_id=? AND thread_id=?", orderId, member.thread_id);
                this.router.createDelivery({ threadId: member.thread_id, origin: "system", payload, reason: `${prior ? "review continue" : "review"} ${orderId} p${phaseIndex} R${round}`, wakeFrom: "user" });
            }
            this.store.emit("work_order_updated", null, { id: orderId, round, reviewing: true });
        });
    }
    askOutOfRounds(order, phaseIndex, round) {
        const phase = this.phases(order)[phaseIndex];
        const workIndex = phaseIndex - 1;
        this.setStatus(order.id, "waiting_user", `Round ${round} of "${phase.name}" ended with blocking findings after ${phase.rounds} round(s).`, { waitingAction: "more_rounds" });
        const pending = this.store.get("SELECT id FROM decisions WHERE work_order_id=? AND status='pending'", order.id);
        if (!pending) {
            const primary = this.implementerForPhase(order.id, workIndex) ?? this.reviewersForPhase(order.id, phaseIndex)[0];
            if (primary)
                this.router.insertDecision({
                    threadId: primary.thread_id, runId: null, source: "work_order", kind: "question", workOrderId: order.id,
                    question: `${order.id} ran out of rounds (${phase.rounds}) in "${phase.name}". Round ${round} still has blocking findings. What next?`,
                    options: [
                        { id: "more", label: "Allow 2 more rounds", description: "The work thread fixes the findings and reviewers look again." },
                        { id: "pause", label: "Leave it open and pause", description: "Keep the result as it is. Resume later to continue." },
                        { id: "stop", label: "Stop the delivery", description: "Stop its threads and keep the outputs." },
                    ], freeform: true,
                });
        }
        this.store.emit("work_order_updated", null, { id: order.id, waitingForUser: true });
    }
    processReviews(orderId, phaseIndex, round) {
        const order = this.find(orderId);
        if (order.status === "paused")
            return;
        if (order.status !== "reviewing" || order.phase_index !== phaseIndex || order.round !== round)
            return;
        const phase = this.phases(order)[phaseIndex];
        const reviewers = this.reviewersForPhase(orderId, phaseIndex);
        const reviews = this.reviewsFor(orderId, phaseIndex, round);
        if (reviews.length < reviewers.length)
            return;
        const allApproved = reviews.every((r) => r.verdict === "approved" && r.brief_version === order.brief_version);
        const reconfirming = this.mergeInfo(order)?.state === "reconfirm";
        if (phaseIndex === 0) {
            // Review-first delivery: there is no work thread to send changes back to.
            if (!allApproved) {
                this.finalizeDone(order, "Review complete with findings");
                return;
            }
            if (phase.askBeforeNext) {
                const next = this.phases(order)[1];
                this.waitContinue(order, 0, next ? `before "${next.name}"` : "before finishing");
                return;
            }
            this.advanceAfterCompletedPhase(order, 0);
            return;
        }
        const workIndex = phaseIndex - 1;
        const workPhase = this.phases(order)[workIndex];
        if (allApproved) {
            if (phase.askBeforeNext && !reconfirming) {
                const next = this.phases(order)[phaseIndex + 1];
                this.waitContinue(order, phaseIndex, next ? `before "${next.name}"` : "before finishing");
                return;
            }
            this.advanceAfterCompletedPhase(order, phaseIndex);
            return;
        }
        if (order.round >= phase.rounds && !reconfirming) {
            this.askOutOfRounds(order, phaseIndex, round);
            return;
        }
        if (this.pauseForCostIfNeeded(orderId))
            return;
        this.setStatus(order.id, "fixing", `Reviews for round ${round} of "${phase.name}" need changes`, { phaseIndex: workIndex, waitingAction: null });
        const latest = this.find(order.id);
        const member = this.implementerForPhase(orderId, workIndex);
        if (member) {
            const payload = formatReviewsHandover({
                delivery: "{{delivery}}", orderId, phaseIndex, phaseName: phase.name, round, version: this.subjectFor(latest, phaseIndex, round)?.version ?? "",
                outputWhere: workPhase.output === "files" ? (member.output_dir ?? this.outputWorkDir(latest, workIndex)) : `branch ${member.branch} in ${member.worktree_path}`,
                branch: member.branch, inputs: this.inputsBefore(latest, workIndex), instructions: workPhase.instructions,
                reviews: reviews.map((r) => ({ threadId: r.thread_id, verdict: r.verdict, findings: JSON.parse(r.findings_json) })),
            });
            this.store.run("UPDATE work_order_members SET reminders=0, retries=0 WHERE work_order_id=? AND thread_id=?", orderId, member.thread_id);
            this.router.createDelivery({ threadId: member.thread_id, origin: "system", payload, reason: `reviews ${orderId} p${phaseIndex} R${round}`, wakeFrom: "user" });
        }
        this.store.emit("work_order_updated", null, { id: orderId, fixing: true });
    }
    // Submissions ----------------------------------------------------------------------------------------------------------------
    async precheckSubmitWork(threadId, b) {
        const found = this.roleOf(threadId);
        if (!found || found.role !== "implementer")
            throw new WireError("BAD_REQUEST", "Only a work phase's thread can call submit_work");
        const order = this.find(found.orderId);
        const member = found.member;
        const allowed = ((order.status === "working" || order.status === "fixing") && order.phase_index === member.phase_index)
            || (order.status === "paused" && (order.resume_status === "working" || order.resume_status === "fixing") && order.phase_index === member.phase_index);
        if (!allowed)
            throw new WireError("BAD_REQUEST", `${order.id} is ${order.status}; phase "${this.phases(order)[member.phase_index].name}" is not waiting for submit_work now.`);
        const phase = this.phases(order)[member.phase_index];
        let kind, version, commit, snapshotDir;
        if (phase.output === "commit") {
            const folder = member.worktree_path;
            if (!folder || !existsSync(folder))
                throw new WireError("BAD_REQUEST", `The worktree for phase "${phase.name}" is missing`);
            const status = await this.worktrees.runGit(() => worktreeStatus(folder));
            if (status.branch !== member.branch)
                throw new WireError("BAD_REQUEST", `The worktree is on ${status.branch ?? "a detached HEAD"}, not on branch ${member.branch}. Switch back before submitting.`);
            if (status.dirty.length)
                throw new WireError("BAD_REQUEST", `The worktree has uncommitted changes: ${status.dirty.slice(0, 8).join(", ")}${status.dirty.length > 8 ? ` and ${status.dirty.length - 8} more` : ""}. Commit them before calling submit_work.`);
            const wanted = typeof b.commit === "string" ? b.commit.trim() : "";
            if (!wanted)
                throw new WireError("BAD_REQUEST", "commit is required for a commit work phase");
            let resolved;
            try {
                resolved = await this.worktrees.runGit(() => resolveCommit(folder, wanted));
            }
            catch (error) {
                throw new WireError("BAD_REQUEST", `commit ${wanted} is not a commit in the worktree: ${error.message}`);
            }
            if (resolved !== status.head)
                throw new WireError("BAD_REQUEST", `commit ${resolved.slice(0, 12)} is not the current HEAD ${status.head.slice(0, 12)} of the worktree.`);
            kind = "commit";
            version = status.head;
            commit = status.head;
        }
        else {
            const outputDir = member.output_dir || this.outputWorkDir(order, member.phase_index);
            const inspected = inspectOutputFolder(outputDir);
            kind = "files";
            version = inspected.version;
            const dest = this.snapshotDir(order, member.phase_index, version);
            snapshotFolder(outputDir, dest, version);
            snapshotDir = dest;
        }
        const answers = [];
        if (b.answers !== undefined) {
            if (!Array.isArray(b.answers))
                throw new WireError("BAD_REQUEST", "answers must be a list");
            for (const raw of b.answers) {
                if (!raw || typeof raw !== "object")
                    throw new WireError("BAD_REQUEST", "Each answer needs finding, answer and optional detail");
                const finding = String(raw.finding ?? "").trim().toUpperCase();
                const answer = String(raw.answer ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
                if (!finding || !["fixed", "not_changed", "disagree"].includes(answer))
                    throw new WireError("BAD_REQUEST", `Answer for ${finding || "a finding"} must be fixed, not_changed or disagree`);
                const detail = raw.detail === undefined || raw.detail === null ? "" : String(raw.detail).trim().slice(0, 2000);
                if ((answer === "not_changed" || answer === "disagree") && !detail)
                    throw new WireError("BAD_REQUEST", `Answer ${answer} for ${finding} needs a detail saying why`);
                answers.push({ finding, answer, detail });
            }
        }
        if (order.status === "fixing" && member.phase_index + 1 < this.phases(order).length && this.phases(order)[member.phase_index + 1].type === "review") {
            const reviewIndex = member.phase_index + 1;
            const expected = this.reviewsFor(order.id, reviewIndex, order.round).flatMap((r) => JSON.parse(r.findings_json).map((f) => f.id));
            const given = new Set(answers.map((a) => a.finding));
            const missing = expected.filter((id) => !given.has(id));
            if (missing.length)
                throw new WireError("BAD_REQUEST", `Answer every finding from round ${order.round}: missing ${missing.join(", ")}`);
        }
        const note = (value, field) => {
            if (value === undefined || value === null)
                return null;
            if (typeof value !== "string")
                throw new WireError("BAD_REQUEST", `${field} must be text`);
            return value.trim().slice(0, 4000) || null;
        };
        return { orderId: order.id, phaseIndex: member.phase_index, briefVersion: Number(order.brief_version), round: Number(order.round), kind, version, commit, snapshotDir,
            summary: note(b.summary, "summary"), testResults: note(b.testResults, "testResults"), knownGaps: note(b.knownGaps, "knownGaps"), answers };
    }
    submitWork(threadId, b, facts) {
        const order = this.find(facts.orderId);
        const member = this.roleOf(threadId)?.member;
        const active = ["working", "fixing"].includes(order.status) || (order.status === "paused" && ["working", "fixing"].includes(String(order.resume_status)));
        // The precheck awaited Git; the brief, phase, round or status may have changed meanwhile. Nothing stale may be recorded.
        if (!member || member.phase_index !== facts.phaseIndex || order.phase_index !== facts.phaseIndex || Number(order.brief_version) !== facts.briefVersion || Number(order.round) !== facts.round || !active)
            throw new WireError("BAD_REQUEST", "The delivery changed while this submission was being checked (the brief or phase restarted). Nothing was submitted; continue with the current brief and call submit_work again.");
        const merge = this.mergeInfo(order);
        const reconfirming = merge?.state === "reconfirm" && facts.phaseIndex === (merge.workIndex ?? -1);
        const nextRound = reconfirming ? Number(order.round) : order.round + 1;
        const now = Date.now();
        if (reconfirming) {
            // Reviewers confirm the new commit in the same round; target movement never uses another round.
            this.store.run("DELETE FROM work_order_reviews WHERE work_order_id=? AND phase_index=? AND round=?", order.id, merge.reviewIndex ?? this.phases(order).length - 1, nextRound);
        }
        for (const answer of facts.answers) {
            this.store.run("INSERT OR REPLACE INTO work_order_answers (work_order_id,finding_id,answer,detail,version,created_at) VALUES (?,?,?,?,?,?)", order.id, answer.finding, answer.answer, answer.detail ?? null, facts.version, now);
        }
        this.store.run("INSERT OR REPLACE INTO work_order_rounds (work_order_id,phase_index,number,version,kind,summary,test_results,known_gaps,check_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)", order.id, facts.phaseIndex, nextRound, facts.version, facts.kind, facts.summary, facts.testResults, facts.knownGaps, JSON.stringify({ status: "pending", version: facts.version, kind: facts.kind }), now);
        this.store.run("UPDATE work_order_members SET reminders=0, retries=0 WHERE work_order_id=? AND thread_id=?", order.id, threadId);
        if (order.status === "paused") {
            this.setStatus(order.id, "paused", `Paused after submit_work on ${facts.version.slice(0, 24)}`, { phaseIndex: facts.phaseIndex, resumeStatus: "checking" });
        }
        else {
            this.setStatus(order.id, "checking", `Checking ${facts.version.slice(0, 24)} of "${this.phases(order)[facts.phaseIndex].name}"`, { phaseIndex: facts.phaseIndex, waitingAction: null });
            this.store.after(() => { void this.runCheck(order.id, facts.phaseIndex, nextRound).catch((error) => this.fail(order.id, error)); });
        }
        return { submitted: true, workOrderId: order.id, phaseIndex: facts.phaseIndex, version: facts.version, kind: facts.kind, round: order.round, nextRound, status: this.find(order.id).status };
    }
    async precheckSubmitReview(threadId, b) {
        const found = this.roleOf(threadId);
        if (!found || found.role !== "reviewer")
            throw new WireError("BAD_REQUEST", "Only a review phase's thread can call submit_review");
        const order = this.find(found.orderId);
        const member = found.member;
        const reviewing = (order.status === "reviewing" && order.phase_index === member.phase_index)
            || (order.status === "paused" && order.resume_status === "reviewing" && order.phase_index === member.phase_index);
        if (!reviewing)
            throw new WireError("BAD_REQUEST", `${order.id} is ${order.status}; phase "${this.phases(order)[member.phase_index].name}" is not accepting reviews now.`);
        const round = order.round;
        const subject = this.subjectFor(order, member.phase_index, round);
        if (!subject)
            throw new WireError("BAD_REQUEST", `${order.id} has no submitted version to review`);
        if (this.store.get("SELECT 1 AS x FROM work_order_reviews WHERE work_order_id=? AND phase_index=? AND round=? AND thread_id=?", order.id, member.phase_index, round, threadId))
            throw new WireError("BAD_REQUEST", `${threadId} already submitted a review for round ${round}. Only one verdict per round.`);
        const subjectRow = this.roundRow(order.id, member.phase_index === 0 ? 0 : member.phase_index - 1, round) ?? (member.phase_index === 0 ? this.latestRoundRow(order.id, 0) : null);
        const requested = this.store.get("SELECT 1 AS x FROM deliveries WHERE thread_id=? AND origin='system' AND status='applied' AND routing_reason LIKE ? AND created_at >= ?", threadId, `% ${order.id} p${member.phase_index} R${round}`, Number(subjectRow?.created_at ?? 0));
        if (!requested)
            throw new WireError("BAD_REQUEST", `The review request for ${order.id} round ${round} has not reached ${threadId} yet. Wait for the new request and review that version.`);
        let version = String(b.version ?? b.commit ?? "").trim();
        if (!version)
            throw new WireError("BAD_REQUEST", "version is required");
        if (version !== subject.version) {
            if (subject.kind === "commit" && version.length >= 7 && subject.version.startsWith(version))
                version = subject.version;
            else
                throw new WireError("BAD_REQUEST", `submit_review is for version ${subject.version.slice(0, 24)} (round ${round}), not ${version.slice(0, 24)}.`);
        }
        const verdict = String(b.verdict ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
        if (!["approved", "changes_needed"].includes(verdict))
            throw new WireError("BAD_REQUEST", "verdict must be approved or changes_needed");
        if (!Array.isArray(b.findings ?? []))
            throw new WireError("BAD_REQUEST", "findings must be a list");
        const blocking = (b.findings ?? []).filter((f) => f && f.blocking !== false).length;
        if (verdict === "approved" && blocking > 0)
            throw new WireError("BAD_REQUEST", "A review cannot be approved while it has blocking findings. Use changes_needed or mark them optional.");
        if (JSON.stringify({ verdict: b.verdict, findings: b.findings }).length > 60_000)
            throw new WireError("BAD_REQUEST", "The review is too long; keep findings concise.");
        return { orderId: order.id, phaseIndex: member.phase_index, briefVersion: Number(order.brief_version), round, version };
    }
    submitReview(threadId, b, facts) {
        const order = this.find(facts.orderId);
        const member = this.roleOf(threadId)?.member;
        const reviewing = order.status === "reviewing" || (order.status === "paused" && order.resume_status === "reviewing");
        const subject = this.subjectFor(order, facts.phaseIndex, facts.round);
        if (!member || member.phase_index !== facts.phaseIndex || order.phase_index !== facts.phaseIndex || Number(order.round) !== facts.round
            || Number(order.brief_version) !== facts.briefVersion || !reviewing || !subject || subject.version !== facts.version)
            throw new WireError("BAD_REQUEST", "The delivery changed while this review was being submitted. Nothing was recorded; review the current request again.");
        if (this.store.get("SELECT 1 AS x FROM work_order_reviews WHERE work_order_id=? AND phase_index=? AND round=? AND thread_id=?", order.id, facts.phaseIndex, facts.round, threadId))
            throw new WireError("BAD_REQUEST", `${threadId} already submitted a review for round ${facts.round}. Only one verdict per round.`);
        const reviewers = this.reviewersForPhase(order.id, facts.phaseIndex);
        const index = Math.max(0, reviewers.findIndex((r) => r.thread_id === threadId));
        const letter = String.fromCharCode(65 + index);
        const findings = (Array.isArray(b.findings) ? b.findings : []).map((raw, i) => ({
            id: `P${facts.phaseIndex + 1}R${facts.round}-${letter}${i + 1}`, blocking: raw.blocking !== false,
            title: raw.title ? String(raw.title).slice(0, 160) : undefined, what: String(raw.what ?? raw.description ?? "Finding").slice(0, 4000),
            steps: raw.steps ? String(raw.steps).slice(0, 4000) : undefined, expected: raw.expected ? String(raw.expected).slice(0, 2000) : undefined,
            where: raw.where ? String(raw.where).slice(0, 1000) : undefined, criterion: raw.criterion ? String(raw.criterion).slice(0, 1000) : undefined,
        }));
        const verdict = String(b.verdict).trim().toLowerCase().replace(/[\s-]+/g, "_");
        const now = Date.now();
        this.store.run(`INSERT INTO work_order_reviews (work_order_id,phase_index,round,thread_id,version,brief_version,verdict,findings_json,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, order.id, facts.phaseIndex, facts.round, threadId, facts.version, order.brief_version, verdict, JSON.stringify(findings), now);
        this.store.run("UPDATE work_order_members SET reminders=0, retries=0 WHERE work_order_id=? AND thread_id=?", order.id, threadId);
        this.saveReviewArtifact(order, facts.phaseIndex, facts.round, threadId, verdict, findings);
        this.processReviews(order.id, facts.phaseIndex, facts.round);
        this.store.emit("work_order_updated", null, { id: order.id, review: threadId, phaseIndex: facts.phaseIndex, round: facts.round });
        return { submitted: true, workOrderId: order.id, phaseIndex: facts.phaseIndex, round: facts.round, threadId, verdict, findings: findings.map((f) => f.id), reviewsIn: this.reviewsFor(order.id, facts.phaseIndex, facts.round).length, reviewsTotal: reviewers.length };
    }
    saveReviewArtifact(order, phaseIndex, round, threadId, verdict, findings) {
        const phase = this.phases(order)[phaseIndex];
        const dir = this.artifactsDir();
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, `${order.id}-p${phaseIndex}-r${round}-${threadId}.md`);
        const lines = [`# ${order.id} round ${round} review — ${phase.name} — ${threadId}`, "", `Version: ${this.subjectFor(order, phaseIndex, round)?.version ?? ""}`, `Brief version: ${order.brief_version}`, `Verdict: ${verdict}`, ""];
        for (const f of findings) {
            lines.push(`## ${f.id} · ${f.blocking ? "blocking" : "optional"}${f.title ? ` · ${f.title}` : ""}`, "", f.what);
            if (f.steps)
                lines.push("", `Steps: ${f.steps}`);
            if (f.expected)
                lines.push("", `Expected: ${f.expected}`);
            if (f.where)
                lines.push("", `Where: ${f.where}`);
            if (f.criterion)
                lines.push("", `Criterion: ${f.criterion}`);
            lines.push("");
        }
        if (!findings.length)
            lines.push("No findings.", "");
        writeFileSync(file, lines.join("\n"), { mode: 0o600 });
        stageArtifact(this.store, this.paths.objects, { file, title: `${order.id} ${phase.name} review · ${threadId}`, producer: "worker", threadId, pinned: false });
    }
    // Decisions ------------------------------------------------------------------------------------------------------------------
    /** Called by the Router with the option matched from the user's own words or key press; never from a coordinator's wording. */
    onDecision(decision, outcome, chosenId, chosenLabel) {
        if (!decision.work_order_id)
            return;
        const order = this.find(decision.work_order_id);
        if (chosenId === "ignore" || outcome === "ignored")
            return; // Ignoring grants nothing, stops nothing and leaves the question for the user to revisit.
        const info = this.mergeInfo(order);
        if (info?.state === "asked" && info.decisionId === decision.id) {
            if (chosenId === "leave") {
                this.store.tx(() => {
                    const latest = this.find(order.id);
                    if (this.mergeInfo(latest)?.decisionId !== decision.id)
                        return;
                    this.saveMerge(order.id, { ...info, state: "declined", message: `Left branch ${this.branchOf(order.id, info.workIndex ?? Math.max(0, this.phases(latest).length - 2))} as it is. Nothing was merged.` });
                });
                return;
            }
            if (chosenId === "merge") {
                this.requestMerge(order.id, { source: "question", decisionId: info.decisionId });
                return;
            }
            return;
        }
        const action = order.waiting_action;
        if (action === "cost") {
            if (order.status !== "paused" && order.status !== "waiting_user")
                return;
            this.store.tx(() => {
                const latest = this.find(order.id);
                if (latest.waiting_action !== "cost")
                    return;
                if (chosenId === "stop") {
                    this.stop(latest.id);
                    return;
                }
                if (chosenId !== "continue")
                    return;
                this.store.run("UPDATE work_orders SET cost_ack=1, waiting_action=NULL WHERE id=?", latest.id);
                const target = (latest.resume_status ?? (this.phases(latest)[latest.phase_index]?.type === "work" ? "working" : "reviewing"));
                this.setStatus(latest.id, target, "Continuing over the cost limit, as the user chose", { resumeStatus: null, waitingAction: null });
                this.store.after(() => { void this.advance(latest.id).catch((error) => this.fail(latest.id, error)); });
            });
            return;
        }
        if (order.status !== "waiting_user")
            return;
        this.store.tx(() => {
            const latest = this.find(order.id);
            if (latest.status !== "waiting_user")
                return;
            if (action === "continue") {
                if (chosenId === "continue") {
                    const completed = latest.phase_index;
                    this.store.run("UPDATE work_orders SET waiting_action=NULL WHERE id=?", latest.id);
                    this.advanceAfterCompletedPhase(this.find(latest.id), completed);
                }
                else if (chosenId === "stop")
                    this.stop(latest.id);
                return;
            }
            if (action === "more_rounds") {
                const phases = this.phases(latest);
                const reviewIndex = latest.phase_index;
                const workIndex = reviewIndex - 1;
                const phase = phases[reviewIndex];
                const reviews = this.reviewsFor(latest.id, reviewIndex, latest.round);
                const member = this.implementerForPhase(latest.id, workIndex);
                if (chosenId === "stop") {
                    this.stop(latest.id);
                    return;
                }
                if (chosenId === "more") {
                    const extended = phase.rounds + 2;
                    const originalRounds = phase.rounds_original ?? phase.rounds;
                    phases[reviewIndex] = { ...phase, rounds: extended, rounds_original: originalRounds };
                    const workflow = this.workflow(latest);
                    workflow.phases = phases;
                    this.store.run("UPDATE work_orders SET workflow_json=? WHERE id=?", JSON.stringify(workflow), latest.id);
                    this.setStatus(latest.id, "fixing", `The user allowed more rounds (${extended} total)`, { phaseIndex: workIndex, waitingAction: null });
                }
                else if (chosenId === "pause") {
                    this.setStatus(latest.id, "paused", `Paused after round ${latest.round}; resume to continue`, { phaseIndex: workIndex, resumeStatus: "fixing", waitingAction: null });
                }
                else
                    return;
                if (member && reviews.length) {
                    const latestOrder = this.find(latest.id);
                    const workPhase = phases[workIndex];
                    const payload = formatReviewsHandover({
                        delivery: "{{delivery}}", orderId: latest.id, phaseIndex: reviewIndex, phaseName: phase.name, round: latest.round, version: this.subjectFor(latestOrder, reviewIndex, latest.round)?.version ?? "",
                        outputWhere: workPhase.output === "files" ? (member.output_dir ?? this.outputWorkDir(latestOrder, workIndex)) : `branch ${member.branch} in ${member.worktree_path}`,
                        branch: member.branch, inputs: this.inputsBefore(latestOrder, workIndex), instructions: workPhase.instructions,
                        reviews: reviews.map((r) => ({ threadId: r.thread_id, verdict: r.verdict, findings: JSON.parse(r.findings_json) })),
                    });
                    this.store.run("UPDATE work_order_members SET reminders=0, retries=0 WHERE work_order_id=? AND thread_id=?", latest.id, member.thread_id);
                    this.router.createDelivery({ threadId: member.thread_id, origin: "system", payload, reason: `reviews ${latest.id} p${reviewIndex} R${latest.round}`, wakeFrom: "user" });
                }
                return;
            }
            if (action === "check_setup") {
                if (chosenId === "stop") {
                    this.stop(latest.id);
                    return;
                }
                this.setStatus(latest.id, "working", "Continuing after the check setup problem", { phaseIndex: latest.phase_index, waitingAction: null });
                const nextRound = latest.round + 1;
                this.store.after(() => { void this.runCheck(latest.id, latest.phase_index, nextRound).catch((error) => this.fail(latest.id, error)); });
                this.store.emit("work_order_updated", null, { id: latest.id });
            }
        });
    }
    // Brief updates and control --------------------------------------------------------------------------------------------------
    update(b) {
        const order = this.find(b.workOrderId);
        const action = String(b.action ?? "brief");
        const cited = Array.isArray(b.citedMessageIds) ? b.citedMessageIds : Array.isArray(b.userMessageIds) ? b.userMessageIds : b.userMessageId ? [b.userMessageId] : [];
        if (!cited.length)
            throw new WireError("BAD_REQUEST", "Cite the user message that asks for this change");
        for (const id of cited)
            if (this.router.message(id).author !== "user")
                throw new WireError("BAD_REQUEST", `${id} was not written by the user, so it cannot change a delivery`);
        if (action === "pause")
            return this.pause(order.id);
        if (action === "resume")
            return this.resumeOrder(order.id);
        if (action === "stop")
            return this.stop(order.id);
        if (action === "merge")
            return this.mergeWithWords(order.id, cited[0] ?? null);
        if (action !== "brief")
            throw new WireError("BAD_REQUEST", "action must be brief, pause, resume, stop or merge");
        const brief = typeof b.brief === "string" ? b.brief.trim() : "";
        if (!brief)
            throw new WireError("BAD_REQUEST", "brief is required to change the brief");
        if (brief.length > 20_000)
            throw new WireError("BAD_REQUEST", "brief is longer than 20000 characters");
        if (order.status === "stopped" || order.status === "failed")
            throw new WireError("BAD_REQUEST", `${order.id} is ${order.status}; a new brief cannot revive it. Start a new delivery.`);
        const mergingNow = this.mergeInfo(order);
        if (mergingNow?.state === "merging")
            throw new WireError("BAD_REQUEST", `${order.id} is merging into ${mergingNow.target ?? "the starting branch"} right now. Wait for the merge to finish before changing the brief.`);
        const version = Number(order.brief_version) + 1;
        return this.restartOrder(order, version, brief);
    }
    /**
     * One rule for a new brief version: the workflow restarts at its first phase and nothing from an older version counts.
     * Earlier reviews, check results, submissions and checkpoint/out-of-rounds answers are discarded, open questions are
     * cancelled, and the member threads, branches and outputs stay so the work is revised. A paused or waiting delivery
     * stays paused until the user resumes it.
     */
    restartOrder(original, version, brief) {
        const order = this.find(original.id);
        const members = this.members(order.id);
        const phases = this.phases(order);
        const first = phases[0];
        const target = first.type === "review" ? "reviewing" : "working";
        const hold = order.status === "paused" || order.status === "waiting_user";
        const status = hold ? "paused" : target;
        const resumeStatus = hold ? target : null;
        const now = Date.now();
        this.store.tx(() => {
            this.store.run("UPDATE work_orders SET brief=?, brief_version=?, updated_at=? WHERE id=?", brief, version, now, order.id);
            this.checks.stopPrefix(`${order.id}-`);
            for (const d of this.store.pendingDecisions())
                if (d.work_order_id === order.id)
                    this.router.cancelDecision(d.id);
            this.store.run("DELETE FROM work_order_reviews WHERE work_order_id=?", order.id);
            this.store.run("DELETE FROM work_order_answers WHERE work_order_id=?", order.id);
            this.store.run("DELETE FROM work_order_rounds WHERE work_order_id=?", order.id);
            this.store.run("UPDATE work_orders SET merge_json=NULL WHERE id=?", order.id);
            if (first.type === "review") {
                const input = order.input_json ? JSON.parse(order.input_json) : null;
                if (input)
                    this.store.run("INSERT INTO work_order_rounds (work_order_id,phase_index,number,version,kind,check_json,created_at) VALUES (?,?,?,?,?,?,?)", order.id, 0, 1, input.version, input.kind, JSON.stringify({ status: "none", note: "Input supplied by the user." }), now);
            }
            for (const m of members) {
                for (const d of this.store.all("SELECT id FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted')", m.thread_id)) {
                    this.store.run("UPDATE deliveries SET status='cancelled' WHERE id=?", d.id);
                    this.store.emit("delivery_failed", m.thread_id, { id: d.id, status: "cancelled" });
                }
                this.store.run("UPDATE work_order_members SET reminders=0, retries=0 WHERE work_order_id=? AND thread_id=?", order.id, m.thread_id);
                if (order.status === "done") {
                    const thread = this.store.threadRow(m.thread_id);
                    if (thread?.state === "resolved")
                        this.store.setThreadState(m.thread_id, "idle");
                }
            }
            const workflow = this.workflow(order);
            let changed = false;
            // Auto-merge consent belongs to the brief and start card that were approved; a new brief must ask fresh.
            if (workflow.autoMerge || workflow.autoMergeApproved) {
                workflow.autoMerge = false;
                workflow.autoMergeApproved = false;
                changed = true;
            }
            workflow.phases = workflow.phases.map((phase) => {
                const anyPhase = phase;
                if (anyPhase.rounds_original !== undefined) {
                    changed = true;
                    const next = { ...anyPhase, rounds: anyPhase.rounds_original };
                    delete next.rounds_original;
                    return next;
                }
                return phase;
            });
            if (changed)
                this.store.run("UPDATE work_orders SET workflow_json=? WHERE id=?", JSON.stringify(workflow), order.id);
            this.setStatus(order.id, status, `Brief updated to version ${version}; workflow restarts from "${first.name}"${hold ? " when you resume" : ""}`, {
                phaseIndex: 0, round: first.type === "review" ? 1 : 0, resumeStatus, waitingAction: null, ended: null,
            });
            this.store.emit("work_order_updated", null, { id: order.id, briefVersion: version, restart: 0 });
        });
        this.store.after(() => {
            void (async () => {
                for (const m of members)
                    if (this.runner.isBusy(m.thread_id))
                        await this.runner.stop(m.thread_id, "stopped").catch(() => { });
                const latest = this.find(order.id);
                if (latest.status === "paused")
                    return;
                await this.advance(order.id);
            })().catch((error) => this.fail(order.id, error));
        });
        return { workOrderId: order.id, briefVersion: version, status: this.find(order.id).status };
    }
    pause(orderId) {
        const order = this.activeOrOne(orderId);
        if (order.status === "paused")
            return this.view(order);
        if (!ACTIVE.includes(order.status))
            throw new WireError("BAD_REQUEST", `${order.id} is ${order.status}; there is nothing to pause.`);
        this.store.tx(() => this.setStatus(order.id, "paused", "Paused by the user", { resumeStatus: order.status }));
        return this.view(this.find(order.id));
    }
    resumeOrder(orderId) {
        const order = this.activeOrOne(orderId);
        if (order.status === "waiting_user" && order.waiting_action === "retry" && !this.store.get("SELECT 1 FROM decisions WHERE work_order_id=? AND status='pending'", order.id)) {
            const phase = this.phases(order)[order.phase_index];
            const target = phase.type === "work" ? "working" : "reviewing";
            this.store.tx(() => this.setStatus(order.id, target, "Resumed by the user", { waitingAction: null }));
            this.store.after(() => { void this.advance(order.id).catch((error) => this.fail(order.id, error)); });
            return this.view(this.find(order.id));
        }
        if (order.status === "waiting_user" && order.waiting_action === "check_setup" && !this.store.get("SELECT 1 FROM decisions WHERE work_order_id=? AND status='pending'", order.id)) {
            this.store.tx(() => this.setStatus(order.id, "checking", "Retrying the check after the setup problem", { waitingAction: null }));
            this.store.after(() => { void this.runCheck(order.id, order.phase_index, order.round + 1).catch((error) => this.fail(order.id, error)); });
            return this.view(this.find(order.id));
        }
        if (order.status === "waiting_user" && order.waiting_action === "continue" && !this.store.get("SELECT 1 FROM decisions WHERE work_order_id=? AND status='pending'", order.id)) {
            // The user ignored or dismissed the checkpoint question; the resume command itself is their own choice to go on.
            const completed = order.phase_index;
            this.store.tx(() => this.store.run("UPDATE work_orders SET waiting_action=NULL WHERE id=?", order.id));
            this.store.after(() => { void this.advanceAfterCompletedPhase(this.find(order.id), completed); });
            return this.view(this.find(order.id));
        }
        if (order.status === "waiting_user" && order.waiting_action === "more_rounds" && !this.store.get("SELECT 1 FROM decisions WHERE work_order_id=? AND status='pending'", order.id)) {
            // No consent for more rounds was given; ask again rather than granting anything.
            const rounds = order.round;
            const phaseIndex = Math.max(1, order.phase_index);
            this.store.after(() => { this.store.tx(() => this.askOutOfRounds(this.find(order.id), phaseIndex, rounds)); });
            return this.view(this.find(order.id));
        }
        if (order.status !== "paused")
            throw new WireError("BAD_REQUEST", `${order.id} is ${order.status}, not paused.`);
        const target = (order.resume_status ?? (this.phases(order)[order.phase_index]?.type === "work" ? "working" : "reviewing"));
        if (order.waiting_action === "cost") {
            // /project deliver resume is the user's own choice to go on over the cost limit.
            this.store.tx(() => {
                for (const d of this.store.pendingDecisions(order.id))
                    if (d.work_order_id === order.id)
                        this.router.cancelDecision(d.id);
                this.store.run("UPDATE work_orders SET cost_ack=1, waiting_action=NULL WHERE id=?", order.id);
                this.setStatus(order.id, target, "Resumed over the cost limit by the user", { resumeStatus: null, waitingAction: null });
            });
            this.core.wake();
            this.store.after(() => { void this.advance(order.id).catch((error) => this.fail(order.id, error)); });
            return this.view(this.find(order.id));
        }
        this.store.tx(() => this.setStatus(order.id, target, "Resumed by the user", { resumeStatus: null }));
        this.core.wake();
        this.store.after(() => { void this.advance(order.id).catch((error) => this.fail(order.id, error)); });
        return this.view(this.find(order.id));
    }
    stop(orderId) {
        const order = this.activeOrOne(orderId);
        if (order.status === "stopped")
            return this.view(order);
        const members = this.members(order.id);
        for (const [phaseIndex] of this.phases(order).entries())
            this.checks.stop(`${order.id}-p${phaseIndex}-r${order.round}`);
        this.checks.stopPrefix(`${order.id}-`);
        this.store.tx(() => {
            for (const d of this.store.pendingDecisions())
                if (d.work_order_id === order.id)
                    this.router.cancelDecision(d.id);
            this.setStatus(order.id, "stopped", "Stopped by the user");
            for (const member of members)
                for (const d of this.store.all("SELECT id FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted')", member.thread_id))
                    this.store.run("UPDATE deliveries SET status='cancelled' WHERE id=?", d.id);
        });
        this.store.after(() => {
            for (const member of members)
                void this.runner.stop(member.thread_id, "stopped").catch(() => { });
            void this.cleanupTransient(order, members).catch(() => { });
        });
        return this.view(this.find(order.id));
    }
    pauseAll(reason) {
        this.store.tx(() => {
            for (const order of this.orders())
                if (ACTIVE.includes(order.status))
                    this.setStatus(order.id, "paused", reason, { resumeStatus: order.status });
        });
    }
    // Thread hooks ----------------------------------------------------------------------------------------------------------------
    expectedSubmission(order, member) {
        const activeStatus = order.status === "paused" ? order.resume_status : order.status;
        if (member.role === "implementer" && (activeStatus === "working" || activeStatus === "fixing") && order.phase_index === member.phase_index)
            return "submit_work";
        if (member.role === "reviewer" && activeStatus === "reviewing" && order.phase_index === member.phase_index
            && !this.store.get("SELECT 1 AS x FROM work_order_reviews WHERE work_order_id=? AND phase_index=? AND round=? AND thread_id=?", order.id, member.phase_index, order.round, member.thread_id))
            return "submit_review";
        return null;
    }
    onMemberSettled(threadId) {
        const found = this.roleOf(threadId);
        if (!found)
            return;
        const order = this.store.get("SELECT * FROM work_orders WHERE id=?", found.orderId);
        if (!order || TERMINAL.includes(order.status) || order.status === "waiting_user")
            return;
        const thread = this.store.threadRow(threadId);
        if (!thread || thread.state !== "idle")
            return;
        const expected = this.expectedSubmission(order, found.member);
        if (!expected)
            return;
        this.store.tx(() => {
            const latest = this.find(order.id);
            const member = this.roleOf(threadId).member;
            const reminders = Number(member.reminders) + 1;
            this.store.run("UPDATE work_order_members SET reminders=? WHERE work_order_id=? AND thread_id=?", reminders, order.id, threadId);
            if (reminders <= 1) {
                const subject = member.role === "reviewer" ? this.subjectFor(latest, member.phase_index, latest.round) : this.latestRoundRow(latest.id, member.phase_index);
                const payload = formatDeliveryReminder({ delivery: "{{delivery}}", orderId: order.id, expected, round: expected === "submit_review" ? latest.round : null, version: subject?.version ?? null });
                this.router.createDelivery({ threadId, origin: "system", payload, reason: `delivery reminder ${order.id}`, wakeFrom: "background" });
            }
            else {
                const reason = `${threadId} finished its turn without calling ${expected} after one reminder.`;
                this.setStatus(latest.id, "waiting_user", reason, { waitingAction: "retry" });
                this.attention(this.find(latest.id), `${latest.id}: ${reason}`, "silent");
            }
        });
    }
    onRunSettled(threadId) {
        const found = this.roleOf(threadId);
        if (!found)
            return;
        const order = this.store.get("SELECT * FROM work_orders WHERE id=?", found.orderId);
        if (!order || TERMINAL.includes(order.status))
            return;
        this.pauseForCostIfNeeded(order.id);
    }
    backupsFor(order, member) {
        const phase = this.phases(order)[member.phase_index];
        if (!phase)
            return [];
        if (member.role === "reviewer") {
            const config = phase.reviewerConfigs[Math.max(0, Number(member.position) - 1)];
            return config?.backups ?? phase.backups ?? [];
        }
        return phase.backups ?? [];
    }
    effectiveModelOf(member) {
        const thread = this.store.threadRow(member.thread_id);
        const project = this.store.projectRow();
        return thread?.model ?? project.default_model ?? this.defaultModel(thread?.cwd ?? project.workspace_root);
    }
    downProviders(orderId) {
        try {
            return new Set(JSON.parse(this.store.state(`delivery_down:${orderId}`) ?? "[]"));
        }
        catch {
            return new Set();
        }
    }
    saveDownProviders(orderId, providers) {
        this.store.setState(`delivery_down:${orderId}`, JSON.stringify([...providers]));
    }
    onMemberFailure(threadId, reason) {
        const found = this.roleOf(threadId);
        if (!found)
            return;
        const order = this.store.get("SELECT * FROM work_orders WHERE id=?", found.orderId);
        if (!order || TERMINAL.includes(order.status) || order.status === "waiting_user")
            return;
        if (!this.expectedSubmission(order, found.member))
            return;
        const failureKind = classifyModelFailure(reason);
        const moved = [];
        this.store.tx(() => {
            const latest = this.find(order.id);
            if (TERMINAL.includes(latest.status) || latest.status === "waiting_user")
                return;
            const member = this.roleOf(threadId).member;
            if (failureKind) {
                const current = this.effectiveModelOf(member);
                const provider = providerOf(current);
                const pinned = Number(member.model_pinned) === 1;
                const down = this.downProviders(latest.id);
                if (failureKind === "quota" && provider) {
                    down.add(provider);
                    this.saveDownProviders(latest.id, down);
                }
                // A quota error usually covers the provider: move other members on it before their next run.
                if (failureKind === "quota" && provider) {
                    for (const other of this.members(latest.id)) {
                        if (other.thread_id === threadId || Number(other.model_pinned) === 1)
                            continue;
                        const otherModel = this.effectiveModelOf(other);
                        if (providerOf(otherModel) !== provider)
                            continue;
                        const next = chooseBackup(otherModel, this.backupsFor(latest, other), down, (model) => !!this.outside(model));
                        if (!next)
                            continue;
                        this.store.run("UPDATE work_order_members SET model=? WHERE work_order_id=? AND thread_id=?", next, latest.id, other.thread_id);
                        this.store.run("UPDATE threads SET model=?, model_reason=?, rev=rev+1 WHERE id=?", next, `Delivery ${latest.id}: moved from ${otherModel} after ${failureKind} error`, other.thread_id);
                        moved.push(other.thread_id);
                        this.runner.postUpdate(other.thread_id, null, { text: `Moved ${other.thread_id} from ${otherModel} to ${next}: ${provider} had a quota error. The thread and its context stay the same.`, notifyProjectChat: true });
                    }
                }
                if (!pinned) {
                    const next = chooseBackup(current, this.backupsFor(latest, member), down, (model) => !!this.outside(model));
                    if (next) {
                        this.store.run("UPDATE work_order_members SET model=? WHERE work_order_id=? AND thread_id=?", next, latest.id, threadId);
                        this.store.run("UPDATE threads SET model=?, model_reason=?, rev=rev+1 WHERE id=?", next, `Delivery ${latest.id}: backup after ${failureKind} error on ${current}`, threadId);
                        moved.push(threadId);
                        this.runner.postUpdate(threadId, null, { text: `Switched ${threadId} from ${current} to ${next} after a ${failureKind} error (${clip(reason, 200)}). The thread and its context stay the same.`, notifyProjectChat: true });
                        const queued = this.store.get("SELECT id FROM deliveries WHERE thread_id=? AND status='queued' LIMIT 1", threadId);
                        if (queued)
                            this.router.requeue(threadId, "user");
                        else
                            this.router.createDelivery({ threadId, origin: "system", reason: `backup model ${latest.id}`, wakeFrom: "user",
                                payload: formatDeliveryMessage({ delivery: "{{delivery}}", kind: "backup", text: `Your previous run stopped because model ${current} had a ${failureKind} error. This thread now uses ${next} with the same context. Continue from where you left off; ${member.role === "implementer" ? "put the result where your phase says and call submit_work" : "call submit_review with the version from the review request"}. Do not call resolve_self.` }) });
                        return;
                    }
                }
                const why = pinned ? `The model ${current} was chosen for this delivery, so no backup was tried.` : `No backup model is left for this phase (${this.backupsFor(latest, member).join(", ") || "none configured"}).`;
                const text = `${threadId} could not run ${current ?? "its model"}: ${failureKind} error (${clip(reason, 300)}). ${why} Choose a model for ${threadId} and run /project deliver resume ${latest.id}.`;
                this.setStatus(latest.id, "waiting_user", text, { waitingAction: "retry" });
                this.attention(this.find(latest.id), `${latest.id}: ${text}`, "model");
                return;
            }
            const retries = Number(member.retries) + 1;
            this.store.run("UPDATE work_order_members SET retries=? WHERE work_order_id=? AND thread_id=?", retries, order.id, threadId);
            if (retries <= 1) {
                const payload = formatDeliveryMessage({
                    delivery: "{{delivery}}", kind: "retry",
                    text: `Your previous run stopped (${clip(reason, 400)}). This is the one automatic retry. Check what is already done and continue; ${member.role === "implementer" ? "put the result where your phase says and call submit_work" : "call submit_review with the version from the review request"}.`,
                });
                this.router.createDelivery({ threadId, origin: "system", payload, reason: `delivery retry ${order.id}`, wakeFrom: "user" });
            }
            else {
                const text = `${threadId} failed again after one automatic retry: ${clip(reason, 400)}`;
                this.setStatus(latest.id, "waiting_user", text, { waitingAction: "retry" });
                this.attention(this.find(latest.id), `${latest.id}: ${text}`, "failure");
            }
        });
        if (moved.length)
            this.store.after(() => { for (const id of moved)
                this.runner.reconfigure(id); });
    }
    // Peer rules ------------------------------------------------------------------------------------------------------------------
    peerGate(fromId, toId) {
        const row = this.store.get(`SELECT w.* FROM work_orders w
      JOIN work_order_members a ON a.work_order_id=w.id AND a.thread_id=?
      JOIN work_order_members b ON b.work_order_id=w.id AND b.thread_id=?
      WHERE w.status NOT IN ('done','stopped','failed') ORDER BY w.created_at DESC LIMIT 1`, fromId, toId);
        if (!row)
            return null;
        const from = this.roleOf(fromId)?.member ?? {}, to = this.roleOf(toId)?.member ?? {};
        const reviewing = row.status === "reviewing" || (row.status === "paused" && row.resume_status === "reviewing");
        if (reviewing && from.role === "reviewer" && to.role === "implementer" && from.phase_index === row.phase_index && to.phase_index === row.phase_index - 1)
            throw new WireError("BAD_REQUEST", `Review round ${row.round} of ${row.id} is in progress; call submit_review so all reviews are handed over together. You can message the implementer directly once reviews are handed over.`);
        const reviewIndex = this.currentReviewPhaseIndex(row, this.phases(row));
        const workIndex = reviewIndex <= 0 ? reviewIndex : reviewIndex - 1;
        const roundRow = (workIndex >= 0 && row.round ? this.roundRow(row.id, workIndex, row.round) ?? this.roundRow(row.id, reviewIndex, row.round) : null)
            ?? this.latestRoundRow(row.id, Math.max(0, workIndex));
        const since = Math.max(Number(row.created_at), Number(roundRow?.created_at ?? 0));
        return { order: row, since };
    }
    peerEscalate(order, fromId, toId) {
        const key = `delivery_peer_escalated:${order.id}:${order.phase_index}:${order.round}:${[fromId, toId].sort().join(":")}`;
        if (this.store.state(key) === "1")
            return;
        this.store.setState(key, "1");
        this.attention(this.find(order.id), `Communication breakdown between ${fromId} and ${toId} in ${order.id} round ${order.round}: the peer message limit was reached.`, "peer");
    }
    // Gated local merge ----------------------------------------------------------------------------------------------------------
    mergeReadiness(order, plan) {
        if (order.status === "paused")
            return { ok: false, reason: "it is paused. Resume it before merging." };
        if (order.status !== "done")
            return { ok: false, reason: `it is ${order.status}, not finished and approved.` };
        const pending = this.store.all("SELECT id FROM decisions WHERE work_order_id=? AND status='pending'", order.id).map((d) => d.id);
        if (pending.length)
            return { ok: false, reason: `it has an open question (${pending.join(", ")}). Answer it first.` };
        if (!plan.canMerge)
            return { ok: false, reason: plan.reason };
        const phases = this.phases(order);
        const workRound = this.latestRoundRow(order.id, plan.workIndex);
        if (!workRound || workRound.kind !== "commit")
            return { ok: false, reason: "no committed result was submitted." };
        const commit = String(workRound.version);
        const check = workRound.check_json ? JSON.parse(workRound.check_json) : null;
        if (!check || check.version !== commit)
            return { ok: false, reason: `no check result was recorded for ${commit.slice(0, 12)}.` };
        if (!["passed", "none"].includes(check.status))
            return { ok: false, reason: `checks did not pass on ${commit.slice(0, 12)} (status ${check.status}).` };
        for (const [index, phase] of phases.entries()) {
            if (phase.type !== "review")
                continue;
            const reviewers = this.reviewersForPhase(order.id, index);
            const latest = Number(this.store.get("SELECT MAX(round) AS n FROM work_order_reviews WHERE work_order_id=? AND phase_index=?", order.id, index)?.n ?? 0);
            const rows = latest ? this.reviewsFor(order.id, index, latest) : [];
            const reviewed = new Set(rows.map((r) => r.thread_id));
            const missing = reviewers.filter((m) => !reviewed.has(m.thread_id)).map((m) => m.thread_id);
            const wrong = rows.find((r) => r.verdict !== "approved" || r.version !== commit || Number(r.brief_version) !== Number(order.brief_version));
            if (!latest || missing.length || wrong)
                return { ok: false, reason: `review phase "${phase.name}" has not approved ${commit.slice(0, 12)} at brief version ${order.brief_version}.` };
        }
        const target = order.target_branch;
        if (!order.repo || !target)
            return { ok: false, reason: "no branch was checked out when this delivery started, so Projects cannot merge it." };
        return { ok: true, reason: null, commit, target, repo: order.repo, workIndex: plan.workIndex, reviewIndex: plan.reviewIndex };
    }
    branchOf(orderId, workIndex) {
        return String(this.implementerForPhase(orderId, workIndex)?.branch ?? "(branch)");
    }
    askMergeQuestion(orderId) {
        const order = this.find(orderId);
        if (order.status !== "done")
            return;
        const plan = mergePlan(this.phases(order));
        const readiness = this.mergeReadiness(order, plan);
        const info = this.mergeInfo(order);
        const briefVersion = Number(order.brief_version);
        if (!readiness.ok) {
            if (info?.state !== "impossible" || info?.message !== readiness.reason || info?.briefVersion !== briefVersion)
                this.store.tx(() => this.saveMerge(orderId, { state: "impossible", message: readiness.reason, briefVersion, commit: readiness.commit, target: readiness.target }));
            return;
        }
        if (info && info.commit === readiness.commit && info.briefVersion === briefVersion) {
            if (info.state === "declined")
                return;
            if (info.state === "asked" && info.decisionId && this.store.get("SELECT status FROM decisions WHERE id=?", info.decisionId)?.status === "pending")
                return;
            if (info.state === "merged" || info.state === "merging" || info.state === "pending")
                return;
        }
        const members = this.members(orderId);
        const implementer = this.implementerForPhase(orderId, readiness.workIndex) ?? members[0];
        if (!implementer)
            return;
        this.store.tx(() => {
            // The question belongs to a finished delivery; the implementer thread stays resolved.
            const decisionId = this.router.insertDecision({
                threadId: implementer.thread_id, runId: null, source: "work_order", kind: "question", workOrderId: orderId, keepThreadState: true,
                question: `${orderId} is done: merge commit ${readiness.commit.slice(0, 12)} into ${readiness.target} or leave branch ${this.branchOf(orderId, readiness.workIndex)}? Nothing is pushed.`,
                options: [
                    { id: "merge", label: `Merge into ${readiness.target}`, description: "Strict fast-forward of the approved commit into the branch checked out at the start" },
                    { id: "leave", label: "Leave the branch", description: "Keep the local branch and its folder as they are" },
                ], freeform: true,
            });
            this.saveMerge(orderId, { state: "asked", commit: readiness.commit, target: readiness.target, briefVersion, decisionId, workIndex: readiness.workIndex, reviewIndex: readiness.reviewIndex });
        });
    }
    /** Called after a delivery finishes: ask about merging, or merge automatically when consent was given on the start card. */
    onDeliveryFinished(orderId) {
        const order = this.find(orderId);
        if (order.status !== "done")
            return;
        const workflow = this.workflow(order);
        const plan = mergePlan(this.phases(order));
        if (!plan.canMerge) {
            if (this.phases(order).some((p) => p.type === "work" && p.output === "commit")) {
                const info = this.mergeInfo(order);
                if (info?.state !== "impossible" || info.message !== plan.reason || info.briefVersion !== Number(order.brief_version))
                    this.store.tx(() => this.saveMerge(orderId, { state: "impossible", message: plan.reason, briefVersion: Number(order.brief_version) }));
            }
            return;
        }
        const info = this.mergeInfo(order);
        if (info?.state === "reconfirm" && info.consent) {
            void this.requestMerge(orderId, { source: "reconfirm", auto: info.auto });
            return;
        }
        if (info?.state === "merging" || info?.state === "pending") {
            this.scheduleMerge(orderId);
            return;
        }
        if (workflow.autoMerge === true && workflow.autoMergeApproved === true) {
            void this.requestMerge(orderId, { source: "auto", auto: true });
            return;
        }
        this.askMergeQuestion(orderId);
    }
    scheduleMerge(orderId) {
        this.mergeChain = this.mergeChain.then(() => this.performMerge(orderId)).catch((error) => {
            this.fail(orderId, error);
            try {
                this.store.tx(() => {
                    const order = this.find(orderId);
                    const info = this.mergeInfo(order);
                    if (!info || !["pending", "merging"].includes(info.state))
                        return;
                    this.saveMerge(orderId, { ...info, state: "blocked", message: `The merge stopped with an error: ${error.message}. Run /project deliver merge ${orderId} to try again.` });
                });
                this.say(this.find(orderId), `Not merged. The merge stopped with an error: ${error.message}. Run /project deliver merge ${orderId} to try again.`);
            }
            catch { }
        });
    }
    requestMerge(orderId, opts) {
        const order = this.find(orderId);
        const plan = mergePlan(this.phases(order));
        const readiness = this.mergeReadiness(order, plan);
        if (!readiness.ok)
            throw new WireError("BAD_REQUEST", `${orderId}: ${readiness.reason}`);
        const info = this.mergeInfo(order);
        if (info?.state === "merged")
            return order;
        const keepMerging = info?.state === "merging" || info?.state === "pending";
        this.store.tx(() => {
            const latest = this.find(orderId);
            if (Number(latest.brief_version) !== Number(order.brief_version))
                throw new WireError("BAD_REQUEST", `${orderId} changed while the merge was being requested. Nothing was merged.`);
            this.saveMerge(orderId, {
                state: keepMerging ? (info?.state ?? "pending") : "pending",
                commit: readiness.commit, target: readiness.target, briefVersion: Number(latest.brief_version),
                decisionId: opts.decisionId ?? info?.decisionId, consent: true, auto: opts.auto === true || info?.auto === true,
                workIndex: readiness.workIndex, reviewIndex: readiness.reviewIndex,
            });
        });
        this.scheduleMerge(orderId);
        return this.find(orderId);
    }
    /** The delivery to merge: an explicit ID, or the only finished delivery that is waiting to merge. */
    mergeOrder(id) {
        if (id !== undefined && String(id).trim() !== "")
            return this.find(id);
        const ready = this.orders().filter((o) => o.status === "done" && mergePlan(this.phases(o)).canMerge && this.mergeInfo(o)?.state !== "merged");
        if (ready.length === 1)
            return ready[0];
        if (ready.length > 1)
            throw new WireError("BAD_REQUEST", `Several deliveries are ready to merge (${ready.map((o) => o.id).join(", ")}). Name one, for example /project deliver merge ${ready[0].id}.`);
        const done = this.orders().filter((o) => o.status === "done");
        if (done.length === 1)
            return done[0];
        throw new WireError("BAD_REQUEST", "No finished delivery is waiting to merge in this project.");
    }
    /** The user's own command `/project deliver merge [D01]` is a key press that settles a pending merge question. */
    mergeFromCommand(orderId) {
        const order = this.mergeOrder(orderId);
        const info = this.mergeInfo(order);
        const pending = this.store.all("SELECT * FROM decisions WHERE work_order_id=? AND status='pending'", order.id);
        for (const decision of pending) {
            if (decision.id !== info?.decisionId)
                throw new WireError("BAD_REQUEST", `${order.id} has an open question (${decision.id}). Answer it before merging.`);
            this.router.settleDecision(decision, "approved", "Merge", "user", null);
        }
        const latest = this.find(order.id);
        if (this.mergeInfo(latest)?.state === "merged")
            return latest;
        return this.requestMerge(latest.id, { source: "command", decisionId: info?.decisionId });
    }
    /** Merge when the user's own words ask for it (update_delivery action merge citing their message). */
    mergeWithWords(orderId, messageId) {
        const order = this.find(orderId);
        const info = this.mergeInfo(order);
        const pending = this.store.all("SELECT * FROM decisions WHERE work_order_id=? AND status='pending'", order.id);
        let mergeDecision = null;
        for (const decision of pending) {
            if (decision.id !== info?.decisionId)
                throw new WireError("BAD_REQUEST", `${order.id} has an open question (${decision.id}). Answer it before merging.`);
            mergeDecision = decision;
        }
        const memberIds = this.members(order.id).map((m) => m.thread_id);
        const target = info?.target ?? order.target_branch ?? null;
        const readyIds = this.orders().filter((o) => o.status === "done" && mergePlan(this.phases(o)).canMerge && this.mergeInfo(o)?.state !== "merged").map((o) => o.id);
        const message = this.router.requireMergeWords(messageId, mergeDecision, order, memberIds, target, readyIds);
        if (mergeDecision)
            this.router.settleDecision(mergeDecision, "approved", "Merge", "user", message.id);
        const latest = this.find(order.id);
        if (this.mergeInfo(latest)?.state === "merged")
            return latest;
        return this.requestMerge(latest.id, { source: "words", decisionId: mergeDecision?.id ?? info?.decisionId });
    }
    async performMerge(orderId) {
        let sayText = "";
        const outcome = await this.worktrees.runGit(async () => {
            let order = this.find(orderId);
            let info = this.mergeInfo(order);
            if (!info || !["pending", "merging"].includes(info.state))
                return { kind: "none" };
            const briefVersion = Number(order.brief_version);
            const plan = mergePlan(this.phases(order));
            const readiness = this.mergeReadiness(order, plan);
            if (!readiness.ok) {
                const message = readiness.reason;
                this.store.tx(() => {
                    const latest = this.find(orderId);
                    if (Number(latest.brief_version) !== briefVersion)
                        return;
                    this.saveMerge(orderId, { ...(this.mergeInfo(latest) ?? info), state: "blocked", message });
                });
                return { kind: "blocked", message };
            }
            const target = readiness.target, repo = readiness.repo, commit = readiness.commit;
            // A crash between the Git merge and the save comes back here with state "merging". The target already at the
            // approved commit means the merge happened; never merge twice.
            if (info.state === "merging") {
                const resolved = await resolveCommit(repo, commit).catch(() => null);
                if (resolved) {
                    const targetRef = await resolveCommit(repo, `refs/heads/${target}`).catch(() => null);
                    if (targetRef === resolved) {
                        const status = await worktreeStatus(repo).catch(() => null);
                        if (status?.branch === target) {
                            const oldHead = info.oldHead;
                            const conflicts = oldHead && oldHead !== resolved ? await incomingConflicts(repo, oldHead, resolved) : [];
                            if (conflicts.length) {
                                const message = `${repo} has untracked or ignored files that the merge would overwrite: ${conflicts.slice(0, 8).join(", ")}. Move or remove them first.`;
                                this.store.tx(() => this.saveMerge(orderId, { ...info, state: "blocked", commit: resolved, target, briefVersion, message }));
                                return { kind: "blocked", message };
                            }
                            if (status.head === resolved && status.dirty.length === 0) {
                                const message = `Merged into ${target} at ${resolved.slice(0, 12)}. Nothing was pushed.`;
                                this.store.tx(() => this.saveMerge(orderId, { ...info, state: "merged", commit: resolved, target, briefVersion, consent: true, mergedAt: Date.now(), message }));
                                return { kind: "merged", target, commit: resolved, already: true, message };
                            }
                            // A crash after moving the target ref but before read-tree leaves index/worktree exactly at oldHead; finish safely.
                            if (oldHead && oldHead !== resolved) {
                                const indexOld = await rawGit(repo, ["diff", "--cached", "--quiet", oldHead]).then(() => true, () => false);
                                const workOld = await rawGit(repo, ["diff", "--quiet", oldHead]).then(() => true, () => false);
                                if (indexOld && workOld) {
                                    try {
                                        await rawGit(repo, ["read-tree", "-u", "-m", oldHead, resolved], { timeout: 10 * 60_000 });
                                        const st2 = await worktreeStatus(repo).catch(() => null);
                                        if (st2?.branch === target && st2.head === resolved && st2.dirty.length === 0) {
                                            const message = `Merged into ${target} at ${resolved.slice(0, 12)}. Nothing was pushed.`;
                                            this.store.tx(() => this.saveMerge(orderId, { ...info, state: "merged", commit: resolved, target, briefVersion, consent: true, mergedAt: Date.now(), message }));
                                            return { kind: "merged", target, commit: resolved, already: true, message };
                                        }
                                    }
                                    catch { }
                                }
                            }
                        }
                    }
                }
            }
            // Every await is followed by a re-read of the brief version, status and gates before anything is saved.
            order = this.find(orderId);
            info = this.mergeInfo(order);
            if (!info || !["pending", "merging"].includes(info.state) || Number(order.brief_version) !== briefVersion)
                return { kind: "none" };
            const folder = await checkMergeFolder(repo, target);
            order = this.find(orderId);
            info = this.mergeInfo(order);
            if (!info || !["pending", "merging"].includes(info.state) || Number(order.brief_version) !== briefVersion)
                return { kind: "none" };
            const again = this.mergeReadiness(order, mergePlan(this.phases(order)));
            if (!again.ok)
                return { kind: "blocked", message: again.reason };
            if (!folder.ok) {
                const message = `${folder.reason} Then run /project deliver merge ${orderId}.`;
                this.store.tx(() => {
                    const latest = this.find(orderId);
                    if (Number(latest.brief_version) !== briefVersion)
                        return;
                    this.saveMerge(orderId, { ...(this.mergeInfo(latest) ?? info), state: "blocked", commit, target, briefVersion, message });
                });
                return { kind: "blocked", message };
            }
            const targetState = await inspectMergeTarget(repo, target, commit);
            order = this.find(orderId);
            info = this.mergeInfo(order);
            if (!info || !["pending", "merging"].includes(info.state) || Number(order.brief_version) !== briefVersion)
                return { kind: "none" };
            if (targetState.kind === "missing") {
                const message = `Branch ${target} no longer exists in ${repo}. Recreate it or merge branch ${this.branchOf(orderId, plan.workIndex)} yourself.`;
                this.store.tx(() => {
                    const latest = this.find(orderId);
                    if (Number(latest.brief_version) !== briefVersion)
                        return;
                    this.saveMerge(orderId, { ...(this.mergeInfo(latest) ?? info), state: "blocked", commit, target, briefVersion, message });
                });
                return { kind: "blocked", message };
            }
            if (targetState.kind === "bad-commit") {
                const message = `${targetState.reason} Nothing was merged.`;
                this.store.tx(() => {
                    const latest = this.find(orderId);
                    if (Number(latest.brief_version) !== briefVersion)
                        return;
                    this.saveMerge(orderId, { ...(this.mergeInfo(latest) ?? info), state: "blocked", commit, target, briefVersion, message });
                });
                return { kind: "blocked", message };
            }
            const resolvedCommit = await resolveCommit(repo, commit).catch(() => commit);
            if (targetState.kind === "contained" && targetState.head === resolvedCommit) {
                const status = await worktreeStatus(repo).catch(() => null);
                const oldHead = info.oldHead;
                const conflicts = oldHead && oldHead !== resolvedCommit ? await incomingConflicts(repo, oldHead, resolvedCommit) : [];
                if (conflicts.length) {
                    const message = `${repo} has untracked or ignored files that the merge would overwrite: ${conflicts.slice(0, 8).join(", ")}. Move or remove them first. Then run /project deliver merge ${orderId}.`;
                    this.store.tx(() => {
                        const latest = this.find(orderId);
                        if (Number(latest.brief_version) !== briefVersion)
                            return;
                        this.saveMerge(orderId, { ...(this.mergeInfo(latest) ?? info), state: "blocked", commit: resolvedCommit, target, briefVersion, message });
                    });
                    return { kind: "blocked", message };
                }
                if (status?.branch === target && status.head === resolvedCommit && status.dirty.length === 0) {
                    const message = `Merged into ${target} at ${resolvedCommit.slice(0, 12)}. Nothing was pushed.`;
                    this.store.tx(() => {
                        const latest = this.find(orderId);
                        if (Number(latest.brief_version) !== briefVersion)
                            return;
                        this.saveMerge(orderId, { ...(this.mergeInfo(latest) ?? info), state: "merged", commit: resolvedCommit, target, briefVersion, consent: true, mergedAt: Date.now(), message });
                    });
                    return { kind: "merged", target, commit: resolvedCommit, already: true, message };
                }
            }
            if (targetState.kind === "moved")
                return this.reworkForMovedTarget(orderId, briefVersion, info, target, plan, resolvedCommit);
            // Ignored uncommitted files (such as .env) do not show in status; never let the fast-forward overwrite one.
            const incoming = await checkMergeIncoming(repo, target, resolvedCommit);
            order = this.find(orderId);
            info = this.mergeInfo(order);
            if (!info || !["pending", "merging"].includes(info.state) || Number(order.brief_version) !== briefVersion)
                return { kind: "none" };
            if (!incoming.ok) {
                const message = `${incoming.reason} Then run /project deliver merge ${orderId}.`;
                this.store.tx(() => {
                    const latest = this.find(orderId);
                    if (Number(latest.brief_version) !== briefVersion)
                        return;
                    this.saveMerge(orderId, { ...(this.mergeInfo(latest) ?? info), state: "blocked", commit: resolvedCommit, target, briefVersion, message });
                });
                return { kind: "blocked", message };
            }
            // All gates hold now; record "merging" with the old target head before changing the user's branch so a crash can finish cleanly.
            const oldHeadNow = await resolveCommit(repo, `refs/heads/${target}`).catch(() => null);
            order = this.find(orderId);
            info = this.mergeInfo(order);
            if (!info || !["pending", "merging"].includes(info.state) || Number(order.brief_version) !== briefVersion)
                return { kind: "none" };
            let proceed = false;
            this.store.tx(() => {
                const latest = this.find(orderId);
                const cur = this.mergeInfo(latest);
                if (!cur || !["pending", "merging"].includes(cur.state) || Number(latest.brief_version) !== briefVersion)
                    return;
                const ready = this.mergeReadiness(latest, mergePlan(this.phases(latest)));
                if (!ready.ok)
                    return;
                this.saveMerge(orderId, { ...cur, state: "merging", commit: resolvedCommit, target, briefVersion, consent: true, workIndex: ready.workIndex, reviewIndex: ready.reviewIndex, oldHead: oldHeadNow ?? resolvedCommit });
                proceed = true;
            });
            if (!proceed)
                return { kind: "none" };
            const result = await fastForward(repo, target, resolvedCommit);
            if (result.ok) {
                const message = `Merged into ${target} at ${result.head.slice(0, 12)}. Nothing was pushed.`;
                this.store.tx(() => {
                    const latest = this.find(orderId);
                    const cur = this.mergeInfo(latest);
                    // A restarted brief has its own merge state; never overwrite it with the old merge.
                    if (Number(latest.brief_version) !== briefVersion || !cur)
                        return;
                    this.saveMerge(orderId, { ...cur, state: "merged", commit: resolvedCommit, target, briefVersion, consent: true, mergedAt: Date.now(), message });
                });
                return { kind: "merged", target, commit: result.head, already: false, message };
            }
            // A merge that was refused because the target moved goes back through work and review under the same consent.
            const latestOrder = this.find(orderId);
            if (result.moved && Number(latestOrder.brief_version) === briefVersion) {
                const cur = this.mergeInfo(latestOrder) ?? info;
                return this.reworkForMovedTarget(orderId, briefVersion, cur, target, mergePlan(this.phases(latestOrder)), resolvedCommit);
            }
            const message = `${result.reason} Nothing was merged in ${repo}. Commit or stash any changes, stay on ${target}, then run /project deliver merge ${orderId}.`;
            this.store.tx(() => {
                const latest = this.find(orderId);
                if (Number(latest.brief_version) !== briefVersion)
                    return;
                this.saveMerge(orderId, { ...(this.mergeInfo(latest) ?? info), state: "blocked", commit: resolvedCommit, target, briefVersion, message });
            });
            return { kind: "blocked", message };
        });
        if (outcome.kind === "merged") {
            sayText = outcome.message;
            const order = this.find(orderId);
            const note = await this.cleanupAfterMerge(order, outcome.commit);
            this.say(order, note ? `${sayText} ${note}` : sayText);
        }
        else if (outcome.kind === "blocked") {
            this.say(this.find(orderId), `Not merged. ${outcome.message}`);
        }
        else if (outcome.kind === "reconfirm") {
            this.say(this.find(orderId), outcome.message);
        }
    }
    /** Target moved: send the work back to its thread to bring the target in; checks and reviewers confirm the new commit. */
    reworkForMovedTarget(orderId, briefVersion, info, target, plan, commit) {
        let message = "";
        let done = false;
        this.store.tx(() => {
            const latest = this.find(orderId);
            const cur = this.mergeInfo(latest);
            if (!cur || Number(latest.brief_version) !== briefVersion)
                return;
            const member = this.implementerForPhase(orderId, plan.workIndex);
            if (!member)
                return;
            this.saveMerge(orderId, { ...cur, state: "reconfirm", commit, target, briefVersion, consent: true, workIndex: plan.workIndex, reviewIndex: plan.reviewIndex, message: `Target ${target} moved; ${member.thread_id} is bringing it in.` });
            const thread = this.store.threadRow(member.thread_id);
            if (thread?.state === "resolved")
                this.store.setThreadState(member.thread_id, "idle");
            this.store.run("UPDATE work_order_members SET reminders=0, retries=0 WHERE work_order_id=? AND thread_id=?", orderId, member.thread_id);
            this.setStatus(orderId, "working", `Target ${target} moved; bringing it into the branch`, { phaseIndex: plan.workIndex, waitingAction: null, resumeStatus: null, ended: null });
            const payload = formatDeliveryMessage({
                delivery: "{{delivery}}", kind: "merge-target",
                text: `The target branch ${target} moved after this delivery was approved, so Projects cannot fast-forward it yet.\nBring ${target} into your branch ${member.branch} in ${member.worktree_path}: run git merge ${target}, resolve any conflicts so both sides' intent survives, run the phase check, commit, then call submit_work with the new commit. Projects checks again and the reviewers confirm the new commit; this does not use another review round.`,
            });
            this.router.createDelivery({ threadId: member.thread_id, origin: "system", payload, reason: `merge target ${orderId} ${target}`, wakeFrom: "user" });
            message = `Target branch ${target} moved. ${orderId} went back to ${member.thread_id} to bring ${target} in; checks and reviewers confirm the new commit without using a review round.`;
            done = true;
        });
        return done ? { kind: "reconfirm", message } : { kind: "none" };
    }
    /** Ignored/untracked files in a delivery worktree that are new or changed from what copyIgnored put there. */
    async ignoredWorktreeDirty(orderId, member, folder) {
        let baseline = null;
        try {
            baseline = JSON.parse(this.store.state(`delivery_copied:${orderId}:${member.thread_id}`) ?? "null");
        }
        catch {
            baseline = null;
        }
        const entries = (await rawGit(folder, ["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"])).split("\0").filter(Boolean);
        const dirty = [];
        for (const entry of entries) {
            if (entry.endsWith("/")) {
                if (baseline?.dirs?.some((dir) => entry === dir || entry.startsWith(dir)))
                    continue;
                dirty.push(entry);
                continue;
            }
            const expected = baseline?.files?.[entry];
            if (!expected) {
                dirty.push(entry);
                continue;
            }
            try {
                if (createHash("sha256").update(readFileSync(path.join(folder, entry))).digest("hex") !== expected)
                    dirty.push(entry);
            }
            catch {
                dirty.push(entry);
            }
        }
        return dirty;
    }
    async cleanupAfterMerge(order, mergedCommit) {
        const plan = mergePlan(this.phases(order));
        const members = this.members(order.id);
        let note = null;
        if (plan.canMerge && order.repo) {
            const member = this.implementerForPhase(order.id, plan.workIndex);
            if (member?.branch && member.worktree_path) {
                await this.worktrees.runGit(async () => {
                    const head = await resolveCommit(order.repo, `refs/heads/${member.branch}`).catch(() => null);
                    const folderExists = existsSync(member.worktree_path);
                    const status = folderExists ? await worktreeStatus(member.worktree_path).catch(() => null) : null;
                    const ignoredDirty = folderExists ? await this.ignoredWorktreeDirty(order.id, member, member.worktree_path).catch(() => ["(unreadable ignored files)"]) : [];
                    const allDirty = [...(status?.dirty ?? []), ...ignoredDirty];
                    // Only a branch exactly at the merged commit whose worktree is clean (including ignored files) is safe to remove.
                    if (head === mergedCommit && (!folderExists || (!!status && status.branch === member.branch && status.head === mergedCommit && allDirty.length === 0))) {
                        await removeWorktree(order.repo, member.worktree_path, member.branch).catch(() => { });
                    }
                    else if (folderExists) {
                        note = `Left worktree ${member.worktree_path} in place because it still has uncommitted or unmerged work${allDirty.length ? `: ${allDirty.slice(0, 8).join(", ")}` : ""}.`;
                    }
                });
            }
        }
        await this.cleanupTransient(order, members).catch(() => { });
        return note;
    }
    // Final report ---------------------------------------------------------------------------------------------------------------
    finalizeDone(order, reason) {
        const workflow = this.workflow(order);
        const members = this.members(order.id);
        const primary = members[0];
        const rounds = this.store.all("SELECT * FROM work_order_rounds WHERE work_order_id=? ORDER BY phase_index, number", order.id);
        const reviews = this.store.all("SELECT * FROM work_order_reviews WHERE work_order_id=? ORDER BY phase_index, round, thread_id", order.id);
        const answers = this.store.all("SELECT * FROM work_order_answers WHERE work_order_id=? ORDER BY created_at", order.id);
        const lines = [`# ${order.id} — ${order.title}`, "", `Workflow: ${workflow.name} (${workflow.description})`, `Status: done (${reason})`, `Brief version: ${order.brief_version}`, "", "## Brief", "", order.brief, "", "## Phases", ""];
        for (const [index, phase] of workflow.phases.entries()) {
            const rows = rounds.filter((r) => r.phase_index === index);
            const last = rows.at(-1);
            lines.push(`### ${index + 1}. ${phase.name} (${phase.type}${phase.output ? `, output ${phase.output}` : ""})`, "", phase.description);
            if (last) {
                lines.push(`- Version: ${last.version} (${last.kind})`);
                if (last.summary)
                    lines.push(`- Summary: ${last.summary}`);
                if (last.test_results)
                    lines.push(`- Test results: ${last.test_results}`);
                if (last.known_gaps)
                    lines.push(`- Known gaps: ${last.known_gaps}`);
                if (last.check_json) {
                    const c = JSON.parse(last.check_json);
                    lines.push(`- Check: ${c.status}${c.flaky ? " (flaky; passed on rerun)" : ""}${c.attempts ? ` after ${c.attempts} attempt(s)` : ""}${c.note ? ` — ${c.note}` : ""}`);
                    if (c.logPath)
                        lines.push(`- Check log: ${c.logPath}`);
                }
                if (last.kind === "files")
                    lines.push(`- Files: ${this.snapshotDir(order, index, last.version)}`);
            }
            else if (phase.type === "work")
                lines.push("- No version was submitted.");
            const phaseReviews = reviews.filter((r) => r.phase_index === index);
            for (const r of phaseReviews) {
                lines.push(`- Round ${r.round} review by ${r.thread_id}: ${r.verdict}`);
                for (const f of JSON.parse(r.findings_json))
                    lines.push(`  - ${f.id} [${f.blocking ? "blocking" : "optional"}]${f.title ? ` ${f.title}` : ""}: ${f.what}`);
            }
            lines.push("");
        }
        if (answers.length) {
            lines.push("## Answers to findings", "");
            for (const a of answers)
                lines.push(`- ${a.finding_id}: ${a.answer}${a.detail ? ` — ${a.detail}` : ""}${a.version ? ` (${String(a.version).slice(0, 24)})` : ""}`);
            lines.push("");
        }
        lines.push("## Members", "");
        for (const m of members)
            lines.push(`- ${m.thread_id}: ${m.role}, phase ${m.phase_index + 1}${m.branch ? `, branch ${m.branch}` : ""}${m.output_dir ? `, output ${m.output_dir}` : ""}`);
        const mergePlanNow = mergePlan(workflow.phases);
        if (workflow.phases.some((p) => p.type === "work" && p.output === "commit")) {
            lines.push("", "## Merge", "");
            if (!mergePlanNow.canMerge)
                lines.push(`${mergePlanNow.reason}`);
            else if (workflow.autoMerge === true)
                lines.push(`Merges into ${order.target_branch ?? "the starting branch"} automatically after your approval on the start card (strict fast-forward; nothing is pushed).`);
            else
                lines.push(`Asks whether to merge into ${order.target_branch ?? "the starting branch"} or leave the branch (strict fast-forward; nothing is pushed).`);
        }
        lines.push("");
        const dir = this.artifactsDir();
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, `${order.id}-final.md`);
        writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
        let artifactId = null;
        if (primary) {
            const artifact = stageArtifact(this.store, this.paths.objects, { file, title: `${order.id} final report`, producer: "worker", threadId: primary.thread_id, pinned: false });
            artifactId = artifact.id;
        }
        this.setStatus(order.id, "done", reason, { waitingAction: null, ended: Date.now() });
        for (const member of members) {
            const thread = this.store.threadRow(member.thread_id);
            if (thread && thread.state !== "resolved") {
                this.store.setThreadState(member.thread_id, "resolved");
                this.store.emit("thread_resolved", member.thread_id, { title: thread.title, summary: `Delivery ${order.id} is done.`, by: "delivery", wakeAt: null });
            }
        }
        if (primary)
            this.runner.postUpdate(primary.thread_id, null, { text: lines.join("\n"), notifyProjectChat: true, artifactIds: artifactId ? [artifactId] : [] });
        this.store.after(() => {
            for (const member of members)
                void this.runner.release(member.thread_id);
            void this.cleanupTransient(order, members).catch(() => { });
            try {
                this.onDeliveryFinished(order.id);
            }
            catch (error) {
                this.fail(order.id, error);
            }
        });
    }
    async cleanupTransient(order, members) {
        for (const member of members) {
            if (member.role !== "reviewer")
                continue;
            const folder = this.reviewerFolder(order, member);
            const workPhase = member.phase_index > 0 ? this.phases(order)[member.phase_index - 1] : null;
            const commitSubject = workPhase ? workPhase.output === "commit" : JSON.parse(order.input_json ?? "{}").kind === "commit";
            if (commitSubject)
                await this.worktrees.runGit(() => removeDetachedWorktree(order.repo, folder)).catch(() => { });
            else
                forceRemove(folder);
        }
        let leftovers = [];
        try {
            leftovers = readdirSync(path.join(this.paths.dir, "deliver", "checks")).filter((name) => name.startsWith(`${order.id}-`) && !name.endsWith(".log"));
        }
        catch { }
        for (const name of leftovers) {
            const folder = path.join(this.paths.dir, "deliver", "checks", name);
            if (order.repo)
                await this.worktrees.runGit(() => removeDetachedWorktree(order.repo, folder)).catch(() => { });
            else
                forceRemove(folder);
        }
    }
    // Daemon integration ---------------------------------------------------------------------------------------------------------
    mergeBusy() {
        for (const order of this.orders()) {
            const info = this.mergeInfo(order);
            if (info && ["pending", "merging"].includes(info.state))
                return true;
        }
        return false;
    }
    activeWork() { return this.checks.busy() || this.mergeBusy() || !!this.store.get("SELECT 1 AS x FROM work_orders WHERE status IN ('working','checking','reviewing','fixing') LIMIT 1"); }
    blocksUpdate() { return this.checks.busy() || this.mergeBusy() || !!this.store.get("SELECT 1 AS x FROM work_orders WHERE status='checking' LIMIT 1"); }
    dispose() { this.checks.dispose(); }
}
