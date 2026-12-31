import { closeSync, chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createServer, connect } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureProjectDirs, isInside, projectPaths, realOrSelf } from "../config/paths.js";
import { pidAlive } from "../db/index-db.js";
import { Store } from "../db/store.js";
import { formatSystem } from "../protocol/relay.js";
import { parsePalette } from "../protocol/palette.js";
import { LineDecoder, PROTOCOL, VERSION, WireError, workOf } from "../protocol/wire.js";
import { RexReconciler } from "../rex/reconciler.js";
import { createRepo, firstCommitProblem, inspectRepo, previewFirstCommit } from "../git/worktrees.js";
import { checkedPath, stageArtifact } from "./artifacts.js";
import { allowedRoots, DEFAULT_TIMINGS, threadRoots } from "./core.js";
import { JobManager } from "./jobs.js";
import { DeliveryManager } from "./deliver.js";
import { listMemory, readMemoryIndex, retireMemory, updateMemory } from "./memory.js";
import { LEVELS, modelName, Router, shortened, text } from "./router.js";
import { outsideAgentFor, parseLearnedApis, parseModelCatalog, parseModelCost, piDefaultFromSettings } from "./outside.js";
import { Scheduler } from "./scheduler.js";
import { UpdateWatch } from "./update-watch.js";
import { killGroup, killProcess, Logger, pidStartedAt, sameProcess } from "./util.js";
import { WorkerRunner } from "./worker-runner.js";
import { LogWriter } from "./log-writer.js";
import { buildReport } from "./report.js";
import { parseAction, WorktreeManager, worktreeOf } from "./worktree-manager.js";
const COORDINATOR_OPS = new Set(["get_snapshot", "get_thread", "set_stream_detail", "record_chat_message", "start_task", "route_message", "reply_thread",
    "answer_decision", "decision_text", "stop_task", "retry_task", "set_thread_model", "resolve_task", "inspect_task", "list_tasks", "list_messages", "stop_job", "job_output",
    "attach_context", "pin_artifact", "update_memory", "retire_memory", "update_progress", "open_rex_view", "close_overview", "close_viewers", "ack_events", "ack_wakes", "set_palette", "set_project", "set_model_catalog", "shutdown", "restart_now", "check_worktree", "init_repo", "finish_worktree", "write_logs",
    "preview_delivery", "confirm_start_card", "deliver", "update_delivery", "delivery_status", "deliver_pause", "deliver_resume", "deliver_stop", "deliver_merge", "project_report"]);
const WORKER_OPS = new Set(["worker_checklist", "worker_post", "worker_decision", "worker_react", "worker_list_peers", "worker_peer_send",
    "worker_publish_artifact", "worker_resolve", "worker_no_reply", "worker_close_decision", "worker_update_memory", "worker_retire_memory", "worker_start_job", "worker_list_jobs",
    "worker_job_output", "worker_stop_job", "worker_dialog", "worker_unshowable", "worker_screen", "get_worker_context", "worker_submit_work", "worker_submit_review"]);
const READ_OPS = new Set(["get_snapshot", "get_thread", "set_stream_detail", "inspect_task", "list_tasks", "list_messages", "job_output", "worker_list_peers",
    "worker_list_jobs", "worker_job_output", "worker_dialog", "worker_screen", "get_worker_context", "open_rex_view", "close_overview", "close_viewers", "ack_events", "set_palette", "shutdown", "restart_now", "check_worktree", "init_repo", "write_logs", "preview_delivery", "delivery_status"]);
