import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { addDetachedWorktree, authorIfMissing, copyIgnored, ensureBranchWorktree, freeBranch, resolveCommit, removeDetachedWorktree, worktreeStatus, } from "../git/worktrees.js";
import { formatBriefUpdate, formatCheckFailure, formatDeliveryMessage, formatDeliveryReminder, formatPhaseTask, formatReviewRequest, formatReviewsHandover, titleFrom, } from "../protocol/relay.js";
import { WireError } from "../protocol/wire.js";
import { isInside, realOrSelf } from "../config/paths.js";
import { checkedPath, isSensitive, stageArtifact } from "./artifacts.js";
import { allowedRoots } from "./core.js";
import { CheckRunner } from "./check-runner.js";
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
    resolutionFingerprint(resolved, overrides, project) {
        const payload = {
            workflow: snapshotWorkflow(resolved), display: resolved.display, needsApproval: resolved.needsApproval, overrides,
            defaultModel: project.default_model ?? this.defaultModel(project.workspace_root), defaultThinking: project.default_thinking,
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
        return {
            workflow: { name: resolved.name, description: resolved.description, source: resolved.source },
            phases: resolved.display, needsApproval: resolved.needsApproval, confirmSeconds: 15,
            needsGit: resolved.phases.some((p) => p.type === "work" && p.output === "commit"),
            fingerprint: this.resolutionFingerprint(resolved, overrides, project),
        };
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
        for (const phase of resolved.phases) {
            const models = phase.type === "work"
                ? [phase.model ?? defaultModel]
                : phase.reviewerConfigs.map((c) => c.model ?? phase.model ?? defaultModel);
            for (const model of models) {
                const outside = this.outside(model);
                if (outside)
                    throw new WireError("BAD_REQUEST", `${outside.provider} (${outside.model}) is an outside agent and cannot be an implementer or reviewer in a delivery. Choose a model with project tools.`);
                if (model) {
                    modelName(model);
                    if (known.length && !known.includes(model))
                        throw new WireError("BAD_REQUEST", `Model ${model} for phase "${phase.name}" is not available in this Pi. Pick one from Available models or change the workflow.`);
                }
            }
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
        if (typeof b.previewFingerprint === "string" && b.previewFingerprint !== this.resolutionFingerprint(resolved, overrides, project))
            throw new WireError("BAD_REQUEST", "The workflow or its settings changed after the start card was shown. Nothing was started; show a fresh card and get the user's approval again.");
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
        const snapshot = snapshotWorkflow(pre.resolved);
        this.store.run(`INSERT INTO work_orders (id,project_id,title,workflow_name,workflow_json,source,brief,brief_version,cited_message_ids_json,overrides_json,
      phase_index,status,status_reason,resume_status,waiting_action,round,input_json,repo,target_branch,base_commit,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,1,?,?,0,?,'Starting',NULL,NULL,?,?,?,?,?,?,?)`, id, this.store.projectId, title, pre.workflow.name, JSON.stringify(snapshot), threadSource ? `thread:${threadSource.id}` : "chat", brief, JSON.stringify(cited), JSON.stringify(pre.overrides), status, round, inputJson ? JSON.stringify(inputJson) : null, pre.git?.repo ?? null, pre.git?.branch ?? null, pre.git?.head ?? null, now, now);
        if (first.type === "review" && inputJson) {
            this.store.run("INSERT INTO work_order_rounds (work_order_id,phase_index,number,version,kind,check_json,created_at) VALUES (?,?,?,?,?,?,?)", id, 0, 1, inputJson.version, inputJson.kind, JSON.stringify({ status: "none", note: "Input supplied by the user." }), now);
        }
        const inner = this.innerPath(pre.git?.repo ?? null, project.workspace_root);
        const addThread = (phaseIndex, phase, role, position, model, thinking, focus) => {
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
            this.store.run(`INSERT INTO work_order_members (work_order_id,thread_id,role,phase_index,position,focus,model,thinking_level,branch,worktree_path,output_dir)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, threadId, role, phaseIndex, position, focus, model, thinking, null, worktreePath, outputDir);
            this.store.emit("thread_created", threadId, { title: threadTitle, dependsOn: [], delivery: id, role, phaseIndex });
            return threadId;
        };
        for (const [phaseIndex, phase] of phases.entries()) {
            if (phase.type === "work") {
                const thinking = phase.thinkingLevel ?? project.default_thinking;
                addThread(phaseIndex, phase, "implementer", 0, phase.model ?? null, thinking, null);
            }
            else {
                for (let i = 0; i < phase.reviewers; i++) {
                    const config = phase.reviewerConfigs[i] ?? { model: null, thinkingLevel: null, focus: null };
                    const thinking = config.thinkingLevel ?? phase.thinkingLevel ?? project.default_thinking;
                    addThread(phaseIndex, phase, "reviewer", i + 1, config.model ?? phase.model ?? null, thinking, config.focus ?? null);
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
        writeFileSync(path.join(dir, "workflow.json"), JSON.stringify({ name: workflow.name, description: workflow.description, source: workflow.source, phases: workflow.phases.map((p, i) => ({ ...p, instructionsFile: p.instructionsFile ? `${i + 1}-${safe(path.basename(p.instructionsFile))}` : `phase-${i + 1}-${safe(p.name)}.md` })) }, null, 2), { mode: 0o600 });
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
                const row = this.roundRow(order.id, order.phase_index, order.round + 1);
                const check = row?.check_json ? JSON.parse(row.check_json) : null;
                if (check?.pid)
                    await this.checks.killOrphan(check.pid, check.pid_started_at);
            }
        }
        for (const order of this.orders())
            if (ACTIVE.includes(order.status))
                void this.advance(order.id).catch((error) => this.fail(order.id, error));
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
            const created = await this.worktrees.runGit(async () => {
                const fresh = await ensureBranchWorktree(order.repo, folder, branch, order.base_commit ?? undefined);
                if (fresh)
                    await copyIgnored(order.repo, folder);
                return fresh;
            });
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
                text: `Continue phase "${phase.name}" of ${latest.id}. Use the current brief and the outputs listed below.\n${phase.output === "files" ? `Put the result here: ${resources.outputWhere}` : `Commit on branch ${resources.branch} in ${member.worktree_path}`}` + `\n${inputs.map((i) => `Input from "${i.name}": ${i.kind} ${i.value}`).join("\n")}\nCall submit_work once when ready; do not call resolve_self.` })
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
    async advanceChecking(order) {
        const roundNumber = order.round + 1;
        const row = this.roundRow(order.id, order.phase_index, roundNumber);
        if (!row)
            return;
        const check = row.check_json ? JSON.parse(row.check_json) : null;
        const current = check && check.version === row.version && check.kind === row.kind;
        if (current && ["passed", "failed", "none", "setup_failed"].includes(check.status)) {
            this.store.tx(() => {
                const latest = this.find(order.id);
                if (latest.status !== "checking" || latest.phase_index !== order.phase_index || latest.round + 1 !== roundNumber)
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
            if (latest.status !== "checking" || latest.phase_index !== phaseIndex || latest.round + 1 !== roundNumber)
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
            if (next?.type === "review") {
                this.store.run("UPDATE work_orders SET round=? WHERE id=?", roundNumber, order.id);
                const latest = this.find(order.id);
                if (phase.askBeforeNext) {
                    this.waitContinue(latest, workPhaseIndex, `before "${next.name}"`, roundNumber);
                    return;
                }
                this.setStatus(latest.id, "reviewing", `Phase "${next.name}": reviewing ${result.version.slice(0, 24)}`, { phaseIndex: nextIndex, round: roundNumber, waitingAction: null });
                this.store.after(() => { void this.dispatchReviews(latest.id, nextIndex, roundNumber).catch((error) => this.fail(latest.id, error)); });
                return;
            }
            if (phase.askBeforeNext) {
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
    restartFromWorkPhase(order, workIndex, version, brief, note, members) {
        const workMember = this.implementerForPhase(order.id, workIndex);
        const payload = formatBriefUpdate({ delivery: "{{delivery}}", orderId: order.id, briefVersion: version, brief, note });
        const others = members.filter((m) => m.thread_id !== workMember?.thread_id);
        const workPhase = this.phases(order)[workIndex];
        this.store.tx(() => {
            this.checks.stopPrefix(`${order.id}-`);
            for (const d of this.store.pendingDecisions())
                if (d.work_order_id === order.id)
                    this.router.cancelDecision(d.id);
            for (const m of others) {
                for (const d of this.store.all("SELECT id FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted')", m.thread_id)) {
                    this.store.run("UPDATE deliveries SET status='cancelled' WHERE id=?", d.id);
                    this.store.emit("delivery_failed", m.thread_id, { id: d.id, status: "cancelled" });
                }
            }
            this.setStatus(order.id, "working", `Brief updated to version ${version}; redoing "${workPhase.name}" and later phases`, {
                phaseIndex: workIndex, waitingAction: null, resumeStatus: null, ended: null,
            });
            const latest = this.find(order.id);
            if (workMember) {
                this.store.run("UPDATE work_order_members SET reminders=0, retries=0 WHERE work_order_id=? AND thread_id=?", order.id, workMember.thread_id);
                this.router.createDelivery({
                    threadId: workMember.thread_id, origin: "system",
                    payload: `${payload}\n\nEarlier phases were approved under the old brief, so those approvals no longer count. Update your result for the new brief and call submit_work again.\n${this.workLocation(latest, workMember)}`,
                    reason: `brief v${version} ${order.id}`, wakeFrom: "user",
                });
            }
            this.store.emit("work_order_updated", null, { id: order.id, briefVersion: version, restart: workIndex });
        });
        this.store.after(() => { for (const m of others)
            void this.runner.stop(m.thread_id, "stopped").catch(() => { }); });
    }
    restartReviewPhase(order, reviewIndex, version, brief, note, members) {
        const oldRow = this.latestRoundRow(order.id, reviewIndex);
        const newRound = order.round + 1;
        const paused = order.status === "paused";
        this.store.tx(() => {
            this.checks.stopPrefix(`${order.id}-`);
            for (const d of this.store.pendingDecisions())
                if (d.work_order_id === order.id)
                    this.router.cancelDecision(d.id);
            for (const m of members) {
                for (const d of this.store.all("SELECT id FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted')", m.thread_id)) {
                    this.store.run("UPDATE deliveries SET status='cancelled' WHERE id=?", d.id);
                    this.store.emit("delivery_failed", m.thread_id, { id: d.id, status: "cancelled" });
                }
            }
            if (oldRow)
                this.store.run("INSERT OR REPLACE INTO work_order_rounds (work_order_id,phase_index,number,version,kind,check_json,created_at) VALUES (?,?,?,?,?,?,?)", order.id, reviewIndex, newRound, oldRow.version, oldRow.kind, oldRow.check_json, Date.now());
            this.setStatus(order.id, paused ? "paused" : "reviewing", `Brief updated to version ${version}; reviews restart`, {
                phaseIndex: reviewIndex, round: newRound, resumeStatus: paused ? "reviewing" : null, waitingAction: null, ended: null,
            });
            this.store.emit("work_order_updated", null, { id: order.id, briefVersion: version, restartReview: reviewIndex });
        });
        this.store.after(() => {
            void (async () => {
                for (const m of members)
                    if (this.runner.isBusy(m.thread_id))
                        await this.runner.stop(m.thread_id, "stopped").catch(() => { });
                const latest = this.find(order.id);
                if (latest.status === "reviewing")
                    await this.dispatchReviews(order.id, reviewIndex, newRound);
            })().catch((error) => this.fail(order.id, error));
        });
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
        const reviewPending = (threadId) => this.store.get("SELECT id FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted') AND routing_reason LIKE ? LIMIT 1", threadId, `review%${orderId} p${phaseIndex} R${round}`);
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
                const prior = this.store.get("SELECT id FROM deliveries WHERE thread_id=? AND origin='system' AND routing_reason LIKE ? LIMIT 1", member.thread_id, `review ${orderId} p${phaseIndex} R${round}%`);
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
            if (phase.askBeforeNext) {
                const next = this.phases(order)[phaseIndex + 1];
                this.waitContinue(order, phaseIndex, next ? `before "${next.name}"` : "before finishing");
                return;
            }
            this.advanceAfterCompletedPhase(order, phaseIndex);
            return;
        }
        if (order.round >= phase.rounds) {
            this.askOutOfRounds(order, phaseIndex, round);
            return;
        }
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
        return { orderId: order.id, phaseIndex: member.phase_index, kind, version, commit, snapshotDir,
            summary: note(b.summary, "summary"), testResults: note(b.testResults, "testResults"), knownGaps: note(b.knownGaps, "knownGaps"), answers };
    }
    submitWork(threadId, b, facts) {
        const order = this.find(facts.orderId);
        const nextRound = order.round + 1;
        const now = Date.now();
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
        const requested = this.store.get("SELECT 1 AS x FROM deliveries WHERE thread_id=? AND origin='system' AND status='applied' AND routing_reason LIKE ?", threadId, `% ${order.id} p${member.phase_index} R${round}`);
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
        return { orderId: order.id, phaseIndex: member.phase_index, round, version };
    }
    submitReview(threadId, b, facts) {
        const order = this.find(facts.orderId);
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
        if (order.status !== "waiting_user")
            return;
        const action = order.waiting_action;
        if (chosenId === "ignore" || outcome === "ignored")
            return; // Ignoring grants nothing, stops nothing and leaves the question for the user to revisit.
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
                    phases[reviewIndex] = { ...phase, rounds: extended };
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
        let order = this.find(b.workOrderId);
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
        if (action !== "brief")
            throw new WireError("BAD_REQUEST", "action must be brief, pause, resume or stop");
        const brief = typeof b.brief === "string" ? b.brief.trim() : "";
        if (!brief)
            throw new WireError("BAD_REQUEST", "brief is required to change the brief");
        if (brief.length > 20_000)
            throw new WireError("BAD_REQUEST", "brief is longer than 20000 characters");
        const note = typeof b.note === "string" && b.note.trim() ? b.note.trim().slice(0, 1000) : null;
        const version = Number(order.brief_version) + 1;
        this.store.run("UPDATE work_orders SET brief=?, brief_version=?, updated_at=? WHERE id=?", brief, version, Date.now(), order.id);
        const members = this.members(order.id);
        const payload = (delivery = "{{delivery}}") => formatBriefUpdate({ delivery, orderId: order.id, briefVersion: version, brief, note });
        // An earlier approval no longer counts once the brief changes. Go back to the earliest review's work phase, or restart a
        // review-first phase, unless the work is already actively at that phase or its review is being restarted below.
        const firstReviewRow = this.store.get("SELECT MIN(phase_index) AS p FROM work_order_reviews WHERE work_order_id=?", order.id);
        const firstReview = firstReviewRow && firstReviewRow.p !== null && firstReviewRow.p !== undefined ? Number(firstReviewRow.p) : null;
        if (firstReview !== null) {
            if (firstReview > 0) {
                const workIndex = firstReview - 1;
                const activeWork = order.phase_index === workIndex
                    && (["working", "fixing", "checking"].includes(order.status) || (order.status === "paused" && ["working", "fixing", "checking"].includes(String(order.resume_status))));
                const reviewingHere = order.phase_index === firstReview && (order.status === "reviewing" || (order.status === "paused" && order.resume_status === "reviewing"));
                if (!activeWork && !reviewingHere) {
                    this.restartFromWorkPhase(order, workIndex, version, brief, note, members);
                    return { workOrderId: order.id, briefVersion: version, status: this.find(order.id).status };
                }
            }
            else {
                const reviewingHere = order.phase_index === 0 && (order.status === "reviewing" || (order.status === "paused" && order.resume_status === "reviewing"));
                if (!reviewingHere) {
                    this.restartReviewPhase(order, 0, version, brief, note, members);
                    return { workOrderId: order.id, briefVersion: version, status: this.find(order.id).status };
                }
            }
        }
        if (order.status === "reviewing" || (order.status === "paused" && order.resume_status === "reviewing")) {
            const reviewIndex = order.phase_index;
            const workIndex = reviewIndex === 0 ? 0 : reviewIndex - 1;
            const oldRow = this.roundRow(order.id, workIndex, order.round) ?? this.roundRow(order.id, reviewIndex, order.round);
            const newRound = order.round + 1;
            if (oldRow) {
                this.store.run("INSERT OR REPLACE INTO work_order_rounds (work_order_id,phase_index,number,version,kind,check_json,created_at) VALUES (?,?,?,?,?,?,?)", order.id, workIndex, newRound, oldRow.version, oldRow.kind, oldRow.check_json, Date.now());
                if (reviewIndex === 0)
                    this.store.run("INSERT OR REPLACE INTO work_order_rounds (work_order_id,phase_index,number,version,kind,check_json,created_at) VALUES (?,?,?,?,?,?,?)", order.id, 0, newRound, oldRow.version, oldRow.kind, oldRow.check_json, Date.now());
            }
            this.setStatus(order.id, order.status === "paused" ? "paused" : "reviewing", `Brief updated to version ${version}; reviews restart`, {
                phaseIndex: reviewIndex, round: newRound, resumeStatus: order.status === "paused" ? "reviewing" : null, waitingAction: null,
            });
            const reviewers = this.reviewersForPhase(order.id, reviewIndex);
            for (const reviewer of reviewers) {
                for (const d of this.store.all("SELECT id FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted')", reviewer.thread_id)) {
                    this.store.run("UPDATE deliveries SET status='cancelled' WHERE id=?", d.id);
                    this.store.emit("delivery_failed", reviewer.thread_id, { id: d.id, status: "cancelled" });
                }
            }
            const workMember = this.implementerForPhase(order.id, reviewIndex > 0 ? reviewIndex - 1 : 0);
            if (workMember)
                this.router.createDelivery({ threadId: workMember.thread_id, origin: "system", payload: payload(), reason: `brief v${version} ${order.id}`, wakes: false });
            this.store.after(() => {
                void (async () => {
                    for (const reviewer of reviewers) {
                        if (this.runner.isBusy(reviewer.thread_id))
                            await this.runner.stop(reviewer.thread_id, "stopped").catch(() => { });
                    }
                    const latest = this.find(order.id);
                    if (latest.status === "reviewing")
                        await this.dispatchReviews(order.id, reviewIndex, newRound);
                })().catch((error) => this.fail(order.id, error));
            });
            return { workOrderId: order.id, briefVersion: version, status: this.find(order.id).status };
        }
        if (order.status === "done") {
            for (const member of members) {
                const thread = this.store.threadRow(member.thread_id);
                if (thread?.state === "resolved")
                    this.store.setThreadState(member.thread_id, "idle");
            }
            const firstWork = this.phases(order).findIndex((p) => p.type === "work");
            const phaseIndex = firstWork >= 0 ? firstWork : 0;
            const firstPhase = this.phases(order)[phaseIndex];
            this.setStatus(order.id, firstPhase.type === "review" ? "reviewing" : "working", `Brief updated to version ${version}; reopened`, { phaseIndex, round: firstPhase.type === "review" ? 1 : 0, waitingAction: null, ended: null });
            const work = this.implementerForPhase(order.id, phaseIndex);
            for (const member of members)
                this.router.createDelivery({ threadId: member.thread_id, origin: "system", payload: payload(), reason: `brief v${version} ${order.id}`, wakes: member.thread_id === work?.thread_id, wakeFrom: "user" });
            this.store.after(() => { void this.advance(order.id).catch((error) => this.fail(order.id, error)); });
            return { workOrderId: order.id, briefVersion: version, status: this.find(order.id).status };
        }
        if (order.status === "waiting_user") {
            for (const d of this.store.pendingDecisions())
                if (d.work_order_id === order.id)
                    this.router.cancelDecision(d.id);
            const current = this.phases(order)[order.phase_index];
            const workIndex = current.type === "work" ? order.phase_index : Math.max(0, order.phase_index - 1);
            const target = this.phases(order)[workIndex];
            this.setStatus(order.id, target.type === "review" ? "reviewing" : "working", `Brief updated to version ${version}`, {
                phaseIndex: workIndex, waitingAction: null, resumeStatus: null,
            });
            order = this.find(order.id);
        }
        if (order.status === "checking" || (order.status === "paused" && order.resume_status === "checking")) {
            const workIndex = order.phase_index;
            const paused = order.status === "paused";
            this.checks.stopPrefix(`${order.id}-p${workIndex}-`);
            this.setStatus(order.id, paused ? "paused" : "working", `Brief updated to version ${version}; the work restarts`, {
                phaseIndex: workIndex, waitingAction: null, resumeStatus: paused ? "working" : null,
            });
            const member = this.implementerForPhase(order.id, workIndex);
            if (member) {
                this.router.createDelivery({
                    threadId: member.thread_id, origin: "system",
                    payload: `${payload()}\n\nThe brief changed while a check was running. That check is abandoned; make sure the work covers the new version, update your result, and call submit_work.\n${this.workLocation(order, member)}`,
                    reason: `brief v${version} ${order.id}`, wakes: !paused, wakeFrom: "user",
                });
            }
            return { workOrderId: order.id, briefVersion: version, status: this.find(order.id).status };
        }
        const currentPhase = this.phases(order)[order.phase_index];
        const workPhaseIndex = currentPhase.type === "work" ? order.phase_index : Math.max(0, order.phase_index - 1);
        const workMember = this.implementerForPhase(order.id, workPhaseIndex);
        for (const member of members) {
            const isCurrentWork = member.thread_id === workMember?.thread_id && ["working", "fixing", "paused"].includes(this.find(order.id).status);
            this.router.createDelivery({
                threadId: member.thread_id, origin: "system",
                payload: isCurrentWork ? `${payload()}\n\nThe brief changed. Make sure the work covers the new version, update your result, and call submit_work.\n${this.workLocation(this.find(order.id), workMember)}` : payload(),
                reason: `brief v${version} ${order.id}`, wakes: isCurrentWork, wakeFrom: "user",
            });
        }
        if (order.status === "checking")
            this.store.after(() => { void this.advance(order.id).catch((error) => this.fail(order.id, error)); });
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
    onMemberFailure(threadId, reason) {
        const found = this.roleOf(threadId);
        if (!found)
            return;
        const order = this.store.get("SELECT * FROM work_orders WHERE id=?", found.orderId);
        if (!order || TERMINAL.includes(order.status) || order.status === "waiting_user")
            return;
        if (!this.expectedSubmission(order, found.member))
            return;
        this.store.tx(() => {
            const latest = this.find(order.id);
            if (TERMINAL.includes(latest.status) || latest.status === "waiting_user")
                return;
            const member = this.roleOf(threadId).member;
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
            leftovers = readdirSync(path.join(this.paths.dir, "deliver", "checks")).filter((name) => name.startsWith(`${order.id}-`));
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
    activeWork() { return this.checks.busy() || !!this.store.get("SELECT 1 AS x FROM work_orders WHERE status IN ('working','checking','reviewing','fixing') LIMIT 1"); }
    blocksUpdate() { return this.checks.busy() || !!this.store.get("SELECT 1 AS x FROM work_orders WHERE status='checking' LIMIT 1"); }
    dispose() { this.checks.dispose(); }
}
