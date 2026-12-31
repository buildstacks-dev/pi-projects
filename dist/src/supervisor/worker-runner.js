import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isInside, realOrSelf } from "../config/paths.js";
import { formatSystem } from "../protocol/relay.js";
import { validateScratch } from "./core.js";
import { permissionChoice } from "./router.js";
import { parseLearnedApis } from "./outside.js";
import { ScreenLock } from "./screen-lock.js";
import { RpcWorkerProcess } from "./rpc-process.js";
import { workerEnv } from "./util.js";
const DIALOGS = ["confirm", "select", "input", "editor"];
/** Prompts an extension shows while Pi is starting arrive over the socket, because Pi does not read stdin yet. */
const WIRE = "wire:";
const STREAM_LIMIT = 200;
const clip = (value, max = 8000) => (value.length > max ? `${value.slice(0, max)}\n… (${value.length - max} more characters)` : value);
class Worker {
    threadId;
    token = randomBytes(24).toString("hex");
    proc;
    model = null;
    modelApi;
    thinking = null;
    /** The worker's Pi launched with a session file that did not exist yet, so its initial model came from Pi's defaults. */
    freshSession = false;
    /** Whether Pi will load this folder's project settings, following the same trust decision as its launch arguments. */
    settingsTrusted = false;
    /** Holds a concurrency slot: a run is starting, running, or paused on a dialog. */
    active = false;
    /** Starting up: no message may go out until the thread's model and effort are set. */
    configuring = false;
    settling = false;
    restarted = false;
    stopping = false;
    /** We asked this process to end, so its exit is not a crash. */
    dying = false;
    runId = null;
    idleSince = Date.now();
    lastSignalAt = Date.now();
    nudged = false;
    lastText = "";
    lastError = null;
    /** The user has been told in this run that an extension wanted a screen of its own. */
    toldUnshowable = false;
    /** This process has received a message. */
    greeted = false;
    inflight = new Set();
    sendChain = Promise.resolve();
    /** Start times of running tool calls, to time the ones Pi does not report a duration for; shell calls also keep a fingerprint of the command. */
    toolStarts = new Map();
    /** The tool being executed right now, for the Overview's at-a-glance activity. */
    currentTool = null;
    constructor(threadId) {
        this.threadId = threadId;
    }
}
export class WorkerRunner {
    core;
    router;
    workers = new Map();
    exiting = new Map();
    /** Recent live output per thread, in memory only, so opening the detailed view shows some history. */
    streams = new Map();
    wireDialogs = new Map();
    screen;
    shuttingDown = false;
    delivery;
    constructor(core, router) {
        this.core = core;
        this.router = router;
        this.screen = new ScreenLock(core.paths.root, this.store.projectId, core.timings.jobPollMs);
    }
    get store() { return this.core.store; }
    threadForToken(token) {
        return [...this.workers.values()].find((w) => w.token === token)?.threadId;
    }
    runId(threadId) { return this.workers.get(threadId)?.runId ?? null; }
    currentTool(threadId) { return this.workers.get(threadId)?.currentTool ?? null; }
    activeCount() { return [...this.workers.values()].filter((w) => w.active).length; }
    activeThreads() { return [...this.workers.values()].filter((w) => w.active).map((w) => w.threadId).sort(); }
    /** Waiting for the user or for the screen, so it is not using a model and need not hold up other threads. */
    paused(w) {
        return this.screen.isWaiting(w.threadId) || this.store.pendingDecisions(w.threadId).some((d) => d.source === "rpc_ui");
    }
    /** Slots in use. Paused threads give theirs up, but only as many as the limit, so waiting processes cannot pile up without end. */
    slotsUsed(cap) {
        const active = [...this.workers.values()].filter((w) => w.active);
        const paused = active.filter((w) => this.paused(w)).length;
        return active.length - Math.min(paused, cap);
    }
    processCount() { return this.workers.size; }
    isActive(threadId) { return !!this.workers.get(threadId)?.active; }
    canAccept(threadId) { const w = this.workers.get(threadId); return !!w?.active && !w.configuring && !w.settling && !w.stopping && !!w.proc; }
    isBusy(threadId) { const w = this.workers.get(threadId); return !!w && (w.active || w.settling || w.stopping); }
    stream(threadId) { return this.streams.get(threadId) ?? []; }
    /** Frees a slot by ending the process that has been idle longest. Its session file and jobs are untouched. */
    evictIdle(except) {
        const idle = [...this.workers.values()].filter((w) => !w.active && !w.settling && !w.stopping && w.threadId !== except)
            .sort((a, b) => a.idleSince - b.idleSince)[0];
        if (!idle)
            return false;
        void this.end(idle);
        return true;
    }
    end(w) {
        w.dying = true;
        if (this.workers.get(w.threadId) === w)
            this.workers.delete(w.threadId);
        this.store.run("DELETE FROM worker_processes WHERE thread_id=?", w.threadId);
        const done = (w.proc ? w.proc.kill() : Promise.resolve()).finally(() => {
            if (this.exiting.get(w.threadId) === done)
                this.exiting.delete(w.threadId);
            this.core.wake();
        });
        this.exiting.set(w.threadId, done);
        return done;
    }
    /** Ends an idle or finished worker process, if there is one. */
    async release(threadId) {
        const w = this.workers.get(threadId);
        if (w)
            await this.end(w);
    }
    // Starting and sending ----------------------------------------------------------------------------------------------------
    /** Begins a run for a resting thread. The scheduler has already checked for a free slot. */
    launch(threadId) {
        let w = this.workers.get(threadId);
        const fresh = !w;
        if (!w)
            this.workers.set(threadId, w = new Worker(threadId));
        w.active = true;
        w.configuring = true;
        const worker = w;
        const first = this.queued(threadId).map((d) => d.id);
        this.store.tx(() => {
            this.beginRun(worker, "starting");
            this.store.setThreadState(threadId, "running");
        });
        void (async () => {
            if (fresh)
                await this.boot(worker);
            else
                validateScratch(this.store, this.store.threadRow(threadId)); // Revalidate before reusing an idle process.
            await this.configure(worker);
            worker.configuring = false;
            this.flush(worker, first);
        })().catch((error) => {
            if (worker.dying || worker.stopping)
                return;
            const detail = worker.proc?.stderrTail.trim();
            this.fail(worker, detail && !error.message.includes(detail) ? `${error.message}\n${detail.slice(-800)}` : error.message);
        });
    }
    async boot(w) {
        await this.exiting.get(w.threadId);
        const extra = await this.core.prepareFolder(w.threadId);
        if (w.dying || w.stopping)
            return;
        const thread = this.store.threadRow(w.threadId);
        const scratch = validateScratch(this.store, thread);
        const trust = this.trustArgs(thread.cwd, thread.worktree_json ? JSON.parse(thread.worktree_json).source : thread.cwd, scratch);
        w.settingsTrusted = trust.trusted;
        w.freshSession = !existsSync(thread.session_file);
        this.store.setState(`notice:${thread.id}`, trust.notice);
        const deliveryRole = this.delivery?.roleOf(thread.id)?.role;
        const env = {
            ...workerEnv(), ...extra, PI_PROJECT_ROLE: "worker", PI_PROJECT_ID: this.store.projectId, PI_THREAD_ID: thread.id,
            PI_WORKER_TOKEN: w.token, PI_SUPERVISOR_SOCK: this.core.paths.socket, PI_CODING_AGENT_DIR: this.core.agentDir,
            ...(deliveryRole ? { PI_DELIVERY_ROLE: deliveryRole } : {}),
        };
        w.proc = new RpcWorkerProcess(this.core.piBin, ["--mode", "rpc", "--session", thread.session_file, "-e", this.core.workerBridge, ...trust.args], { cwd: thread.cwd, env }, (event) => this.onEvent(w, event));
        if (w.proc.pid)
            this.store.tx(() => {
                this.store.run("INSERT OR REPLACE INTO worker_processes VALUES (?,?,?)", thread.id, w.proc.pid, w.proc.startedAt);
                this.store.run("UPDATE runs SET pid=?, pid_started_at=? WHERE id=?", w.proc.pid, w.proc.startedAt, w.runId);
            });
        void w.proc.exit.then(({ code, signal }) => this.onExit(w, code, signal));
        // An extension may ask the user something while Pi starts. Nothing else is answered until the user has replied.
        await w.proc.send({ type: "set_session_name", name: `${thread.id} · ${thread.title}` }, 60_000, () => this.paused(w));
        await w.proc.send({ type: "set_auto_retry", enabled: true });
        await w.proc.send({ type: "set_auto_compaction", enabled: true });
    }
    /** Pi's own default model from settings, honoring project settings only when Pi trusts them for this worker. */
    piDefaultFromSettings(cwd, trusted) {
        const read = (file) => { try {
            return JSON.parse(readFileSync(file, "utf8"));
        }
        catch {
            return {};
        } };
        const global = read(path.join(this.core.agentDir, "settings.json"));
        const project = trusted ? read(path.join(cwd, ".pi", "settings.json")) : {};
        const provider = project.defaultProvider ?? global.defaultProvider;
        const model = project.defaultModel ?? global.defaultModel;
        return typeof provider === "string" && provider && typeof model === "string" && model ? `${provider}/${model}` : null;
    }
    piDefaultModel(cwd, trusted) {
        return this.piDefaultFromSettings(cwd, trusted) ?? this.store.state("pi_default_model") ?? null;
    }
    /** Remembers a model's API for detection from any client, even before the coordinator shares its model list. */
    learnModel(model) {
        if (!model?.provider || !model?.id || typeof model.api !== "string")
            return;
        const key = `${model.provider}/${model.id}`, known = parseLearnedApis(this.store.state("model_apis"));
        if (known[key] === model.api)
            return;
        known[key] = model.api;
        this.store.setState("model_apis", JSON.stringify(known));
    }
    async configure(w) {
        // The thread's settings may change while Pi applies them, so read them again until nothing differs.
        for (;;) {
            const thread = this.store.threadRow(w.threadId);
            if (w.modelApi === undefined) {
                const state = await w.proc.send({ type: "get_state" });
                this.learnModel(state.model);
                w.modelApi = state.model?.api ?? "";
                const actual = state.model ? `${state.model.provider}/${state.model.id}` : null;
                if (w.model === null)
                    w.model = actual;
                // Before any model is applied to a new session, Pi's initial model is its default. Remember it for later resets.
                if (w.freshSession && actual) {
                    w.freshSession = false;
                    if (!this.piDefaultFromSettings(thread.cwd, w.settingsTrusted) && !this.store.state("pi_default_model"))
                        this.store.setState("pi_default_model", actual);
                }
            }
            const projectDefault = this.store.projectRow().default_model;
            const model = thread.model ?? projectDefault ?? this.piDefaultModel(thread.cwd, w.settingsTrusted);
            if (!model && !thread.model && !projectDefault) {
                throw new Error(`Pi's default model could not be determined for ${w.threadId}: Pi settings name no default model and this thread has no saved default. Set defaultProvider and defaultModel in Pi settings, or use /project retry-task ${w.threadId} --model <provider/id>, or /project model <provider/id> and /project retry-task ${w.threadId}.`);
            }
            if (model && model !== w.model) {
                const slash = model.indexOf("/");
                const selected = await w.proc.send({ type: "set_model", provider: model.slice(0, slash), modelId: model.slice(slash + 1) }).catch((error) => {
                    if (w.proc.exited)
                        throw error;
                    throw new Error(`Model ${model} is not available (${error.message}). Use /project retry-task ${w.threadId} --model <provider/id>${thread.model ? "" : ", or /project model <provider/id> to change the project's default"}.`);
                });
                this.learnModel(selected);
                w.model = model;
                w.modelApi = selected.api;
                w.thinking = null;
            }
            else if (thread.thinking_level !== w.thinking) {
                await w.proc.send({ type: "set_thinking_level", level: thread.thinking_level });
                w.thinking = thread.thinking_level;
            }
            else
                return;
        }
    }
    /** Applies a changed model or effort to a running worker. Pi uses it from the next model call. Resting threads get it when they start. */
    reconfigure(threadId) {
        const w = this.workers.get(threadId);
        if (!w?.active || w.configuring || w.dying || w.stopping)
            return;
        w.sendChain = w.sendChain.then(() => this.configure(w)).catch((error) => {
            this.core.log.write(`${threadId}: model change: ${error.message}`);
            if (!w.dying && !w.stopping && !w.proc.exited)
                this.fail(w, `Could not change the model: ${error.message}`);
        });
    }
    /** RPC mode cannot ask about project trust, so pass on the coordinator's decision and nothing more. A worktree counts as the folder it came from. */
    trustArgs(cwd, source, scratch) {
        if (!scratch && this.store.state("coordinator_trusted") === "1" && isInside(realOrSelf(source), realOrSelf(this.store.projectRow().workspace_root)))
            return { args: ["--approve"], notice: "", trusted: true };
        const hasSettings = existsSync(path.join(cwd, ".pi")) || existsSync(path.join(cwd, ".agents", "skills"));
        // Pi checks the nearest trust store entry for the worker's own cwd; with no entry it only asks or follows defaultProjectTrust.
        let decision = null;
        try {
            const saved = JSON.parse(readFileSync(path.join(this.core.agentDir, "trust.json"), "utf8"));
            let current = realOrSelf(cwd);
            for (;;) {
                for (const [folder, value] of Object.entries(saved)) {
                    if ((value === true || value === false) && realOrSelf(folder) === current) {
                        decision = value;
                        break;
                    }
                }
                if (decision !== null)
                    break;
                const parent = path.dirname(current);
                if (parent === current)
                    break;
                current = parent;
            }
        }
        catch { }
        let trusted = decision === true;
        if (decision === null) {
            try {
                trusted = JSON.parse(readFileSync(path.join(this.core.agentDir, "settings.json"), "utf8")).defaultProjectTrust === "always";
            }
            catch { }
        }
        return { args: [], notice: hasSettings && !trusted ? "Project settings skipped: run /trust in this folder to enable them." : "", trusted };
    }
    queued(threadId) {
        return this.store.all("SELECT * FROM deliveries WHERE thread_id=? AND status='queued' ORDER BY created_at, id", threadId);
    }
    /**
     * Sends every queued delivery for the thread, in creation order. Safe to call repeatedly. A launch names the ones it is for: if an
     * update came up while Pi was starting, only those go out, and later ones wait for the next supervisor.
     */
    flush(w, first) {
        const worker = typeof w === "string" ? this.workers.get(w) : w;
        if (!worker)
            return;
        let rows = this.queued(worker.threadId).filter((d) => !worker.inflight.has(d.id));
        if (first && this.core.held()) {
            const own = rows.filter((d) => first.includes(d.id));
            // A message can be replaced while Pi starts, as an answer replaces a relay. The turn still needs one.
            rows = own.length ? own : rows.slice(0, 1);
        }
        for (const row of rows) {
            worker.inflight.add(row.id);
            worker.sendChain = worker.sendChain.then(() => this.deliver(worker, row)).catch((error) => {
                this.core.log.write(`deliver ${row.id}: ${error.message}`);
                if (!worker.dying && !worker.stopping && !worker.proc.exited)
                    this.fail(worker, error.message);
            }).finally(() => worker.inflight.delete(row.id));
        }
    }
    /**
     * The one delivery path. `prompt` with streamingBehavior works for idle and running workers alike; the RPC steer and follow_up
     * commands only queue, so an idle worker would never see them.
     */
    async deliver(w, row) {
        if (w.dying || w.stopping || this.store.get("SELECT status FROM deliveries WHERE id=?", row.id)?.status !== "queued")
            return;
        const { message: text, images } = this.router.compose(row);
        // No session yet, although the thread has worked before: it stopped before Pi saved anything, or ran without Pi in an older version.
        const history = !w.greeted && row.origin !== "task" && !existsSync(this.store.threadRow(w.threadId).session_file)
            ? this.router.earlier(w.threadId, row.origin === "system" && row.routing_reason === "retry") : "";
        w.greeted = true;
        const message = history ? `${history}\n\n${text}` : text;
        const { disposition } = await w.proc.send({ type: "prompt", message, images, streamingBehavior: row.delivery_mode });
        this.store.tx(() => {
            if (disposition === "handled") {
                this.store.run("UPDATE deliveries SET status='failed' WHERE id=?", row.id);
                this.store.emit("delivery_failed", w.threadId, { id: row.id, status: "failed", error: "Another extension consumed this message" });
                this.store.after(() => { if (w.active && !this.store.get("SELECT 1 AS x FROM runs WHERE id=? AND status='running'", w.runId))
                    void this.settle(w, false); });
            }
            else
                this.store.run("UPDATE deliveries SET status='accepted' WHERE id=? AND status='queued'", row.id);
        });
    }
    // Runs ----------------------------------------------------------------------------------------------------------------------
    beginRun(w, status) {
        const generation = this.store.get("SELECT COALESCE(MAX(generation),0)+1 AS n FROM runs WHERE thread_id=?", w.threadId).n;
        w.runId = this.store.nextId("R");
        w.lastSignalAt = Date.now();
        w.nudged = false;
        w.lastText = "";
        w.lastError = null;
        w.toldUnshowable = false;
        // The model that will serve this run: the applied one when known, else the thread's, else the project default.
        const model = w.model ?? this.store.threadRow(w.threadId)?.model ?? this.store.projectRow().default_model ?? null;
        this.store.run("INSERT INTO runs (id,thread_id,generation,pid,pid_started_at,status,started_at,model) VALUES (?,?,?,?,?,?,?,?)", w.runId, w.threadId, generation, w.proc?.pid ?? null, w.proc?.startedAt ?? null, status, Date.now(), model);
    }
    endRun(w, status, reason, stats) {
        this.store.after(() => this.screen.release(w.threadId));
        if (!w.runId)
            return;
        const before = this.store.get(`SELECT COALESCE(SUM(tokens_in),0) i, COALESCE(SUM(tokens_out),0) o, COALESCE(SUM(cache_read),0) r,
      COALESCE(SUM(cache_write),0) w, COALESCE(SUM(cost_usd),0) c FROM runs WHERE thread_id=? AND id<>?`, w.threadId, w.runId);
        const t = stats?.tokens ?? {};
        const delta = (value, previous) => Math.max(0, (value ?? previous) - previous);
        // Pi reports totals for the whole session; a run's share is the difference. A run that began before the
        // model was known takes the applied one now, but a recorded model is never overwritten mid-run.
        this.store.run("UPDATE runs SET status=?, ended_at=?, stop_reason=?, tokens_in=?, tokens_out=?, cache_read=?, cache_write=?, cost_usd=?, model=COALESCE(model, ?) WHERE id=?", status, Date.now(), reason, delta(t.input, before.i), delta(t.output, before.o), delta(t.cacheRead, before.r), delta(t.cacheWrite, before.w), delta(stats?.cost, before.c), w.model, w.runId);
        this.store.emit("run_settled", w.threadId, { status, reason }, w.runId);
        w.runId = null;
    }
    /** Any channel tool counts toward "the worker told the user something". */
    countChannelAction(threadId, progress) {
        const w = this.workers.get(threadId);
        if (!w)
            return;
        if (progress) {
            w.lastSignalAt = Date.now();
            w.nudged = false;
        }
        if (w.runId)
            this.store.run("UPDATE runs SET channel_actions=channel_actions+1 WHERE id=?", w.runId);
    }
    /** Progress resets the silence watchdog. */
    touch(threadId) {
        const w = this.workers.get(threadId);
        if (w) {
            w.lastSignalAt = Date.now();
            w.nudged = false;
        }
    }
    async settle(w, aborted) {
        if (w.stopping || w.dying || w.settling)
            return;
        w.settling = true;
        const stats = await w.proc.send({ type: "get_session_stats" }, 10_000).catch(() => undefined);
        w.settling = false;
        if (w.stopping || w.dying)
            return;
        if (w.restarted) {
            // A message sent just as the run ended has already started the next one.
            w.restarted = false;
            this.store.tx(() => { this.finish(w, aborted, stats); this.beginRun(w, "running"); this.keepResolved(w, "running"); });
            this.core.wake();
            return;
        }
        w.active = false;
        w.idleSince = Date.now();
        const settledRun = w.runId;
        let settledFailure = null;
        const resolved = this.store.tx(() => {
            const failure = this.finish(w, aborted, stats);
            settledFailure = failure;
            const thread = this.store.threadRow(w.threadId);
            if (thread.state === "resolved")
                return true;
            const queued = this.store.get("SELECT 1 AS x FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted') AND wakes=1", w.threadId);
            if (failure)
                this.store.setThreadState(w.threadId, aborted ? "interrupted" : "failed", { error: failure });
            else if (queued)
                this.store.setThreadState(w.threadId, "queued");
            else if (this.store.pendingDecisions(w.threadId).length)
                this.store.setThreadState(w.threadId, "waiting_user");
            else {
                const reportDelivered = !!settledRun && !!this.store.get("SELECT 1 AS x FROM worker_updates WHERE thread_id=? AND run_id=? AND notified_chat=1 LIMIT 1", w.threadId, settledRun);
                this.store.setThreadState(w.threadId, "idle", { reportDelivered });
            }
            // Pi has settled, so anything accepted but never shown to the model is no longer in its queue.
            this.store.run("UPDATE deliveries SET status='queued' WHERE thread_id=? AND status='accepted'", w.threadId);
            return false;
        });
        if (resolved)
            await this.end(w);
        if (!resolved && !this.shuttingDown && this.delivery && this.delivery.isMember(w.threadId)) {
            if (settledFailure || aborted)
                this.delivery.onMemberFailure(w.threadId, settledFailure ?? "The run was interrupted.");
            else if (this.store.threadRow(w.threadId)?.state === "idle")
                this.delivery.onMemberSettled(w.threadId);
        }
        if (!resolved && !this.shuttingDown && this.delivery?.isMember(w.threadId))
            this.delivery.onRunSettled?.(w.threadId);
        this.core.wake();
    }
    keepResolved(w, state) {
        if (this.store.threadRow(w.threadId).state !== "resolved")
            this.store.setThreadState(w.threadId, state);
    }
    /** Closes the run row and makes sure an answer is never lost. Returns an error description when the run failed. */
    finish(w, aborted, stats) {
        const run = w.runId ? this.store.get("SELECT * FROM runs WHERE id=?", w.runId) : undefined;
        const failure = aborted ? "The run was interrupted." : w.lastError;
        const runId = w.runId;
        this.endRun(w, aborted ? "aborted" : failure ? "failed" : "settled", failure, stats);
        if (!failure && run && run.channel_actions === 0 && w.lastText.trim() && !this.delivery?.isMember(w.threadId))
            this.postUpdate(w.threadId, runId, { text: clip(w.lastText.trim(), 6000), notifyProjectChat: true, fallback: true });
        return failure;
    }
    postUpdate(threadId, runId, u) {
        return this.store.tx(() => {
            const id = this.store.nextId("U");
            this.store.run("INSERT INTO worker_updates VALUES (?,?,?,?,?,?,?,?,?)", id, this.store.projectId, threadId, runId, u.text, JSON.stringify(u.artifactIds ?? []), u.notifyProjectChat ? 1 : 0, u.fallback ? 1 : 0, Date.now());
            this.store.emit("worker_update", threadId, {
                id, text: u.text, notifyProjectChat: u.notifyProjectChat, artifactIds: u.artifactIds ?? [], fallback: !!u.fallback, title: this.store.threadRow(threadId).title,
            }, runId);
            return id;
        });
    }
    fail(w, message) {
        this.core.log.write(`${w.threadId} failed: ${message}`);
        this.store.tx(() => {
            this.endRun(w, "failed", message);
            this.dropDialogs(w.threadId);
            this.store.run("UPDATE deliveries SET status='queued' WHERE thread_id=? AND status='accepted'", w.threadId);
            this.store.setThreadState(w.threadId, "failed", { error: message });
        });
        if (!this.shuttingDown && this.delivery?.isMember(w.threadId))
            this.delivery.onMemberFailure(w.threadId, message);
        void this.end(w);
    }
    dropDialogs(threadId) {
        for (const d of this.store.pendingDecisions(threadId))
            if (d.source === "rpc_ui")
                this.router.cancelDecision(d.id);
    }
    onExit(w, code, signal) {
        if (w.dying || w.stopping || this.shuttingDown)
            return;
        this.workers.delete(w.threadId);
        let ended = null;
        this.store.tx(() => {
            this.store.run("DELETE FROM worker_processes WHERE thread_id=?", w.threadId);
            if (!w.active)
                return;
            const message = `The worker process ended unexpectedly (${signal ?? `exit ${code}`}). ${w.proc.stderrTail.trim().slice(-500)}`.trim();
            ended = message;
            this.endRun(w, "interrupted", message);
            this.dropDialogs(w.threadId);
            this.store.run("UPDATE deliveries SET status='queued' WHERE thread_id=? AND status='accepted'", w.threadId);
            if (this.store.threadRow(w.threadId).state !== "resolved")
                this.store.setThreadState(w.threadId, "interrupted", { error: message });
        });
        w.active = false;
        w.dying = true;
        if (ended && !this.shuttingDown && this.delivery?.isMember(w.threadId) && this.store.threadRow(w.threadId)?.state !== "resolved")
            this.delivery.onMemberFailure(w.threadId, ended);
        this.core.wake();
    }
    // Events from Pi --------------------------------------------------------------------------------------------------------------
    onEvent(w, event) {
        if (w.dying)
            return;
        try {
            switch (event.type) {
                case "agent_start":
                    if (w.settling)
                        w.restarted = true;
                    else
                        this.store.tx(() => {
                            if (!w.runId) {
                                w.active = true;
                                this.beginRun(w, "running");
                                this.keepResolved(w, "running");
                            }
                            else
                                this.store.run("UPDATE runs SET status='running' WHERE id=?", w.runId);
                        });
                    break;
                case "message_start":
                    if (event.message.role === "user")
                        this.applied(w, contentText(event.message.content));
                    break;
                case "message_end":
                    if (event.message.role === "assistant") {
                        const text = contentText(event.message.content);
                        if (text.trim())
                            w.lastText = text;
                        w.lastError = event.message.stopReason === "error" ? event.message.errorMessage ?? "The model returned an error." : null;
                    }
                    break;
                case "agent_settled":
                    void this.settle(w, event.aborted === true);
                    break;
                case "extension_ui_request":
                    this.dialog(w, event);
                    break;
                case "extension_error":
                    this.core.log.write(`${w.threadId} extension error in ${event.extensionPath}: ${event.error}`);
                    break;
                case "auto_retry_start":
                    this.live(w, { kind: "status", id: `retry-${Date.now()}`, text: `Retrying after: ${event.errorMessage}` });
                    break;
            }
            this.forward(w, event);
        }
        catch (error) {
            this.core.log.write(`${w.threadId} event ${event.type}: ${error.stack}`);
        }
    }
    /** A message counts as applied only when Pi shows it to the model. User text is escaped, so it cannot imitate the marker. */
    applied(w, message) {
        const ids = [...message.matchAll(/^<[a-z-]+ delivery="(DLV\d+)"/gm)].map((m) => m[1]);
        if (ids.length)
            this.store.tx(() => {
                for (const id of new Set(ids))
                    if (this.store.run("UPDATE deliveries SET status='applied', applied_at=? WHERE id=? AND thread_id=? AND status IN ('queued','accepted')", Date.now(), id, w.threadId)) {
                        this.store.run("UPDATE peer_messages SET status='delivered' WHERE id=(SELECT source_ref FROM deliveries WHERE id=? AND origin='peer')", id);
                        this.store.emit("delivery_applied", w.threadId, { id }, w.runId);
                    }
                // An answer can arrive before the turn that asked has ended. The worker is acting on it now, not waiting.
                if (this.store.threadRow(w.threadId).state === "waiting_user")
                    this.store.setThreadState(w.threadId, "running");
            });
    }
    dialog(w, req) {
        if (!DIALOGS.includes(req.method)) {
            if (req.method === "notify")
                this.live(w, { kind: "status", id: req.id, text: String(req.message) });
            return;
        }
        const question = [req.title, req.message, req.placeholder && `(${req.placeholder})`, req.prefill && `Current text:\n${clip(req.prefill, 2000)}`].filter(Boolean).join("\n");
        const id = this.store.tx(() => this.router.insertDecision({
            threadId: w.threadId, runId: w.runId, source: "rpc_ui", kind: isPermission(req) ? "permission" : "question", question,
            options: req.method === "select" ? req.options.map((label, i) => ({ id: String(i + 1), label })) : null,
            freeform: req.method === "input" || req.method === "editor", requestId: req.id, method: req.method,
        }));
        this.core.wake(); // A paused thread gives up its slot.
        if (req.timeout)
            setTimeout(() => this.store.tx(() => {
                if (this.store.get("SELECT status FROM decisions WHERE id=?", id)?.status !== "pending")
                    return;
                this.router.cancelDecision(id);
                if (this.workers.get(w.threadId) === w && w.active)
                    this.store.setThreadState(w.threadId, "running");
            }), req.timeout).unref();
    }
    /** A prompt shown while Pi was starting. Resolves with what the user answered. */
    startupDialog(threadId, req) {
        const w = this.workers.get(threadId);
        if (!w || w.dying || !DIALOGS.includes(req.method))
            return Promise.resolve({ cancelled: true });
        const id = WIRE + randomBytes(8).toString("hex");
        return new Promise((resolve) => {
            const done = (response) => { this.wireDialogs.delete(id); resolve(response); };
            this.wireDialogs.set(id, done);
            if (req.timeout)
                setTimeout(() => done({ cancelled: true }), req.timeout).unref();
            this.dialog(w, { ...req, id });
        });
    }
    /** An extension tried to draw its own screen, which a thread cannot show. The bridge has already refused it. */
    unshowable(threadId, what) {
        const w = this.workers.get(threadId);
        if (!w || w.toldUnshowable)
            return;
        w.toldUnshowable = true;
        this.postUpdate(threadId, w.runId, { notifyProjectChat: true, text: `An extension wanted to show its own screen${what ? ` before running ${what}` : ""}. A thread cannot show that, so I stopped that step instead of guessing your answer. You can do this step in your main Pi chat, or use an extension that asks with a normal question.` });
    }
    /** Waits until this thread may use the screen or a browser. It keeps it until the run ends. */
    async useScreen(threadId) {
        const w = this.workers.get(threadId);
        const wait = this.screen.acquire(threadId);
        if (w && this.screen.isWaiting(threadId)) {
            const say = (text) => this.store.tx(() => {
                this.store.run("UPDATE threads SET live_subtitle=?, rev=rev+1 WHERE id=?", text, threadId);
                this.store.emit("checklist_updated", threadId, { checklist: JSON.parse(this.store.threadRow(threadId).checklist_json ?? "null"), liveSubtitle: text });
            });
            say(`Waiting: ${this.screen.holderName() ?? "another thread"} is using the screen`);
            this.core.wake();
            await wait;
            w.lastSignalAt = Date.now();
            say(null);
        }
        await wait;
        return {};
    }
    answerDialog(decision, response) {
        const wire = this.wireDialogs.get(decision.rpc_request_id);
        if (wire) {
            wire(response);
            return;
        }
        const worker = this.workers.get(decision.thread_id);
        worker?.proc?.write({ type: "extension_ui_response", id: decision.rpc_request_id, ...response });
    }
    // Live detail (never stored) ------------------------------------------------------------------------------------------------------
    live(w, item, append = false) {
        const list = this.streams.get(w.threadId) ?? [];
        this.streams.set(w.threadId, list);
        const existing = list.find((i) => i.id === item.id);
        if (!existing)
            list.push({ ...item });
        else if (append)
            existing.text = clip(existing.text + item.text, 40_000);
        else
            Object.assign(existing, item);
        if (list.length > STREAM_LIMIT)
            list.splice(0, list.length - STREAM_LIMIT);
    }
    forward(w, event) {
        const send = (type, item, append = false) => {
            this.live(w, item, append);
            this.core.ephemeral(w.threadId, { type, item, append });
        };
        if (event.type === "message_start" && event.message.role === "assistant")
            this.turn++;
        if (event.type === "message_update") {
            const e = event.assistantMessageEvent;
            const id = `${w.threadId}-${this.turn}-${e.contentIndex}`;
            if (e.type === "text_delta")
                send("stream_text_delta", { kind: "text", id, text: e.delta }, true);
            if (e.type === "thinking_delta")
                send("stream_thinking_delta", { kind: "thinking", id, text: e.delta }, true);
        }
        else if (event.type === "tool_execution_start") {
            w.toolStarts.set(event.toolCallId, { at: Date.now(), cmdHash: commandHash(this.store.projectId, event.toolName, event.args) });
            w.currentTool = String(event.toolName ?? "");
            send("stream_tool_start", { kind: "tool", id: event.toolCallId, tool: event.toolName, args: clip(toolArgs(event.args), 2000), text: "", done: false });
        }
        else if (event.type === "tool_execution_update")
            send("stream_tool_update", { kind: "tool", id: event.toolCallId, tool: event.toolName, args: clip(toolArgs(event.args), 2000), text: clip(contentText(event.partialResult?.content)), done: false });
        else if (event.type === "tool_execution_end") {
            const diff = event.result?.details?.diff;
            const args = this.streams.get(w.threadId)?.find((i) => i.id === event.toolCallId)?.args ?? "";
            send("stream_tool_end", { kind: "tool", id: event.toolCallId, tool: event.toolName, args, text: clip(typeof diff === "string" ? diff : contentText(event.result?.content)), done: true, error: !!event.isError });
            this.recordToolCall(w, event);
        }
        else if (event.type === "turn_end" && this.core.hasDetailedViewer(w.threadId))
            void this.sendStats(w.threadId);
    }
    /** Records one finished tool call in the ledger: name, duration, outcome and result size, never arguments.
     * The supervisor sees every execution over the worker's RPC stream (extensions have already had their say on
     * the result, so a classifier block counts as failed), so no extra socket op is needed and only the supervisor writes.
     * Failures also carry a coarse errorKind and shell calls a command fingerprint, so the report can tell failure
     * classes and repeated failing commands apart without storing any command text. */
    recordToolCall(w, event) {
        const started = w.toolStarts.get(event.toolCallId);
        w.toolStarts.delete(event.toolCallId);
        if (!w.toolStarts.size)
            w.currentTool = null;
        const ms = typeof event.durationMs === "number" && event.durationMs >= 0 ? event.durationMs : started === undefined ? 0 : Date.now() - started.at;
        const ok = event.isError !== true;
        this.store.tx(() => {
            this.store.emit("tool_call", w.threadId, {
                tool: String(event.toolName ?? "").slice(0, 80), callId: String(event.toolCallId ?? "").slice(0, 120),
                durationMs: Math.round(ms), ok, bytes: contentBytes(event.result?.content),
                ...(ok ? {} : { errorKind: failureKind(event) }),
                ...(started?.cmdHash ? { cmdHash: started.cmdHash } : {}),
            }, w.runId);
            // Counters on the thread, so panes read activity without scanning the events table.
            this.store.run("UPDATE threads SET tool_calls=tool_calls+1, tool_failures=tool_failures+? WHERE id=?", ok ? 0 : 1, w.threadId);
        });
        // A successful call is progress and resets the silence watchdog; a failed one does not, so a worker
        // flailing in a failure loop is still nudged while a productive one is not.
        if (ok)
            this.touch(w.threadId);
    }
    turn = 0;
    async sendStats(threadId) {
        const w = this.workers.get(threadId);
        if (!w?.proc || w.proc.exited)
            return;
        const stats = await w.proc.send({ type: "get_session_stats" }, 10_000).catch(() => undefined);
        if (stats)
            this.core.ephemeral(threadId, { type: "stream_stats", stats: { tokens: stats.tokens, cost: stats.cost, context: stats.contextUsage } });
    }
    // Stopping -------------------------------------------------------------------------------------------------------------------------
    /** Ends the current run and the process. `final` is the state the thread rests in afterwards. */
    async stop(threadId, final) {
        const w = this.workers.get(threadId);
        // Stopping takes a moment. A message sent meanwhile to a thread the user reopened is new work, so only earlier ones are cancelled.
        const earlier = this.store.all("SELECT id FROM deliveries WHERE thread_id=? AND status IN ('queued','accepted')", threadId);
        const finish = () => { cancel(); if (final === "stopped")
            this.store.setThreadState(threadId, final); };
        const cancel = () => {
            for (const d of earlier) {
                if (!["queued", "accepted"].includes(this.store.get("SELECT status FROM deliveries WHERE id=?", d.id).status))
                    continue;
                this.store.run("UPDATE deliveries SET status='cancelled' WHERE id=?", d.id);
                this.store.emit("delivery_failed", threadId, { id: d.id, status: "cancelled" });
            }
        };
        if (!w || w.dying) {
            this.store.tx(finish);
            return;
        }
        if (w.stopping)
            return;
        w.stopping = true;
        const wasActive = w.active;
        const dialogs = this.store.pendingDecisions(threadId).filter((d) => d.source === "rpc_ui");
        this.store.tx(() => {
            if (wasActive && final === "stopped")
                this.store.setThreadState(threadId, "stopping");
            for (const d of dialogs)
                this.router.cancelDecision(d.id);
            cancel();
        });
        let stats;
        if (wasActive && w.proc && !w.proc.exited) {
            const grace = this.core.timings.stopGraceMs;
            for (const d of dialogs)
                w.proc.write({ type: "extension_ui_response", id: d.rpc_request_id, cancelled: true });
            await w.proc.send({ type: "clear_queue" }, grace).catch(() => { });
            await w.proc.send({ type: "abort" }, grace).catch(() => { });
            stats = await w.proc.send({ type: "get_session_stats" }, 1000).catch(() => undefined);
        }
        await this.end(w);
        this.store.tx(() => { this.endRun(w, "aborted", "stopped", stats); finish(); });
        this.core.wake();
    }
    /** Supervisor shutdown: end every worker group. Interrupted work is offered for retry, never rerun automatically. */
    async shutdown() {
        this.shuttingDown = true;
        await Promise.all([...this.workers.values()].map(async (w) => {
            this.store.tx(() => {
                if (!w.active || !w.runId)
                    return;
                this.endRun(w, "interrupted", "The supervisor shut down.");
                this.dropDialogs(w.threadId);
                this.store.run("UPDATE deliveries SET status='queued' WHERE thread_id=? AND status='accepted'", w.threadId);
                if (this.store.threadRow(w.threadId).state !== "resolved")
                    this.store.setThreadState(w.threadId, "interrupted", { error: "The supervisor shut down during this run." });
            });
            await this.end(w);
        }));
        await Promise.all(this.exiting.values());
    }
    /** One nudge per silent stretch, only while the worker is actually working. */
    watchdog() {
        for (const w of this.workers.values()) {
            // Like the bridge's settle guard, never ask an outside agent for Pi tools.
            if (w.configuring || w.modelApi?.endsWith("-acp"))
                continue;
            if (!w.active || w.nudged || w.stopping || w.settling || this.store.threadRow(w.threadId).state !== "running") {
                if (this.store.threadRow(w.threadId).state === "waiting_user")
                    w.lastSignalAt = Date.now();
                continue;
            }
            if (this.screen.isWaiting(w.threadId)) {
                w.lastSignalAt = Date.now();
                continue;
            }
            if (Date.now() - w.lastSignalAt < this.core.timings.watchdogMs)
                continue;
            w.nudged = true;
            this.store.tx(() => this.router.createDelivery({
                threadId: w.threadId, origin: "system", reason: "progress reminder", wakeFrom: "background",
                payload: formatSystem("{{delivery}}", "progress-reminder", "The user has not seen progress for a while. Call update_checklist with what is done, in progress and pending, then continue."),
            }));
        }
    }
}
/** Pi does not say what a choice is for, so a choice between allowing and refusing counts as a permission request. */
export function isPermission(req) {
    if (req.method === "confirm")
        return true;
    if (req.method !== "select")
        return false;
    const choices = req.options?.map(permissionChoice) ?? [];
    return choices.includes("allow") && choices.includes("reject");
}
export function contentText(content) {
    if (typeof content === "string")
        return content;
    if (!Array.isArray(content))
        return "";
    return content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
}
/** Result size in bytes without keeping the content: text as UTF-8, images approximated from their base64 data. */
function contentBytes(content) {
    if (!Array.isArray(content))
        return 0;
    let bytes = 0;
    for (const part of content) {
        if (part?.type === "text" && typeof part.text === "string")
            bytes += Buffer.byteLength(part.text);
        else if (part?.type === "image" && typeof part.data === "string")
            bytes += Math.round(part.data.length * 0.75);
    }
    return bytes;
}
/** A privacy-safe fingerprint of a shell command: salted with the project id and truncated, so repeated identical
 * commands can be counted without storing the command itself, which may carry secrets. */
function commandHash(projectId, toolName, args) {
    if ((toolName !== "bash" && toolName !== "powershell") || typeof args?.command !== "string")
        return undefined;
    return createHash("sha256").update(`${projectId}:${args.command}`).digest("hex").slice(0, 16);
}
/** Why a call failed, judged from its result text and tool name — the text itself is never stored. Heuristic:
 * classifier and permission blocks name themselves, shell failures end with the exit code, the rest are tool errors. */
function failureKind(event) {
    const text = contentText(event.result?.content);
    if (/\[pi-automode\][^\n]*blocked/i.test(text) || /\baction blocked\b/i.test(text))
        return "classifier_block";
    if (/permission denied|access denied|denied by the user|user (?:denied|rejected|declined)|rejected by the user|declined by the user/i.test(text))
        return "permission_deny";
    if (/Command exited with code \d+|Command terminated without an exit code/i.test(text))
        return "command_error";
    return "tool_error";
}
function toolArgs(args) {
    if (typeof args?.command === "string")
        return args.command;
    if (typeof args?.path === "string" && Object.keys(args).length <= 3)
        return args.path;
    return JSON.stringify(args ?? {});
}