/** What a Pi that leaves may still ask of a supervisor that is ending. */
const PARTING_OPS = new Set(["ack_events", "close_viewers"]);
/** What a coordinator that was away has to hear about. The rest is in the snapshot. */
const MISSED = ["worker_update", "decision_requested", "decision_text_reply", "thread_state_changed", "thread_reopened", "thread_resolved", "worktree_finished", "peer_message", "work_order_attention"];
export class Daemon {
    options;
    paths;
    log;
    timings;
    store;
    router;
    runner;
    jobs;
    scheduler;
    worktrees;
    deliver;
    logs;
    rex;
    server;
    clients = new Set();
    idleSince = Date.now();
    updates;
    /** Held by the operating system for as long as this process lives, so it cannot be left behind or taken twice. */
    guard;
    /** Requests being carried out, apart from the workers', which may wait for the user. */
    requests = 0;
    /** The user ends the project's work. */
    ending = false;
    replacing = false;
    /** The database is closed. */
    finished = false;
    /** The panes were closed with the project, so one that comes back late has to go too. */
    panesClosed = false;
    closingPanes;
    idleTimer;
    closing;
    /** `successor`: this supervisor made way for an update, and there is work or someone waiting for the next one. */
    onClosed;
    constructor(options) {
        this.options = options;
        this.paths = projectPaths(options.projectsRoot, options.projectId);
        this.log = new Logger(this.paths.log);
        this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
        this.updates = new UpdateWatch(options.build, this.timings.updateSettleMs);
    }
    // Startup ------------------------------------------------------------------------------------------------------------------------
    async start() {
        ensureProjectDirs(this.paths);
        this.lock();
        try {
            await this.clearStaleSocket();
            this.store = new Store(this.paths.db, this.options.projectId);
            this.store.projectRow();
            const core = {
                store: this.store, paths: this.paths, log: this.log, timings: this.timings, piBin: this.options.piBin, agentDir: this.options.agentDir,
                workerBridge: this.options.workerBridge,
                ephemeral: (threadId, frame) => this.ephemeral(threadId, frame),
                hasDetailedViewer: (threadId) => [...this.clients].some((c) => c.detailed.has(threadId)),
                wake: () => this.scheduler?.wake(),
                held: () => this.held(),
                prepareFolder: async (threadId) => {
                    if (this.deliver?.roleOf(threadId))
                        return this.deliver.workerEnv(threadId);
                    await this.worktrees.ready(threadId);
                    return this.worktrees.workerEnv(threadId);
                },
            };
            this.router = new Router(core);
            this.runner = new WorkerRunner(core, this.router);
            this.jobs = new JobManager(core, this.router);
            this.logs = new LogWriter(this.store, this.paths);
            this.worktrees = new WorktreeManager(core, this.router, this.runner);
            this.deliver = new DeliveryManager(core, this.router, this.runner, this.worktrees);
            this.worktrees.onDiscard = (threadId) => this.deliver.onWorktreeDiscarded(threadId);
            this.deliver.outside = (model) => this.outsideFor(model);
            this.deliver.defaultModel = (cwd) => this.defaultModel(cwd);
            this.runner.delivery = this.deliver;
            this.router.delivery = this.deliver;
            this.router.workOrderChoice = (decision, outcome, chosenId, chosenLabel) => this.deliver.onDecision(decision, outcome, chosenId, chosenLabel);
            this.router.worktreeChoice = (threadId, answer) => this.worktrees.choose(threadId, parseAction(answer));
            this.router.outside = (cwd, model) => this.outsideFor(model ?? this.defaultModel(cwd));
            this.rex = new RexReconciler({
                node: process.execPath, script: this.options.viewerScript, hostModules: this.options.hostModules,
                args: ["--project", this.options.projectId, "--projects-root", this.options.projectsRoot],
            }, (message) => this.log.write(message), {
                load: () => JSON.parse(this.store.state("rex_views") ?? "{}"),
                save: (views) => this.store.tx(() => this.store.setState("rex_views", JSON.stringify(views))),
            }, (proc) => this.trackRexEvents(proc));
            this.store.onEvents = (events) => this.broadcast(events);
            await this.recover();
            this.grandfatherOutside();
            this.scheduler = new Scheduler(core, this.runner);
            await this.retireHousekeeping();
            await this.listen();
        }
        catch (error) {
            this.unlock();
            throw error;
        }
        this.worktrees.resume();
        await this.deliver.resume();
        this.scheduler.wake();
        this.idleTimer = setInterval(() => this.checkIdle(), Math.max(50, Math.min(2000, this.timings.idleExitMs / 4, this.timings.updateSettleMs / 2)));
        this.log.write(`supervisor ${VERSION} started, pid ${process.pid}`);
    }
    lock() {
        // The file below says who serves the project, and earlier versions know only that. But two processes can both find it stale,
        // and the second one would remove the lock the first has just made. This one cannot be stale.
        const guard = new DatabaseSync(path.join(this.paths.run, "supervisor.guard"));
        try {
            guard.exec("BEGIN EXCLUSIVE");
        }
        catch {
            guard.close();
            throw new Error("Supervisor already running");
        }
        this.guard = guard;
        const record = JSON.stringify({ pid: process.pid, pidStartedAt: pidStartedAt(process.pid), startedAt: Date.now(), version: VERSION, protocol: PROTOCOL, socketPath: this.paths.socket });
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = openSync(this.paths.lock, "wx", 0o600);
                writeSync(fd, record);
                closeSync(fd);
                return;
            }
            catch (error) {
                if (error.code !== "EEXIST")
                    throw error;
                let holder = {};
                try {
                    holder = JSON.parse(readFileSync(this.paths.lock, "utf8"));
                }
                catch {
                    // Another process may be between creating and writing the file.
                    if (Date.now() - statSync(this.paths.lock).mtimeMs < 2000)
                        throw new Error("Another supervisor is starting");
                }
                if (holder.pidStartedAt ? sameProcess(holder.pid, holder.pidStartedAt) : pidAlive(holder.pid))
                    throw new Error(`Supervisor already running (pid ${holder.pid})`);
                rmSync(this.paths.lock, { force: true });
            }
        }
        throw new Error("Could not take the supervisor lock");
    }
    unlock() {
        try {
            if (JSON.parse(readFileSync(this.paths.lock, "utf8")).pid === process.pid)
                rmSync(this.paths.lock, { force: true });
        }
        catch { }
        this.guard?.close();
        this.guard = undefined;
    }
    async clearStaleSocket() {
        const file = this.paths.socket;
        const dir = path.dirname(file);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const info = statSync(dir);
        if (process.getuid && info.uid !== process.getuid())
            throw new Error(`${dir} belongs to another user`);
        chmodSync(dir, 0o700);
        if (!existsSync(file))
            return;
        const code = await new Promise((resolve) => {
            const probe = connect(file);
            const timer = setTimeout(() => { probe.destroy(); resolve("TIMEOUT"); }, 500);
            probe.once("connect", () => { clearTimeout(timer); probe.destroy(); resolve("ALIVE"); });
            probe.once("error", (error) => { clearTimeout(timer); resolve(error.code ?? "UNKNOWN"); });
        });
        if (code === "ENOENT")
            return;
        if (code !== "ECONNREFUSED")
            throw new Error(`Another process answers on ${file} (${code})`);
        rmSync(file, { force: true });
    }
    trackRexEvents(proc) {
        if (!this.store || this.finished)
            return;
        try {
            this.store.tx(() => proc
                ? this.store.setState("rex_events_process", JSON.stringify({ pid: proc.pid, pid_started_at: proc.startedAt }))
                : this.store.run("DELETE FROM project_state WHERE key = 'rex_events_process'"));
        }
        catch { }
    }
    /** Runs before any client can connect. Nothing interrupted is rerun automatically. */
    async recover() {
        const { store } = this;
        const live = store.all("SELECT * FROM runs WHERE status IN ('starting','running')");
        const processes = [...store.all("SELECT pid, pid_started_at FROM worker_processes"), ...live];
        await Promise.all(processes.filter((p) => sameProcess(p.pid, p.pid_started_at)).map((p) => killGroup(p.pid)));
        let rexEvents = {};
        try {
            rexEvents = JSON.parse(store.state("rex_events_process") ?? "{}");
        }
        catch { }
        if (rexEvents.pid)
            await killProcess(rexEvents.pid, rexEvents.pid_started_at ?? null);
        store.tx(() => {
            store.run("DELETE FROM worker_processes");
            store.run("DELETE FROM project_state WHERE key = 'rex_events_process'");
            for (const run of live) {
                store.run("UPDATE runs SET status='interrupted', ended_at=?, stop_reason='supervisor restarted' WHERE id=?", Date.now(), run.id);
                if (store.threadRow(run.thread_id).state !== "resolved")
                    store.setThreadState(run.thread_id, "interrupted", { error: "The supervisor stopped during this run." });
            }
            for (const thread of store.all("SELECT id, state FROM threads WHERE state IN ('running','stopping')"))
                store.setThreadState(thread.id, thread.state === "stopping" ? "stopped" : "interrupted");
            for (const d of store.pendingDecisions())
                if (d.source === "rpc_ui") {
                    this.router.cancelDecision(d.id);
                    if (store.threadRow(d.thread_id).state === "waiting_user")
                        store.setThreadState(d.thread_id, "interrupted");
                }
            // Older supervisors could leave an answered question marked as waiting indefinitely.
            for (const t of store.all("SELECT id FROM threads WHERE state='waiting_user'"))
                if (!store.pendingDecisions(t.id).length)
                    store.setThreadState(t.id, "idle");
            store.run("UPDATE deliveries SET status='queued' WHERE status='accepted'");
        });
        this.jobs.adopt();
    }
    listen() {
        return new Promise((resolve, reject) => {
            const server = createServer((socket) => this.accept(socket));
            server.once("error", reject);
            const mask = process.umask(0o177);
            server.listen(this.paths.socket, () => { chmodSync(this.paths.socket, 0o600); resolve(); });
            process.umask(mask);
            this.server = server;
        });
    }
    // Clients --------------------------------------------------------------------------------------------------------------------------
    accept(socket) {
        const client = { socket, detailed: new Set() };
        this.clients.add(client);
        const decoder = new LineDecoder((line) => { void this.receive(client, line); });
        socket.on("data", (chunk) => decoder.push(chunk));
        socket.on("error", () => { });
        socket.on("close", () => {
            this.clients.delete(client);
            this.idleSince = Date.now();
            if (client.palette)
                this.sharePalette();
            if (client.role === "viewer" && client.scope && ![...this.clients].some((c) => c.role === "viewer" && c.scope === client.scope))
                this.rex.detached(client.scope, client.rexBlock);
        });
    }
    async receive(client, line) {
        let request;
        try {
            request = JSON.parse(line);
        }
        catch {
            return;
        }
        const { v, op, reqId, ...body } = request;
        const reply = (record) => { if (!client.socket.destroyed)
            client.socket.write(JSON.stringify({ v: PROTOCOL, type: "response", reqId, ...record }) + "\n"); };
        const counted = client.role !== "worker" && op !== "shutdown" && op !== "restart_now";
        if (counted)
            this.requests++;
        try {
            if (this.finished || (this.closing && !(client.role === "coordinator" && PARTING_OPS.has(op))))
                throw new WireError("RESTARTING", "The project supervisor is closing or restarting. Nothing was done. Try again in a moment.");
            if (typeof reqId !== "string" || typeof op !== "string")
                throw new WireError("BAD_REQUEST", "op and reqId are required");
            if (v !== PROTOCOL)
                throw new WireError("PROTOCOL_MISMATCH", `Supervisor speaks protocol ${PROTOCOL}, client sent ${v}`, { version: VERSION, protocol: PROTOCOL });
            if (op === "hello")
                return reply({ ok: true, data: this.hello(client, body) });
            if (!client.role)
                throw new WireError("BAD_REQUEST", "Send hello first");
            if (!(client.role === "worker" ? WORKER_OPS : COORDINATOR_OPS).has(op))
                throw new WireError("BAD_REQUEST", `${op} is not available to a ${client.role}`);
            const git = await this.readGit(client, op, body);
            const data = READ_OPS.has(op) ? await this.handle(client, op, body, git) : this.store.idempotent(reqId, op, body, () => this.handle(client, op, body, git));
            reply({ ok: true, data: data ?? null });
        }
        catch (error) {
            const wire = error instanceof WireError ? error : new WireError("INTERNAL_ERROR", error.message);
            if (wire.code === "INTERNAL_ERROR")
                this.log.write(`${op}: ${error.stack}`);
            const escalation = wire.code === "PEER_LOOP_LIMIT" ? wire.data?.deliveryEscalation : undefined;
            if (escalation) {
                try {
                    const order = this.deliver.find(escalation.orderId);
                    this.store.tx(() => this.deliver.peerEscalate(order, escalation.fromId, escalation.toId));
                }
                catch { }
            }
            reply({ ok: false, error: { code: wire.code, message: wire.message, data: wire.data } });
        }
        finally {
            if (counted)
                this.requests--;
        }
    }
    hello(client, body) {
        if (!["coordinator", "viewer", "worker"].includes(body.role))
            throw new WireError("BAD_REQUEST", "Unknown role");
        if (body.projectId !== this.options.projectId)
            throw new WireError("NOT_FOUND", "This supervisor serves another project");
        if (body.role === "worker") {
            const threadId = this.runner.threadForToken(String(body.token ?? ""));
            if (!threadId)
                throw new WireError("BAD_REQUEST", "Unknown worker token");
            client.role = "worker";
            client.threadId = threadId;
            return { version: VERSION, protocol: PROTOCOL, threadId };
        }
        client.role = body.role;
        client.scope = body.scope ?? "project";
        client.rexBlock = body.rexBlock || undefined;
        if (body.detailed && client.scope)
            client.detailed.add(client.scope);
        if (body.role === "coordinator") {
            this.rex.setCoordinator(body.rexBin || this.options.rexBin, body.rexBlock || undefined);
            this.store.tx(() => this.store.setState("coordinator_trusted", body.projectTrusted ? "1" : "0"));
        }
        else if (body.returning && this.panesClosed)
            setImmediate(() => this.closeViewers((c) => c === client));
        else
            this.rex.attached(client.scope, client.rexBlock);
        const after = body.role === "coordinator" ? Number(body.afterSeq ?? this.store.state("coordinator_seq") ?? 0) : body.afterSeq;
        // `build` also says that this supervisor notices updates itself. What a client reports about versions never restarts it.
        return { version: VERSION, protocol: PROTOCOL, build: this.options.build ?? VERSION, snapshot: this.snapshot(), ...(body.role === "viewer" ? { palette: this.palette() } : {}), missed: after === undefined ? [] : this.store.eventsAfter(Number(after), MISSED).filter((e) => e.type !== "decision_requested" || e.payload.source !== "worktree" || this.store.get("SELECT status FROM decisions WHERE id=?", e.payload.id)?.status === "pending") };
    }
    broadcast(events) {
        // tool_call records are high-frequency and record-only: broadcasting each would refresh every connected
        // client's whole snapshot per call. The thread tab's live stream already shows calls as they happen; the
        // records reach panes on their next refresh and in /project report.
        const live = events.filter((event) => event.type !== "tool_call");
        if (!live.length)
            return;
        const frames = live.map((event) => JSON.stringify({ v: PROTOCOL, ...event }) + "\n").join("");
        for (const client of this.clients)
            if (client.role === "coordinator" || client.role === "viewer")
                client.socket.write(frames);
        this.scheduler?.wake();
    }
    /** The colors of the newest coordinator that sent any. After a takeover the old Pi may still be connected. */
    palette() { return [...this.clients].filter((c) => c.palette).at(-1)?.palette ?? null; }
    sharedPalette = "null";
    /** Tells open panes, and only them, when the colors differ from the last ones sent. */
    sharePalette() {
        const palette = this.palette(), key = JSON.stringify(palette);
        if (key === this.sharedPalette)
            return;
        this.sharedPalette = key;
        for (const c of this.clients)
            if (c.role === "viewer")
                c.socket.write(JSON.stringify({ v: PROTOCOL, ephemeral: true, type: "palette", palette }) + "\n");
    }
    ephemeral(threadId, frame) {
        let line;
        for (const client of this.clients) {
            if (!client.detailed.has(threadId) || client.socket.writableLength > 512 * 1024)
                continue;
            client.socket.write(line ??= JSON.stringify({ v: PROTOCOL, ephemeral: true, threadId, ...frame }) + "\n");
        }
    }
    // Views -----------------------------------------------------------------------------------------------------------------------------
    modelCatalog() { return parseModelCatalog(this.store.state("model_catalog")); }
    learnedApis() { return parseLearnedApis(this.store.state("model_apis")); }
    piDefaultModel(cwd) {
        const root = this.store.projectRow().workspace_root;
        const trusted = this.store.state("coordinator_trusted") === "1" && isInside(realOrSelf(cwd), realOrSelf(root));
        return piDefaultFromSettings(this.options.agentDir, cwd, trusted) ?? this.store.state("pi_default_model") ?? null;
    }
    defaultModel(cwd) {
        return this.store.projectRow().default_model ?? this.piDefaultModel(cwd);
    }
    outsideFor(model) {
        return outsideAgentFor(model, this.modelCatalog(), this.learnedApis());
    }
    acked(threadId) { return this.store.state(`outside_ack:${threadId}`) === "1"; }
    markAcked(threadId) { this.store.setState(`outside_ack:${threadId}`, "1"); }
    /** Threads that already existed before this version keep working without being asked again. */
    grandfatherOutside() {
        const project = this.store.projectRow();
        let piDefault;
        for (const t of this.store.all("SELECT * FROM threads")) {
            if (this.acked(t.id) || !this.store.get("SELECT 1 AS x FROM runs WHERE thread_id=? LIMIT 1", t.id))
                continue;
            const model = t.model ?? project.default_model ?? (piDefault ??= this.piDefaultModel(t.cwd));
            if (this.outsideFor(model))
                this.markAcked(t.id);
        }
    }
    /** Adds the provider name when a thread runs on an outside agent, so panes and the coordinator can say so. */
    threadViews(threads) {
        const project = this.store.projectRow();
        const catalog = this.modelCatalog(), learned = this.learnedApis();
        let piDefault;
        return threads.map((t) => {
            const model = t.model ?? project.default_model ?? (piDefault ??= this.piDefaultModel(t.cwd ?? project.workspace_root));
            return { ...t, outsideAgent: outsideAgentFor(model, catalog, learned)?.provider ?? null, currentTool: this.runner.currentTool(t.id) };
        });
    }
    snapshot() {
        const { store } = this;
        return {
            seq: store.seq(), version: VERSION, project: store.project(this.paths.dir), threads: this.threadViews(store.threads()),
            decisions: store.pendingDecisions().map((d) => store.decisionView(d)),
            artifacts: store.latestArtifacts().map((a) => store.artifactView(a, this.paths.objects)),
            jobs: this.jobs.running().map((j) => store.jobView(j)), deliveries: store.deliveryViews(), memory: listMemory(this.paths),
            pendingWakes: store.pendingWakes(), progress: store.progress(), workOrders: this.deliver.views(), workflows: this.deliver.catalog(),
            rexAvailable: this.rex.available, coordinatorAttached: [...this.clients].some((c) => c.role === "coordinator"),
            restart: this.updates.pending ? { holding: this.runner.activeThreads(), problem: this.updates.problem } : null,
        };
    }
    detail(threadId, limit = 200) {
        const { store } = this;
        return {
            thread: this.threadViews(store.threads(threadId))[0], timeline: this.router.timeline(threadId, limit),
            decisions: store.pendingDecisions(threadId).map((d) => store.decisionView(d)),
            jobs: store.all("SELECT * FROM jobs WHERE thread_id=? ORDER BY started_at DESC LIMIT 20", threadId).map((j) => store.jobView(j)),
            artifacts: store.latestArtifacts().filter((a) => a.producer_thread_id === threadId).map((a) => store.artifactView(a, this.paths.objects)),
            notice: store.state(`notice:${threadId}`) || null,
        };
    }
    // Operations --------------------------------------------------------------------------------------------------------------------------
    /** Git takes a moment, so whatever an operation needs to know from it is read before the operation's transaction starts. */
    async readGit(client, op, b) {
        if (op === "deliver")
            return { delivery: await this.deliver.precheckDelivery(b) };
        if (op === "preview_delivery")
            return { delivery: await this.deliver.precheckPreview(b) };
        if (op === "worker_submit_work")
            return { workOrderFacts: await this.deliver.precheckSubmitWork(client.threadId, b) };
        if (op === "worker_submit_review")
            return { workOrderFacts: await this.deliver.precheckSubmitReview(client.threadId, b) };
        if (op === "start_task" && b.worktree) {
            const repo = await inspectRepo(this.taskFolder(b.cwd));
            if (repo.state !== "ready")
                throw new WireError("NEEDS_GIT", `${repo.root} ${repo.state === "none" ? "is not a Git repository" : "has no commit yet"}, so a thread cannot get its own worktree there`);
            return { repo: repo.root };
        }
        const id = op === "worker_resolve" ? client.threadId : op === "resolve_task" && b.resolved !== false ? this.store.requireThread(b.threadId).id : null;
        return id && this.store.threadRow(id)?.state !== "resolved" ? { work: await this.worktrees.work(id) } : {};
    }
    taskFolder(cwd) {
        const root = this.store.projectRow().workspace_root;
        return checkedPath(String(cwd ?? root), root, allowedRoots(this.store));
    }
    /** Mutating operations run synchronously inside the idempotency transaction; slow follow-up work is scheduled with store.after. */
    handle(client, op, b, git = {}) {
        if (client.role === "worker")
            return this.handleWorker(client.threadId, op, b, git);
        const { store, router } = this;
        const role = client.role;
        switch (op) {
            case "get_snapshot": return this.snapshot();
            case "preview_delivery": {
                if (!git.delivery)
                    throw new WireError("INTERNAL_ERROR", "The delivery workflow was not checked");
                return this.deliver.preview(b, git.delivery);
            }
            case "confirm_start_card": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can approve a start card");
                return this.deliver.confirmStartCard(b);
            }
            case "deliver": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can start a delivery");
                if (!git.delivery)
                    throw new WireError("INTERNAL_ERROR", "The delivery workflow was not checked");
                return this.deliver.create(b, git.delivery);
            }
            case "update_delivery": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can update a delivery");
                return this.deliver.update(b);
            }
            case "delivery_status": return this.deliver.status(b.workOrderId);
            case "deliver_pause": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can pause a delivery");
                return this.deliver.pause(b.workOrderId);
            }
            case "deliver_resume": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can resume a delivery");
                return this.deliver.resumeOrder(b.workOrderId);
            }
            case "deliver_stop": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can stop a delivery");
                return this.deliver.stop(b.workOrderId);
            }
            case "deliver_merge": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can merge a delivery");
                return this.deliver.mergeFromCommand(b.workOrderId);
            }
            case "get_thread": return this.detail(store.requireThread(b.threadId).id);
            case "set_stream_detail": {
                const id = store.requireThread(b.threadId).id;
                if (!b.detailed) {
                    client.detailed.delete(id);
                    return { items: [] };
                }
                client.detailed.add(id);
                void this.runner.sendStats(id);
                return { items: this.runner.stream(id) };
            }
            case "set_palette": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator shares its theme");
                client.palette = parsePalette(b.palette);
                this.sharePalette();
                return {};
            }
            case "ack_events": {
                if (role === "coordinator" && Number(b.seq) > Number(store.state("coordinator_seq") ?? 0))
                    store.tx(() => store.setState("coordinator_seq", String(Number(b.seq))));
                return {};
            }
            case "ack_wakes": {
                const wakes = Array.isArray(b.wakes)
                    ? b.wakes.map((w) => ({ threadId: String(w.threadId ?? ""), at: Number.isFinite(Number(w.at)) ? Number(w.at) : null }))
                    : Array.isArray(b.threadIds) ? b.threadIds.map((id) => ({ threadId: String(id), at: null })) : [];
                store.tx(() => store.clearWakes(wakes));
                return { cleared: wakes };
            }
            case "record_chat_message": {
                if (!["user", "coordinator"].includes(b.author))
                    throw new WireError("BAD_REQUEST", "Unknown author");
                return router.recordMessage({ author: b.author, text: String(b.text ?? ""), images: b.images });
            }
            case "start_task": {
                const result = router.startTask(b, git.repo ? (id, title, cwd) => this.worktrees.plan(id, title, cwd, git.repo) : undefined);
                const project = store.projectRow();
                if (b.outsideConfirmed === true && this.outsideFor(b.model ?? this.defaultModel(store.threadRow(result.threadId).cwd)))
                    this.markAcked(result.threadId);
                return { ...result, worktree: !!git.repo, model: b.model ?? project.default_model ?? null, thinkingLevel: b.thinkingLevel ?? project.default_thinking };
            }
            case "check_worktree": return inspectRepo(this.taskFolder(b.cwd)).then(async (repo) => {
                const preview = repo.state === "ready" ? null : await previewFirstCommit(repo.root);
                return { ...repo, changed: repo.changed.slice(0, 50), changedCount: repo.changed.length, files: preview?.files ?? 0, problem: preview && firstCommitProblem(repo.root, preview) };
            });
            case "init_repo": return inspectRepo(this.taskFolder(b.cwd)).then(async (repo) => {
                if (repo.state === "ready")
                    return {};
                const problem = firstCommitProblem(repo.root, await previewFirstCommit(repo.root));
                if (problem)
                    throw new WireError("BAD_REQUEST", problem);
                await createRepo(repo.root);
                return {};
            });
            case "finish_worktree": {
                const thread = store.requireThread(b.threadId);
                const activeDelivery = this.deliver.activeOrderForThread(thread.id);
                if (activeDelivery)
                    throw new WireError("BAD_REQUEST", `${thread.id} belongs to active delivery ${activeDelivery.id} (${activeDelivery.status}). Finish or stop the delivery instead.`);
                const message = router.message(b.userMessageId);
                if (message.author !== "user")
                    throw new WireError("BAD_REQUEST", "userMessageId must be the user's own message");
                const action = parseAction(String(b.action));
                const branch = store.threads(thread.id)[0].worktree?.branch;
                if (action !== "keep")
                    router.requireApproval({ id: "", thread_id: thread.id, question: `${action === "merge" ? "Merge" : "Delete"} branch ${branch} of ${thread.id} · ${thread.title}` }, message, [action, `${action} it`, `please ${action}`], action, b.confirmed);
                if (this.runner.isBusy(thread.id) && action !== "keep")
                    throw new WireError("BAD_REQUEST", `${thread.id} is still working. Wait until it is done, or stop it first`);
                this.worktrees.choose(thread.id, action, true);
                return { threadId: thread.id, title: thread.title, action };
            }
            case "route_message": return router.routeMessage(b);
            case "reply_thread": return router.replyThread(b);
            case "answer_decision": return router.answerDecision(b, role, (decision, response) => this.runner.answerDialog(decision, response));
            case "decision_text": return router.textForDialog(b);
            case "stop_task": {
                const thread = store.requireThread(b.threadId);
                if (thread.state === "resolved")
                    throw new WireError("TARGET_RESOLVED", `${thread.id} is already resolved`);
                const jobs = this.jobs.running(thread.id).map((j) => j.id);
                store.after(() => {
                    void this.runner.stop(thread.id, "stopped");
                    if (b.jobs)
                        for (const id of jobs)
                            void this.jobs.stop(id);
                });
                return { threadId: thread.id, title: thread.title, runningJobs: b.jobs ? [] : jobs };
            }
            case "retry_task": {
                const thread = store.requireThread(b.threadId);
                if (this.runner.isBusy(thread.id))
                    throw new WireError("BAD_REQUEST", `${thread.id} is already running`);
                const model = b.model ? modelName(b.model) : thread.model;
                const outside = this.outsideFor(model ?? this.defaultModel(thread.cwd));
                if (outside && !this.acked(thread.id) && b.outsideConfirmed !== true)
                    throw new WireError("NEEDS_CONFIRM", outside.notice, { outside });
                if (outside && b.outsideConfirmed === true)
                    this.markAcked(thread.id);
                if (b.model)
                    store.run("UPDATE threads SET model=?, model_reason=NULL, rev=rev+1 WHERE id=?", model, thread.id);
                this.retry(thread, "user");
                return { threadId: thread.id, title: thread.title };
            }
            case "set_thread_model": {
                const thread = store.requireThread(b.threadId);
                // A viewer pane is the user's own keyboard, so its command needs no chat message. A coordinator must cite the user's words.
                if (role !== "viewer") {
                    if (!b.userMessageId)
                        throw new WireError("BAD_REQUEST", "userMessageId is required");
                    if (router.message(b.userMessageId).author !== "user")
                        throw new WireError("BAD_REQUEST", "userMessageId must be the user's own message");
                }
                if (!b.model && !b.thinkingLevel)
                    throw new WireError("BAD_REQUEST", "Give a model, a thinkingLevel, or both");
                const model = b.model ? (b.model === "default" ? null : modelName(b.model)) : thread.model;
                const level = b.thinkingLevel ?? thread.thinking_level;
                if (!LEVELS.includes(level))
                    throw new WireError("BAD_REQUEST", `Unknown thinking level ${level}`);
                const outside = this.outsideFor(model ?? this.defaultModel(thread.cwd));
                if (outside && !this.acked(thread.id) && b.outsideConfirmed !== true)
                    throw new WireError("NEEDS_CONFIRM", outside.notice, { outside });
                if (outside && b.outsideConfirmed === true)
                    this.markAcked(thread.id);
                const busy = this.runner.isBusy(thread.id);
                const reason = typeof b.modelReason === "string" && b.modelReason.trim() ? b.modelReason.trim().slice(0, 200) : null;
                store.run("UPDATE threads SET model=?, thinking_level=?, model_reason=?, rev=rev+1 WHERE id=?", model, level, reason, thread.id);
                const again = !busy && b.retry === true && ["failed", "interrupted", "stopped"].includes(thread.state);
                if (again)
                    this.retry(thread);
                store.emit("thread_model_changed", thread.id, { model, thinkingLevel: level, reason });
                store.after(() => this.runner.reconfigure(thread.id));
                return {
                    threadId: thread.id, title: thread.title, model: model ?? store.projectRow().default_model ?? "Pi's default", thinkingLevel: level,
                    applies: again ? "now, and the thread is running again" : busy ? "from its next step" : "the next time it runs",
                };
            }
            case "resolve_task": {
                const thread = store.requireThread(b.threadId);
                const activeDelivery = this.deliver.activeOrderForThread(thread.id);
                if (activeDelivery)
                    throw new WireError("BAD_REQUEST", `${thread.id} belongs to active delivery ${activeDelivery.id} (${activeDelivery.status}). The delivery ends its threads; use /project deliver stop to end it.`);
                return this.resolve(thread, b.resolved !== false, b.summary ?? null, role === "viewer" || b.userInitiated === true ? "user" : "coordinator", git.work);
            }
            case "inspect_task": {
                const id = store.requireThread(b.threadId).id;
                const { timeline, ...rest } = this.detail(id, Math.min(Math.max(b.maxItems ?? 10, 1), 50));
                return b.includeRecentUpdates === false ? rest : { ...rest, recent: timeline };
            }
            case "list_tasks": return this.threadViews(store.threads()).filter((t) => !b.states?.length || b.states.includes(t.state)).map(({ brief, checklist, ...t }) => ({
                ...t, progress: checklist ? `${checklist.items.filter((i) => i.status === "done").length}/${checklist.items.length}` : null, waitingFor: this.scheduler.blockedBy(t.id),
            }));
            case "list_messages": return router.listMessages(b);
            case "stop_job": {
                const job = this.jobs.job(b.jobId);
                store.after(() => { void this.jobs.stop(job.id); });
                return { jobId: job.id };
            }
            case "job_output": return this.jobOutput(b);
            case "attach_context": return this.attach(b);
            case "pin_artifact": {
                const id = String(b.artifactId ?? "").toUpperCase();
                const row = store.get("SELECT MAX(pinned) AS p FROM artifacts WHERE id=?", id);
                if (row?.p === null || row?.p === undefined)
                    throw new WireError("NOT_FOUND", `No artifact ${id}`);
                const pinned = b.pinned ?? !row.p;
                store.run("UPDATE artifacts SET pinned=? WHERE id=?", pinned ? 1 : 0, id);
                store.emit("artifact_pinned", null, { id, pinned });
                return { id, pinned };
            }
            case "update_memory": return this.memory(b, "coordinator");
            case "retire_memory": return this.memory(b, "coordinator", true);
            case "update_progress": return this.updateProgress(b);
            case "set_model_catalog": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can share the model list");
                if (!Array.isArray(b.models) || b.models.length > 5000)
                    throw new WireError("BAD_REQUEST", "models must be a list");
                const seen = new Set();
                const models = [];
                for (const raw of b.models) {
                    if (!raw || typeof raw.model !== "string" || !raw.model.includes("/") || typeof raw.api !== "string")
                        continue;
                    const model = raw.model.trim().slice(0, 200), api = raw.api.trim().slice(0, 80);
                    if (!model || seen.has(model))
                        continue;
                    seen.add(model);
                    const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim().slice(0, 80) : model.slice(0, model.indexOf("/"));
                    const cost = parseModelCost(raw.cost);
                    models.push({ model, api, provider, ...(cost ? { cost } : {}) });
                }
                const json = JSON.stringify(models);
                if (store.state("model_catalog") !== json) {
                    store.setState("model_catalog", json);
                    store.emit("project_updated", null, {});
                    this.grandfatherOutside();
                }
                return { models: models.length };
            }
            case "set_project": {
                const nextDefault = b.defaultModel === undefined ? undefined : b.defaultModel === null || b.defaultModel === "" ? null : modelName(b.defaultModel);
                if (nextDefault) {
                    const outside = this.outsideFor(nextDefault);
                    if (outside && b.outsideConfirmed !== true)
                        throw new WireError("NEEDS_CONFIRM", outside.notice, { outside });
                }
                if (b.goal !== undefined)
                    store.run("UPDATE projects SET goal=?, updated_at=? WHERE id=?", String(b.goal).slice(0, 2000), Date.now(), store.projectId);
                if (b.maxConcurrentWorkers !== undefined) {
                    const n = Number(b.maxConcurrentWorkers);
                    if (!Number.isInteger(n) || n < 1 || n > 16)
                        throw new WireError("BAD_REQUEST", "maxConcurrentWorkers must be 1 to 16");
                    store.run("UPDATE projects SET max_concurrent_workers=? WHERE id=?", n, store.projectId);
                }
                if (nextDefault !== undefined) {
                    store.run("UPDATE projects SET default_model=?, updated_at=? WHERE id=?", nextDefault, Date.now(), store.projectId);
                    for (const t of store.all("SELECT id FROM threads WHERE model IS NULL"))
                        this.runner.reconfigure(String(t.id));
                }
                store.emit("project_updated", null, {});
                return { defaultModel: store.projectRow().default_model };
            }
            case "open_rex_view": {
                this.panesClosed = false;
                if (b.scope === "overview")
                    return this.rex.open("overview", store.projectRow().name, b.focus !== false).then(() => ({}));
                const thread = store.requireThread(b.scope);
                return this.rex.visit(thread.id, `${thread.id} · ${thread.title}`, client.rexBlock).then((problem) => ({ problem }));
            }
            case "write_logs": return (b.threadId ? this.logs.thread(store.requireThread(b.threadId).id) : this.logs.all()).then((file) => ({ path: file }));
            case "project_report": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Only the coordinator can write a project report");
                const report = buildReport(store);
                const dir = path.join(this.paths.dir, "reports");
                mkdirSync(dir, { recursive: true, mode: 0o700 });
                const file = path.join(dir, "project-report.md");
                writeFileSync(file, `${report.markdown}\n`, { mode: 0o600 });
                // One fixed path, so each run versions the same artifact instead of littering new ones.
                const artifact = stageArtifact(store, this.paths.objects, { file, title: "Project report", producer: "user", threadId: null, pinned: false });
                return { ...artifact, path: file, summary: report.summary };
            }
            case "close_overview":
                this.closeViewers((c) => c.scope === "overview");
                return {};
            case "close_viewers": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "close_viewers is only available to the coordinator");
                // Quitting Pi closes the project's panes, but the supervisor, threads and jobs keep running.
                this.panesClosed = true;
                this.closeViewers();
                this.closingPanes = this.rex.closeAll().catch((error) => this.log.write(`rex: could not close panes: ${error.message}`));
                return {};
            }
            case "shutdown": {
                const running = this.jobs.running();
                if (running.length && !b.stopJobs)
                    throw new WireError("JOBS_RUNNING", `${running.length} background job(s) are still running`, running.map((j) => ({ id: j.id, description: j.description, threadId: j.thread_id })));
                this.agreed(b.agreed);
                this.store.tx(() => this.deliver.pauseAll("Paused by /project stop"));
                this.ending = true;
                this.scheduler.dispose();
                return Promise.all(running.map((j) => this.jobs.stop(j.id))).then(() => {
                    // Viewers have nothing left to show once the user closes the project, so their panes close too.
                    this.closeViewers();
                    setTimeout(() => void this.close("stopped by the user"), 50);
                    return {};
                });
            }
            case "restart_now": {
                if (role !== "coordinator")
                    throw new WireError("BAD_REQUEST", "Use /project restart in Pi");
                this.agreed(b.agreed, true);
                this.held();
                if (!this.updates.pending)
                    throw new WireError("BAD_REQUEST", "No restart is pending");
                if (!this.updates.complete)
                    throw new WireError("BAD_REQUEST", "The plugin's files are still changing. Try again in a few seconds.");
                return this.replace(true, () => this.agreed(b.agreed, true)).then((done) => {
                    if (!done)
                        throw new WireError("BAD_REQUEST", this.updates.problem ?? "The supervisor is already restarting, or the plugin's files changed again. Try again in a few seconds.");
                    return {};
                });
            }
            default: throw new WireError("BAD_REQUEST", `Unknown operation ${op}`);
        }
    }
    closeViewers(which = () => true) {
        for (const c of this.clients)
            if (c.role === "viewer" && which(c))
                c.socket.write(JSON.stringify({ v: PROTOCOL, ephemeral: true, type: "project_closed" }) + "\n");
    }
    handleWorker(threadId, op, b, git) {
        const { store, router, runner } = this;
        const act = (progress = false) => runner.countChannelAction(threadId, progress);
        switch (op) {
            case "worker_checklist": {
                const items = Array.isArray(b.items) ? b.items.slice(0, 20).map((i) => ({ status: i.status, text: String(i.text).slice(0, 180) })) : [];
                if (!items.length)
                    throw new WireError("BAD_REQUEST", "items is required");
                const checklist = { heading: text(b.heading, "heading", 80), items };
                const subtitle = b.liveSubtitle ?? items.find((i) => i.status === "in_progress")?.text ?? null;
                store.run("UPDATE threads SET checklist_json=?, live_subtitle=?, last_activity_at=?, rev=rev+1 WHERE id=?", JSON.stringify(checklist), subtitle?.slice(0, 90) ?? null, Date.now(), threadId);
                store.emit("checklist_updated", threadId, { checklist, liveSubtitle: subtitle });
                // Progress is visible, but it is not an answer, so it does not satisfy the settle guard.
                runner.touch(threadId);
                return {};
            }
            case "worker_post": {
                const artifactIds = (b.artifactIds ?? []).filter((id) => store.get("SELECT 1 AS x FROM artifacts WHERE id=?", id));
                const id = runner.postUpdate(threadId, runner.runId(threadId), { text: text(b.text, "text", 6000), notifyProjectChat: b.notifyProjectChat !== false, artifactIds });
                act(true);
                return { updateId: id };
            }
            case "worker_decision":
                act();
                return router.requestDecision(threadId, runner.runId(threadId), b);
            case "worker_close_decision":
                act();
                return router.closeDecision(threadId, b);
            case "worker_react":
                act();
                return router.react(threadId, b);
            case "worker_no_reply":
                act();
                return {};
            case "worker_list_peers": return router.listPeers(threadId);
            case "worker_peer_send":
                act();
                return router.sendPeer(threadId, b);
            case "worker_publish_artifact": {
                const thread = store.threadRow(threadId);
                const file = checkedPath(text(b.path, "path", 4096), thread.cwd, threadRoots(store, thread));
                return stageArtifact(store, this.paths.objects, { file, title: shortened(b.title, "title", 80), producer: "worker", threadId, pinned: !!b.pinToProject });
            }
            case "worker_resolve":
                act();
                return this.resolve(store.threadRow(threadId), true, shortened(b.summary, "summary", 400), "worker", git.work);
            case "worker_submit_work":
                act();
                return this.deliver.submitWork(threadId, b, git.workOrderFacts);
            case "worker_submit_review":
                act();
                return this.deliver.submitReview(threadId, b, git.workOrderFacts);
            case "worker_update_memory": return this.memory(b, threadId);
            case "worker_retire_memory": return this.memory(b, threadId, true);
            case "worker_start_job":
                if (this.ending)
                    throw new WireError("BAD_REQUEST", "The user is stopping the project, so no job can start");
                return this.jobs.start(threadId, b);
            case "worker_list_jobs": return store.all("SELECT * FROM jobs WHERE thread_id=? ORDER BY started_at DESC LIMIT 50", threadId).map((j) => store.jobView(j));
            case "worker_job_output":
                this.jobs.job(b.jobId, threadId);
                return this.jobOutput(b);
            case "worker_stop_job": {
                const job = this.jobs.job(b.jobId, threadId);
                store.after(() => { void this.jobs.stop(job.id); });
                return { jobId: job.id };
            }
            case "worker_dialog": return runner.startupDialog(threadId, b);
            case "worker_unshowable":
                runner.unshowable(threadId, String(b.tool ?? "").slice(0, 80));
                return {};
            case "worker_screen": return runner.useScreen(threadId);
            case "get_worker_context": {
                let instructions = "";
                try {
                    instructions = readFileSync(this.paths.instructions, "utf8");
                }
                catch { }
                const attached = new Set(store.all("SELECT artifact_ids_json AS a FROM deliveries WHERE thread_id=?", threadId).flatMap((r) => JSON.parse(r.a)));
                return {
                    instructions, instructionsPath: this.paths.instructions, memoryDir: this.paths.memory,
                    memoryIndex: readMemoryIndex(this.paths) ?? null,
                    files: store.latestArtifacts().filter((a) => a.pinned || attached.has(a.id)).map((a) => store.artifactView(a, this.paths.objects)).map((a) => ({ id: a.id, title: a.title, path: a.path })),
                    worktree: this.deliver.roleOf(threadId) ? "" : this.worktrees.describe(threadId),
                    delivery: this.deliver.workerContext(threadId),
                    pendingDecisions: store.pendingDecisions(threadId).map((d) => ({ id: d.id, question: d.question })), project: store.project(this.paths.dir),
                };
            }
            default: throw new WireError("BAD_REQUEST", `Unknown operation ${op}`);
        }
    }
    jobOutput(b) {
        const job = this.jobs.job(b.jobId);
        return { ...this.store.jobView(job), output: this.jobs.tail(job.id, Math.min(Math.max(b.tailLines ?? 100, 1), 500)) };
    }
    memory(b, source, retire = false) {
        const result = retire ? retireMemory(this.paths, b) : updateMemory(this.paths, b, source);
        this.store.emit("memory_updated", source === "coordinator" ? null : source, { slug: result.slug, ...(retire ? { retired: true } : {}) });
        return result;
    }
    /** Replaces the coordinator's short top-level progress list. An empty list clears it. */
    updateProgress(b) {
        const { store } = this;
        if (!Array.isArray(b.items))
            throw new WireError("BAD_REQUEST", "items must be a list");
        if (b.items.length > 12)
            throw new WireError("BAD_REQUEST", "items must have at most 12 entries; keep the progress list short");
        const statuses = new Set(["done", "in_progress", "pending"]);
        const items = b.items.map((raw, index) => {
            if (!raw || typeof raw !== "object")
                throw new WireError("BAD_REQUEST", `items[${index}] must be an object`);
            if (typeof raw.status !== "string" || !statuses.has(raw.status))
                throw new WireError("BAD_REQUEST", `items[${index}].status must be done, in_progress or pending`);
            const label = text(raw.text, `items[${index}].text`, 180).replace(/\s+/g, " ").trim();
            if (!label)
                throw new WireError("BAD_REQUEST", `items[${index}].text is required`);
            const linked = raw.threadId === undefined || raw.threadId === null || String(raw.threadId).trim() === "" ? null : store.requireThread(raw.threadId).id;
            return { status: raw.status, text: label, threadId: linked };
        });
        const progress = store.setProgress(items);
        const done = items.filter((i) => i.status === "done").length;
        const inProgress = items.filter((i) => i.status === "in_progress").length;
        store.emit("progress_updated", null, { done, total: items.length });
        return { ...progress, done, inProgress, pending: items.length - done - inProgress };
    }
    /** Before accepting connections, retire only unchanged completion prompts from older versions. */
    async retireHousekeeping() {
        const { store } = this;
        for (const d of store.pendingDecisions()) {
            if (d.source !== "worktree" || d.kind !== "question")
                continue;
            const t = store.threadRow(d.thread_id);
            const w = worktreeOf(t);
            if (t.state !== "waiting_user" || w?.status !== "ready" || !w.asked || w.finishing || w.retryMerge ||
                !d.question.startsWith(`The work is ready on branch ${w.branch}: `) || store.pendingDecisions(t.id).length !== 1)
                continue;
            // Older conflict repairs used the same wording. Also leave replies and new work alone.
            if (store.get("SELECT 1 FROM deliveries WHERE thread_id=? AND (routing_reason='merge needs work' OR status IN ('queued','accepted') OR created_at>?)", t.id, d.created_at) ||
                store.get("SELECT 1 FROM events WHERE thread_id=? AND type='decision_text_reply' AND json_extract(payload_json,'$.id')=?", t.id, d.id))
                continue;
            try {
                const work = await this.worktrees.work(t.id);
                if (!work?.commits || work.head !== w.asked || this.worktrees.problem(t.id, work))
                    continue;
                store.tx(() => {
                    this.router.cancelDecision(d.id);
                    this.resolve(t, true, t.summary, "system", work);
                });
            }
            catch (error) {
                this.log.write(`${t.id} left worktree question open: ${error}`);
            }
        }
    }
    resolve(thread, resolved, summary, by, work = null) {
        const { store } = this;
        const self = by === "worker";
        if (!resolved || thread.state === "resolved") {
            if (!resolved && !self && by !== "system")
                this.router.reopen(thread, by);
            return { threadId: thread.id, title: thread.title, state: store.threadRow(thread.id).state };
        }
        const tree = worktreeOf(thread);
        if (tree?.finishing)
            throw new WireError("BAD_REQUEST", `Wait for ${thread.id}'s worktree action to finish`);
        if ((tree || by === "user") && store.pendingDecisions(thread.id).length)
            throw new WireError("BAD_REQUEST", `Answer ${thread.id}'s open questions first`);
        if (by === "user" || (tree && by === "coordinator")) {
            if (this.runner.isBusy(thread.id) || !["idle", "stopped", "failed", "interrupted"].includes(thread.state))
                throw new WireError("BAD_REQUEST", `Wait for ${thread.id} to finish or stop it first with /project stop-task ${thread.id}`);
        }
        const jobs = this.jobs.running(thread.id);
        if (jobs.length)
            throw new WireError("JOBS_RUNNING", `${thread.id} still has running jobs: ${jobs.map((j) => `${j.id} ${j.description}`).join(", ")}. Stop them first, or leave the thread open.`);
        if (work) {
            const problem = this.worktrees.problem(thread.id, work);
            if (problem)
                throw new WireError("BAD_REQUEST", problem);
        }
        if (summary)
            store.run("UPDATE threads SET summary=? WHERE id=?", summary.slice(0, 400), thread.id);
        if (work && tree?.retryMerge) {
            const decisionId = this.worktrees.ask(thread.id, work);
            return { threadId: thread.id, title: thread.title, state: "waiting_user", decisionId };
        }
        // A branch already integrated outside Projects has zero unique commits but is not unused.
        const retained = work && (work.commits || work.head !== tree?.base) ? this.worktrees.retain(thread.id) : undefined;
        if (work && !retained)
            store.after(() => this.worktrees.dropUnused(thread.id));
        for (const d of store.pendingDecisions(thread.id))
            this.router.cancelDecision(d.id);
        store.setThreadState(thread.id, "resolved");
        const wakeAt = Date.now();
        if (self)
            store.recordWake(thread.id, thread.title, "resolved", summary?.slice(0, 400) ?? null, wakeAt);
        store.emit("thread_resolved", thread.id, { title: thread.title, summary, retained, by, wakeAt: self ? wakeAt : null });
        // A worker that resolved itself finishes its turn first; settling then ends the process.
        if (!self && by !== "system")
            store.after(() => { void this.runner.stop(thread.id, "resolved"); });
        return { threadId: thread.id, title: thread.title, state: "resolved", retained };
    }
    /**
     * A path the user typed may be anywhere, because naming it is the permission. A path a model chose must already be inside the project.
     * Secrets are refused either way.
     */
    attach(b) {
        const { store } = this;
        const root = store.projectRow().workspace_root;
        const target = checkedPath(text(b.path, "path", 4096), root, b.userInitiated === true ? null : allowedRoots(store));
        if (statSync(target).isDirectory()) {
            if (target === "/")
                throw new WireError("PATH_DENIED", "The whole disk cannot be linked");
            const roots = JSON.parse(store.projectRow().allowed_roots_json);
            if (target !== root && !roots.includes(target)) {
                store.run("UPDATE projects SET allowed_roots_json=?, updated_at=? WHERE id=?", JSON.stringify([...roots, target]), Date.now(), store.projectId);
                store.emit("allowed_roots_updated", null, { added: target });
            }
            return { kind: "folder", path: target };
        }
        const title = (typeof b.title === "string" && b.title.trim() ? b.title.trim() : path.basename(target)).slice(0, 80);
        return { kind: "file", path: target, title, ...stageArtifact(store, this.paths.objects, { file: target, title, producer: "user", threadId: null, pinned: !!b.pinToProject }) };
    }
    retry(thread, by = "coordinator") {
        const { store, router } = this;
        router.reopen(thread, by);
        const queued = store.all("SELECT origin FROM deliveries WHERE thread_id=? AND status='queued'", thread.id).map((d) => d.origin);
        // News that arrived meanwhile, such as a lost job, does not tell the worker to go on with its task.
        const unfinished = ["interrupted", "failed", "stopped"].includes(thread.state);
        if (queued.length && !(unfinished && queued.every((origin) => origin === "job_finished" || origin === "peer")))
            router.requeue(thread.id, "user");
        else
            router.createDelivery({
                threadId: thread.id, origin: "system", reason: "retry",
                payload: formatSystem("{{delivery}}", "retry", "Your previous run did not finish. Check what is already done, then continue the task from there."),
            });
    }
    // Shutdown ------------------------------------------------------------------------------------------------------------------------------
    /** Someone is connected, or there is work that has to go on without anyone. A worker that rests between turns is neither. */
    wanted() { return this.watched() || this.working(); }
    watched() { return [...this.clients].some((c) => c.role !== "worker"); }
    working() {
        return this.jobs.running().length > 0 || this.jobs.reporting || this.deliver.activeWork()
            || !!this.store.get("SELECT 1 AS x FROM threads t WHERE state='queued' AND EXISTS (SELECT 1 FROM deliveries d WHERE d.thread_id=t.id AND d.status='queued')");
    }
    held() {
        this.updates.look();
        if (this.updates.news()) {
            this.log.write(this.updates.problem ?? (this.updates.pending ? "the plugin's code changed on disk; restarting when no turn is running" : "the plugin's code is back to what is running; no restart needed"));
            this.announceUpdate();
            if (!this.updates.pending)
                this.scheduler.wake();
        }
        return this.updates.pending;
    }
    /** Makes clients fetch the snapshot again. */
    announceUpdate() { this.store.tx(() => this.store.emit("supervisor_update", null, { pending: this.updates.pending, problem: this.updates.problem })); }
    /** Makes way for the updated code. `now` interrupts turns, which only the user may ask for. Returns whether it is happening. */
    async replace(now, check = () => { }) {
        if (this.replacing || this.closing || this.ending)
            return false;
        this.replacing = true;
        try {
            const works = await this.updates.works(this.options.script, now);
            if (!this.closing)
                this.held();
            const busy = this.runner.activeCount() > 0 || this.worktrees.busy || this.deliver.blocksUpdate();
            // A Pi can have ended the project meanwhile, or an extension can have started a turn/check/GitHub poll during the probe.
            if (!works || this.closing || this.ending || (!now && busy)) {
                if (works && !now && busy)
                    this.updates.forgetTry();
                return false;
            }
            check();
            this.scheduler.dispose();
            // The reply to the user's request goes out first.
            if (now)
                setTimeout(() => void this.close("restarting for an update, as the user asked", true), 50);
            else
                void this.close("restarting for an update", true);
            return true;
        }
        finally {
            this.replacing = false;
        }
    }
    /** Refuses when there is work now that the user did not see when they agreed to end it. Earlier clients do not say what they showed. */
    agreed(shown, turnsOnly = false) {
        if (!shown)
            return;
        const now = workOf(this.store.threads(), this.jobs.running().map((j) => this.store.jobView(j)));
        if (["turns", "queued", "jobs"].some((kind) => (kind === "turns" || !turnsOnly) && now[kind].some((id) => !shown[kind].includes(id))))
            throw new WireError("NEEDS_CONFIRM", "The project's work changed while you were asked. Nothing was interrupted.");
    }
    checkIdle() {
        if (this.closing)
            return;
        const held = this.held(); // Also while a turn runs, so that the user sees soon what the restart waits for.
        if (this.runner.activeCount() > 0 || this.worktrees.busy || this.deliver.blocksUpdate()) {
            this.idleSince = Date.now();
            return;
        }
        if (held && this.updates.complete)
            void this.replace(false);
        if (this.wanted()) {
            this.idleSince = Date.now();
            return;
        }
        if (Date.now() - this.idleSince >= this.timings.idleExitMs)
            void this.close("idle", true);
    }
    /**
     * Ends workers and leaves background jobs running for the next supervisor to adopt. `handOver` starts that one, if anyone is
     * connected or work is left when everything here has been written down.
     */
    close(reason, handOver = false) {
        return this.closing ??= (async () => {
            this.log.write(`supervisor stopping: ${reason}`);
            clearInterval(this.idleTimer);
            this.scheduler.dispose();
            // From here on a new client waits for the next supervisor instead of reaching this one.
            const listening = new Promise((resolve) => { if (this.server)
                this.server.close(() => resolve());
            else
                resolve(); });
            for (const deadline = Date.now() + 1000; this.requests && Date.now() < deadline;)
                await new Promise((resolve) => setTimeout(resolve, 10));
            this.jobs.dispose();
            this.deliver.dispose();
            await this.runner.shutdown();
            await this.worktrees.settled();
            // Otherwise they would start by themselves when the project is opened again. Their messages stay, for /project retry-task.
            if (this.ending)
                this.store.tx(() => { for (const t of this.store.all("SELECT id FROM threads WHERE state='queued'"))
                    this.store.setThreadState(t.id, "stopped"); });
            const watched = this.watched();
            this.rex.dispose();
            for (const client of this.clients)
                client.socket.end();
            await Promise.race([listening, new Promise((resolve) => setTimeout(() => { for (const c of this.clients)
                    c.socket.destroy(); resolve(); }, 300))]);
            rmSync(this.paths.socket, { force: true });
            await this.closingPanes;
            const successor = handOver && !this.ending && (watched || this.working());
            this.jobs.detach();
            this.finished = true;
            this.store.close();
            this.unlock();
            this.onClosed?.(successor);
        })();
    }
}
