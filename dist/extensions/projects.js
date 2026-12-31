import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getAgentDir, getMarkdownTheme, getPackageDir, SessionManager, } from "@earendil-works/pi-coding-agent";
import { Box, Container, getNativeClipboard, Markdown, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { installedBuild } from "../src/config/build.js";
import { ensureProjectDirs, expandHome, isInside, projectPaths, realOrSelf } from "../src/config/paths.js";
import { checkRuntime, hostModulesDir, resolvePiBin } from "../src/config/preflight.js";
import { readPalette } from "../src/protocol/palette.js";
import { titleFrom } from "../src/protocol/relay.js";
import { restartText, VERSION, workOf } from "../src/protocol/wire.js";
import { readMemoryIndex } from "../src/supervisor/memory.js";
import { isOutsideApi } from "../src/supervisor/outside.js";
import { whyNotResume } from "./conversation.js";
import { askForComment, chatStatus, COMMENT_SHORTCUT, commentOnSelection, isRemoteClipboard } from "./chat-comment.js";
import { COORDINATOR_POLICY, HELP, projectArgumentCompletions, receiptLines, stateSection } from "./policy.js";
import { MEMORY, memorySection, NOTICE, projectUpdates, recordedSection, REPORT, STATE, TRIGGER, WAKE } from "./project-context.js";
import { artifactIds, memorySchema, RETIRE_MEMORY, retireMemorySchema, StringEnum, thinkingLevels, Type } from "./schemas.js";
const RECEIPT = "pi-projects-receipt", STATUS = "pi-projects-status", WIDGET = "pi-projects";
const WAKE_BATCH_MS = 1500, BUSY_POLL_MS = 300, REFRESH_TRIES = 5, THEME_POLL_MS = 500, LEASE_POLL_MS = 2000;
const EMOJI = { "+1": "👍", eyes: "👀", check: "✅", heart: "❤️" };
const SECTIONS = ["pi-projects-policy", "project-instructions", MEMORY, STATE];
// Report entries are historical. Only the current project's live questions need an answer.
export function pendingCard(card, snapshot) {
    return !!snapshot && snapshot.project.id === card.projectId && snapshot.decisions.some((d) => d.id === card.decisionId);
}
const reportText = (r) => {
    const label = { update: "", decision: " needs the user's answer", failed: " failed", interrupted: " was interrupted", resolved: " is resolved", reply: "", delivery: " needs you" }[r.kind];
    return `[${r.threadId} · ${r.title}]${label}${r.decisionId ? ` (${r.decisionId})` : ""}\n${r.body}`;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const CARRIED = Symbol.for("pi-projects.carried");
const carrier = globalThis;
const STALE = " pi-projects-state could not be updated just now, so check with inspect_task first.";
/** One static line for a fresh Pi in a folder whose project was left open. The project name is user text, so it stays out. */
const RESUME_HINT = "This folder has a Pi project. Type /project open to resume it.";
export default function piProjectsExtension(pi) {
    // Workers load this package too, through the user's own settings.
    if (process.env.PI_PROJECT_ROLE === "worker")
        return;
    const runtime = checkRuntime();
    if (!runtime.ok) {
        pi.on("session_start", (_event, ctx) => { if (ctx.hasUI)
            ctx.ui.notify(runtime.problem, "warning"); });
        return;
    }
    /** The code this Pi has loaded. */
    const loadedBuild = installedBuild();
    // node:sqlite must not be touched before the check above.
    const load = async () => ({
        ...(await import("../src/db/index-db.js")), ...(await import("../src/db/store.js")),
        ...(await import("../src/protocol/launch.js")), ...(await import("../src/rex/adapter.js")),
    });
    // The supervisor and viewers start in other folders, so both paths must be absolute before anything uses them.
    const agentDir = path.resolve(getAgentDir());
    const projectsRoot = process.env.PI_PROJECTS_ROOT ? expandHome(process.env.PI_PROJECTS_ROOT, process.cwd()) : path.join(agentDir, "projects");
    /** Everything tied to one bound session. Replaced on every session_start and torn down on session_shutdown. */
    class Binding {
        projectId;
        ctx;
        client;
        snapshot;
        tui;
        rex = { available: false };
        disposed = false;
        warnedOffline = false;
        warnedUpdate = false;
        shortLinks = 0;
        warnedLegacy = false;
        /** The supervisor is from before it could notice updates itself, so this Pi asks it to restart. */
        legacy = false;
        toldRestart = "";
        /** The project is being stopped from here, so its supervisor is not started again. */
        leaving = false;
        /** Events that already have a card in this conversation. */
        shown = new Set();
        timers = new Set();
        themePoll;
        leasePoll;
        /** See IndexDb.lostTo(). */
        lostTo = () => undefined;
        /** The colors the supervisor has now. */
        sentPalette;
        /** The model list the supervisor has now. */
        sentCatalog;
        deliveries = new Map();
        wakes = new Map();
        wakeScheduled = false;
        wakesDue = false;
        delivering = false;
        /** Ends the current pause() early. */
        nudge = () => { };
        /** Reports that need a turn, and notices for the next one. Both wait here, not in Pi's queue; see deliver(). */
        triggers = [];
        notices = [];
        ackSeq = 0;
        refreshing;
        refreshAgain = false;
        constructor(projectId, ctx) {
            this.projectId = projectId;
            this.ctx = ctx;
        }
        later(ms, fn) {
            const timer = setTimeout(() => { this.timers.delete(timer); if (!this.disposed)
                fn(); }, ms);
            this.timers.add(timer);
        }
        pause(ms) { return new Promise((resolve) => { this.nudge = resolve; this.later(ms, resolve); }); }
        render() { this.tui?.requestRender(); }
        dispose() {
            this.disposed = true;
            for (const timer of this.timers)
                clearTimeout(timer);
            clearInterval(this.themePoll);
            clearInterval(this.leasePoll);
            this.client?.close();
            this.client = undefined;
            if (this.ctx.hasUI)
                this.ctx.ui.setWidget(WIDGET, undefined);
        }
    }
    let bound;
    const notify = (ctx, message, level = "info") => { if (ctx.hasUI)
        ctx.ui.notify(message, level); };
    const need = () => {
        if (!bound)
            throw new Error("No project is open in this conversation. Use /project init or /project open.");
        if (steppedDown(bound))
            throw new Error("This project is not open here any more. Use /project open.");
        if (!bound.client || bound.client.closed)
            throw new Error("The project supervisor is reconnecting. Try again in a moment.");
        return bound;
    };
    /** Waits while the supervisor restarts, which takes a second or two after an update. */
    async function ready(ms = 15_000, gone) {
        const b = bound;
        // The connection to a supervisor that is ending stays open for a moment, so `gone` does not count.
        for (const end = Date.now() + ms; b && bound === b && (!b.client || b.client.closed || b.client === gone) && !b.warnedOffline && Date.now() < end;)
            await new Promise((resolve) => setTimeout(resolve, 100));
        return need();
    }
    /** A request that a restart cannot lose or do twice: the supervisor knows a repeated one by its ID. */
    async function send(op, body = {}, timeoutMs) {
        let next = { ...body };
        for (;;) {
            try {
                return await rawSend(op, next, timeoutMs);
            }
            catch (error) {
                const e = error;
                if (!(e.code === "NEEDS_CONFIRM" && e.data?.outside && next.outsideConfirmed !== true))
                    throw error;
                const outside = e.data.outside;
                const notice = String(outside.notice ?? e.message);
                const explanation = notice.replace(/\s*Continue\?\s*$/, "");
                const ctx = bound?.ctx;
                if (!ctx?.hasUI)
                    throw new Error(`${explanation} There is no screen to ask on, so the action was refused.`);
                const picked = await ctx.ui.select(notice, ["Cancel", "Continue"]);
                if (picked !== "Continue")
                    throw new Error("Cancelled. Nothing was changed.");
                next = { ...next, outsideConfirmed: true };
            }
        }
    }
    async function rawSend(op, body, timeoutMs) {
        const b = await ready(), { client } = b, id = randomUUID();
        return client.request(op, body, timeoutMs, id).catch(async (error) => {
            if (error.code !== "RESTARTING" && error.code !== "DISCONNECTED")
                throw error;
            const next = bound === b ? await ready(30_000, client) : undefined;
            if (!next || next !== b || next.client === client)
                throw error;
            return next.client.request(op, body, timeoutMs, id);
        });
    }
    /** Every model Pi knows in this conversation, with its API, the provider's own name and its prices per million tokens. */
    function modelCatalog(ctx) {
        const models = new Map();
        let all = [];
        try {
            all = [...(ctx.scopedModels ?? []).map((s) => s.model), ...ctx.modelRegistry.getAll()];
        }
        catch {
            return [];
        }
        for (const m of all) {
            if (!m?.provider || !m?.id)
                continue;
            const model = `${m.provider}/${m.id}`;
            if (models.has(model))
                continue;
            let provider = m.provider;
            try {
                provider = ctx.modelRegistry.getProviderDisplayName(m.provider) || m.provider;
            }
            catch { }
            // Prices let the supervisor's /project report break cost down by token kind; only plain numbers cross the wire.
            const cost = m.cost && typeof m.cost === "object" ? Object.fromEntries(["input", "output", "cacheRead", "cacheWrite"].flatMap((k) => typeof m.cost[k] === "number" ? [[k, m.cost[k]]] : []))
                : undefined;
            const tiers = Array.isArray(m.cost?.tiers) ? m.cost.tiers.slice(0, 8).map((t) => Object.fromEntries(["inputTokensAbove", "input", "output", "cacheRead", "cacheWrite"].flatMap((k) => typeof t?.[k] === "number" ? [[k, t[k]]] : []))) : undefined;
            models.set(model, { model, api: String(m.api ?? ""), provider, ...(cost && Object.keys(cost).length ? { cost: tiers?.length ? { ...cost, tiers } : cost } : {}) });
        }
        return [...models.values()];
    }
    async function syncCatalog(b, client = b.client) {
        if (!client || client.closed || b.disposed)
            return;
        const models = modelCatalog(b.ctx), key = JSON.stringify(models);
        if (key === b.sentCatalog)
            return;
        try {
            await client.request("set_model_catalog", { models }, 5000);
            b.sentCatalog = key;
        }
        catch { }
    }
    /**
     * Leaves the project once another Pi has taken it over. Otherwise both would show its reports and start turns for them.
     * Asked before anything is shown, sent or run for the project.
     */
    function steppedDown(b) {
        if (b.disposed)
            return true;
        let other;
        // An index that is busy for a moment says nothing about the owner.
        try {
            other = b.lostTo();
        }
        catch {
            return false;
        }
        if (other === undefined)
            return false;
        const name = b.snapshot?.project.name ?? "The project";
        if (bound === b)
            unbind(true);
        else
            b.dispose();
        notify(b.ctx, `${name} is not open here any more, because another Pi${other ? ` (PID ${other})` : ""} has taken it over. This conversation stays saved.`, "warning");
        return true;
    }
    // Connection ----------------------------------------------------------------------------------------------------------------------
    async function link(b) {
        const { connectSupervisor, installedVersion, readLock, findRex } = await load();
        const piBin = resolvePiBin(agentDir);
        if (!piBin)
            throw new Error("The pi command was not found, so workers cannot start. Set PI_BIN to its path.");
        const rexBin = b.rex.bin ?? findRex();
        const launch = { projectsRoot, projectId: b.projectId, agentDir, piBin, hostModules: hostModulesDir(getPackageDir()), rexBin };
        for (;;) {
            const client = await connectSupervisor(launch);
            if (b.disposed) {
                client.close();
                return;
            }
            try {
                const installed = installedVersion();
                // Events can arrive with the hello reply, so hold them until the missed ones are handled.
                const early = [];
                client.onEvent = (event) => early.push(event);
                const hello = await client.hello({
                    role: "coordinator", projectId: b.projectId, scope: "project", rexBlock: process.env.REX_BLOCK, rexBin,
                    version: VERSION, installed, pid: process.pid, projectTrusted: b.ctx.isProjectTrusted(), ...(b.ackSeq ? { afterSeq: b.ackSeq } : {}),
                });
                b.legacy = !hello.build;
                // A supervisor from before #26 restarts between turns when it hears of another version, and only then.
                if (b.legacy)
                    await client.hello({
                        role: "coordinator", projectId: b.projectId, scope: "project", rexBlock: process.env.REX_BLOCK, rexBin,
                        version: VERSION, installed: `${installed ?? VERSION}+update`, pid: process.pid, projectTrusted: b.ctx.isProjectTrusted(),
                    });
                if (b.disposed) {
                    client.close();
                    return;
                }
                await syncCatalog(b, client);
                b.client = client;
                b.sentPalette = undefined;
                shareTheme(b);
                const linkedAt = Date.now();
                client.onClose = () => {
                    if (b.disposed || b.leaving)
                        return;
                    b.client = undefined;
                    b.render();
                    // A supervisor that keeps closing at once is given more and more time, and the user is told.
                    b.shortLinks = Date.now() - linkedAt < 5000 ? b.shortLinks + 1 : 0;
                    if (b.shortLinks === 3)
                        notify(b.ctx, `The project supervisor keeps closing. Quit Pi and start it again. If that does not help, see ${projectPaths(projectsRoot, b.projectId).log}`, "error");
                    reconnect(b, Math.min(300 * 2 ** b.shortLinks, 10_000));
                };
                b.warnedOffline = false;
                const now = installedBuild();
                if (((installed && installed !== VERSION) || (now && loadedBuild && now !== loadedBuild)) && !b.warnedUpdate) {
                    b.warnedUpdate = true;
                    notify(b.ctx, `Pi Projects was updated${installed && installed !== VERSION ? ` from ${VERSION} to ${installed}` : ""} while Pi was running. Quit Pi and start it again to use the new version here. Threads keep running.`, "warning");
                }
                apply(b, hello.snapshot);
                // Recover wakes the previous session either never saw or did not finish delivering.
                const pendingWakes = b.snapshot.pendingWakes;
                if (Array.isArray(pendingWakes)) {
                    const pending = new Map(pendingWakes.map((wake) => [wake.threadId, wake]));
                    for (const id of [...b.wakes.keys()])
                        if (!pending.has(id))
                            b.wakes.delete(id);
                    for (const wake of pending.values())
                        upsertWake(b, wake);
                }
                else if (!b.warnedLegacy) {
                    // A supervisor from before durable wakes sends no pendingWakes and no reportDelivered flag.
                    b.warnedLegacy = true;
                    b.wakes.clear();
                    notify(b.ctx, "The project supervisor is older than this plugin. Finished threads will not wake you until it restarts, which it does as soon as no thread is working.", "warning");
                }
                const seen = new Set();
                for (const event of [...hello.missed, ...early])
                    if (!seen.has(event.seq)) {
                        seen.add(event.seq);
                        handle(b, event);
                    }
                client.onEvent = (event) => handle(b, event);
                return;
            }
            catch (error) {
                client.close();
                if (error.code !== "PROTOCOL_MISMATCH")
                    throw error;
                const restart = b.ctx.hasUI && await b.ctx.ui.confirm("Restart the project supervisor?", "It runs an incompatible version of pi-projects. Restarting interrupts active threads; background jobs continue. Choose No to keep it running for now.");
                if (!restart)
                    throw new Error("The running supervisor uses another protocol version. Reopen the project when its work is done.");
                const pid = readLock(projectsRoot, b.projectId)?.pid;
                if (pid)
                    process.kill(pid, "SIGTERM");
                for (let i = 0; i < 100 && readLock(projectsRoot, b.projectId)?.pid === pid; i++)
                    await new Promise((resolve) => setTimeout(resolve, 100));
            }
        }
    }
    /**
     * Sends Pi's current colors to the project's panes. Pi has no event for a theme change, and the same theme name can change
     * its colors, so the colors themselves are compared.
     */
    function shareTheme(b) {
        const { client } = b;
        if (b.disposed || !client || client.closed)
            return;
        let palette = null;
        // Pi throws for a context it has replaced, and when it runs without a theme.
        try {
            if (b.ctx.hasUI)
                palette = readPalette(b.ctx.ui.theme) ?? null;
        }
        catch { }
        const key = JSON.stringify(palette);
        if (key === b.sentPalette)
            return;
        b.sentPalette = key;
        client.request("set_palette", { palette }, 5000).catch((error) => {
            // A supervisor from before this feature refuses it; anything else is tried again.
            if (error.code !== "BAD_REQUEST" && b.sentPalette === key)
                b.sentPalette = undefined;
        });
    }
    function reconnect(b, delay) {
        b.later(delay, () => {
            if (steppedDown(b))
                return;
            link(b).then(() => b.render(), (error) => {
                if (b.disposed)
                    return;
                if (!b.warnedOffline) {
                    b.warnedOffline = true;
                    notify(b.ctx, `Project supervisor unavailable: ${error.message}`, "error");
                }
                reconnect(b, Math.min(delay * 2, 10_000));
            });
        });
    }
    function apply(b, snapshot) {
        b.snapshot = snapshot;
        const { restart } = snapshot, told = restart ? restart.problem ?? "pending" : "";
        if (restart && told !== b.toldRestart && (restart.problem || restart.holding.length)) {
            b.toldRestart = told;
            notify(b.ctx, `${restartText(snapshot)}${restart.holding.length ? " To interrupt them instead of waiting, use /project restart." : ""}`, restart.problem ? "error" : "info");
        }
        else if (!restart && b.toldRestart) {
            b.toldRestart = "";
            notify(b.ctx, "The project's supervisor is up to date. Queued work continues.");
        }
        for (const delivery of snapshot.deliveries)
            b.deliveries.set(delivery.id, delivery);
        b.render();
    }
    /** Fetches the current state. False means that b.snapshot is still an older one. */
    async function refresh(b, timeoutMs = 5000) {
        if (b.refreshing) {
            b.refreshAgain = true;
            return b.refreshing;
        }
        b.refreshing = (async () => {
            do {
                b.refreshAgain = false;
                if (!b.client || b.client.closed)
                    return false;
                apply(b, await b.client.request("get_snapshot", {}, timeoutMs));
            } while (b.refreshAgain && !b.disposed);
            return true;
        })().catch(() => false).finally(() => { b.refreshing = undefined; });
        return b.refreshing;
    }
    /** Pi Projects requires Rex; refuse before the supervisor starts or the project is bound. */
    async function requireRex(ctx) {
        const { RexAdapter } = await load();
        const rex = await RexAdapter.verify();
        if (!rex.available)
            notify(ctx, rex.problem ?? "Pi Projects needs Rex: install and start Rex, then open Pi in a Rex pane.", "error");
        return rex;
    }
    const askTakeover = async (ctx, holder) => ctx.hasUI
        && ctx.ui.confirm("Take over this project?", `Another Pi session (PID ${holder}) owns this project. Take over coordinator lease?`);
    const openedElsewhere = (name, pid) => `${name} was not opened, because another Pi (PID ${pid}) has it or this conversation open. Try /project open again.`;
    const archivedBehind = (name, taken) => `${name} is archived, and its folder now has another project, ${taken.name} (${taken.project_id}). Open that one and use /project archive first.`;
    /** Opens the project in the current conversation. `over` is the Pi the user already agreed to take it over from. */
    async function bind(ctx, projectId, rex, over) {
        const { IndexDb } = await load();
        const check = rex ?? await requireRex(ctx);
        if (!check.available)
            return false;
        const file = ctx.sessionManager.getSessionFile();
        if (!file) {
            notify(ctx, "This conversation is not saved, so it cannot hold a project. Start Pi without --no-session.", "error");
            return false;
        }
        const { holder, same } = IndexDb.use(projectsRoot, (db) => ({ holder: db.leaseHolder(projectId), same: db.openIn(file) }));
        if (holder && holder === same) {
            notify(ctx, `This conversation and its project are open in another Pi (PID ${holder}). Two must not write to one conversation, so the project is not open here. Quit one of them, or use /project open to take the project over in a new conversation.`, "warning");
            return false;
        }
        if (holder && holder !== over && !await askTakeover(ctx, holder))
            return false;
        const opened = IndexDb.use(projectsRoot, (db) => db.open(projectId, file, { over: holder }));
        const name = IndexDb.use(projectsRoot, (db) => db.get(projectId).name);
        if (opened.taken)
            throw new Error(archivedBehind(name, opened.taken));
        if (opened.blocker) {
            notify(ctx, openedElsewhere(name, opened.blocker), "warning");
            return false;
        }
        const old = bound;
        if (old && old.projectId !== projectId) {
            // The pane beside this chat shows one project. The old project's work goes on without it.
            await old.client?.request("close_overview", {}, 2000).catch(() => { });
            IndexDb.use(projectsRoot, (db) => db.release(old.projectId));
        }
        unbind(false);
        const b = bound = new Binding(projectId, ctx);
        b.rex = check;
        for (const e of ctx.sessionManager.getEntries())
            if (e.type === "custom" && (e.customType === REPORT || e.customType === RECEIPT)) {
                const card = e.data;
                if (card?.projectId === projectId && card.seq !== undefined)
                    b.shown.add(card.seq);
            }
        b.lostTo = () => IndexDb.use(projectsRoot, (db) => db.lostTo(projectId));
        b.leasePoll = setInterval(() => steppedDown(b), LEASE_POLL_MS);
        b.themePoll = setInterval(() => shareTheme(b), THEME_POLL_MS);
        if (b.disposed)
            return false;
        recoverTriggers(b);
        try {
            await link(b);
        }
        catch (error) {
            if (b.disposed)
                return false;
            notify(ctx, error.message, "error");
            reconnect(b, 2000);
        }
        if (b.disposed)
            return false;
        void deliver(b);
        pi.setActiveTools([...new Set([...pi.getActiveTools(), ...TOOL_NAMES])]);
        if (ctx.mode === "tui")
            ctx.ui.setWidget(WIDGET, (tui, theme) => {
                b.tui = tui;
                return { invalidate() { }, render: (width) => [theme.fg("dim", chatStatus(tui, statusLine(b), width))] };
            });
        if (b.client)
            send("open_rex_view", { scope: "overview", focus: false }, 30_000).catch((error) => {
                if (!b.disposed)
                    notify(ctx, `The Overview pane did not open: ${error.message}`, "warning");
            });
        return true;
    }
    /** `keep` when this conversation is only being put away. Leaving the project in it drops what was meant for the project. */
    function unbind(deactivate, keep = false) {
        const b = bound;
        bound = undefined;
        // Keep waiting notices in the conversation. Triggers are found again through their cards, and wakes come back from the supervisor.
        for (const message of b && keep ? b.notices : [])
            pi.sendMessage(message, { triggerTurn: false });
        b?.dispose();
        if (deactivate)
            pi.setActiveTools(pi.getActiveTools().filter((name) => !TOOL_NAMES.includes(name)));
    }
    function statusLine(b) {
        const s = b.snapshot;
        if (!b.client || !s)
            return "◆ project · reconnecting…";
        const count = (state) => s.threads.filter((t) => t.state === state).length;
        const parts = [`◆ ${s.project.name}`, `${count("running")} working`];
        if (s.decisions.length)
            parts.push(`${s.decisions.length} need${s.decisions.length === 1 ? "s" : ""} you`);
        if (count("queued"))
            parts.push(`${count("queued")} queued`);
        if (count("failed") + count("interrupted"))
            parts.push(`${count("failed") + count("interrupted")} to retry`);
        if (s.jobs.length)
            parts.push(`${s.jobs.length} job${s.jobs.length === 1 ? "" : "s"}`);
        if (s.restart)
            parts.push(s.restart.problem ? "update cannot start, see /project status" : `update waits for ${s.restart.holding.join(", ") || "a moment"}`);
        else if (b.legacy)
            parts.push("update waits until no thread works");
        return parts.join(" · ");
    }
    // Events from the supervisor -----------------------------------------------------------------------------------------------------------
    function report(kind, event, title, body, trigger, decisionId, workOrderId) {
        const b = bound;
        if (!b)
            return;
        const card = { threadId: event.threadId, title, kind, decisionId, workOrderId, body, projectId: b.projectId, seq: event.seq, ...(trigger ? { trigger: event.seq } : {}) };
        // The card is display-only: custom entries stay out of the coordinator's LLM context.
        pi.appendEntry(REPORT, card);
        // Failures and answers typed in a thread's tab still need a turn, with the details in the hidden message (which stays in later context too).
        if (trigger && !b.triggers.some((t) => t.report.trigger === event.seq)) {
            b.triggers.push({ report: card });
            void deliver(b);
        }
    }
    /** Cards in this conversation whose turn never came, because Pi was reloaded or closed first. The session is the only record needed. */
    function recoverTriggers(b) {
        // Event numbers start again in each project, and one conversation can have held several.
        const sent = new Set(b.ctx.sessionManager.getEntries().flatMap((e) => (e.type === "custom_message" && e.customType === TRIGGER ? [e.details] : []))
            .filter((r) => r?.projectId === b.projectId).map((r) => r.trigger));
        const cards = b.ctx.sessionManager.getBranch().flatMap((e) => (e.type === "custom" && e.customType === REPORT ? [e.data] : []))
            .filter((r) => r?.trigger !== undefined && r.projectId === b.projectId);
        for (const [i, card] of cards.entries()) {
            const replaced = card.kind === "failed" && cards.slice(i + 1).some((r) => r.kind === "failed" && r.threadId === card.threadId);
            if (!sent.has(card.trigger) && !replaced && !b.triggers.some((t) => t.report.trigger === card.trigger))
                b.triggers.push({ report: card, recovered: true });
        }
    }
    /** A thread that was retried, or a question that was answered, since the card was made needs no turn any more. */
    const stillOpen = (b, { kind, threadId, decisionId, workOrderId }) => kind === "failed"
        ? b.snapshot.threads.some((t) => t.id === threadId && t.state === "failed")
        : kind === "delivery"
            ? !!b.snapshot?.workOrders?.some((o) => o.id === workOrderId && !["stopped", "done", "failed"].includes(o.status))
            : b.snapshot.decisions.some((d) => d.id === decisionId);
    const isDeliveryMember = (b, threadId) => !!b.snapshot?.workOrders?.some((o) => o.implementerThreadIds.includes(threadId) || o.reviewerThreadIds.includes(threadId));
    /**
     * A quiet coordinator notice that does not start a turn but is visible on the next one. It is added when that turn starts: a hidden
     * message added while Pi is idle makes Pi rebuild its context, which can end prompt-cache warming.
     */
    function notice(content) {
        bound?.notices.push({ customType: NOTICE, content, display: false, details: { projectId: bound.projectId } });
    }
    /**
     * Starts the turns the plugin asks for, one at a time and only while Pi is idle. A message queued into a running turn would skip
     * before_agent_start, and the model would act on it with the state from before that turn.
     */
    async function deliver(b) {
        if (b.delivering)
            return;
        b.delivering = true;
        let failed = 0;
        while (!b.disposed && (b.triggers.length || b.wakesDue)) {
            if (!b.ctx.isIdle()) {
                await b.pause(BUSY_POLL_MS);
                continue;
            }
            // While the supervisor is away, everything waits: the current state is what the turn is for.
            if (!b.client || b.client.closed) {
                await b.pause(1000);
                continue;
            }
            if (await refresh(b))
                failed = 0;
            else if (++failed < REFRESH_TRIES) {
                await b.pause(1000);
                continue;
            }
            if (steppedDown(b) || !b.ctx.isIdle())
                continue;
            const trigger = b.triggers.shift();
            if (trigger?.recovered && !stillOpen(b, trigger.report))
                continue;
            if (trigger)
                pi.sendMessage({ customType: TRIGGER, content: reportText(trigger.report) + (failed ? `\n\n${STALE.trim()}` : ""), display: false, details: trigger.report }, { triggerTurn: true, deliverAs: "followUp" });
            else {
                b.wakesDue = false;
                flushWakes(b, failed > 0);
            }
            failed = 0;
        }
        b.delivering = false;
    }
    /** One coordinator turn for a batch of finished or self-resolved threads, never one turn per thread. */
    function upsertWake(b, item) {
        const existing = b.wakes.get(item.threadId);
        if (!existing || existing.kind !== item.kind || existing.at !== item.at)
            b.wakes.set(item.threadId, item);
        if (b.wakeScheduled || !b.wakes.size)
            return;
        b.wakeScheduled = true;
        b.later(WAKE_BATCH_MS, () => { b.wakeScheduled = false; b.wakesDue = true; void deliver(b); });
    }
    function clearWake(b, threadId) { b.wakes.delete(threadId); }
    function flushWakes(b, stale) {
        if (b.disposed || !b.wakes.size)
            return;
        // Offline for a moment: keep the items and let the reconnect snapshot decide what is still current.
        if (!b.client || b.client.closed)
            return;
        const items = [...b.wakes.values()];
        b.wakes.clear();
        const lines = items.map((item) => item.kind === "resolved"
            ? `[${item.threadId} · ${item.title}] resolved itself${item.summary ? `: ${item.summary}` : "."}`
            : `[${item.threadId} · ${item.title}] finished with a report and is idle.`);
        const advice = items.some((item) => item.kind === "finished")
            ? "These threads are waiting for your next step. Check whether each finished thread is complete and resolve it with resolve_task, pass on follow-up work, or report the next step or blocker. Leave threads that are still waiting on another thread open."
            : "A thread resolved itself. Check its result and decide the next step, or report it to the user. Leave any thread that is still waiting on another thread open.";
        // Hidden from the user, who already has the report cards; it wakes the coordinator once for the whole batch.
        pi.sendMessage({
            customType: WAKE, display: false, details: { projectId: b.projectId, items },
            content: `${lines.join("\n")}\n\n${advice}${stale ? STALE : ""}`,
        }, { triggerTurn: true, deliverAs: "followUp" });
        const client = b.client;
        void client?.request("ack_wakes", { wakes: items.map((item) => ({ threadId: item.threadId, at: item.at })) }).then(() => { if (!b.disposed)
            void refresh(b); }).catch(() => { });
    }
    function handle(b, event) {
        if (steppedDown(b))
            return;
        const p = event.payload;
        // Sent again, because the supervisor or this Pi ended before it was acknowledged.
        if (!b.shown.has(event.seq))
            switch (event.type) {
                case "worker_update":
                    if (p.notifyProjectChat) {
                        const files = p.artifactIds.map((id) => { const a = b.snapshot?.artifacts.find((x) => x.id === id); return a ? `${id} ${a.title}` : id; });
                        report("update", event, p.title, files.length ? `${p.text}\n\nFiles: ${files.join(", ")}` : p.text, false);
                    }
                    break;
                case "decision_requested": {
                    const options = p.options ? `\n${p.options.map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ""}`).join("\n")}` : "";
                    report("decision", event, p.title, `${p.question}${options}`, false, p.id);
                    break;
                }
                case "decision_text_reply":
                    report("reply", event, p.title, `The user answered ${p.id} in the thread's tab with ${p.messageId}: "${p.text}"\nThe question was: ${p.question}\nInterpret it and call answer_decision with userMessageId ${p.messageId}, or ask the user if it is unclear.`, true, p.id);
                    break;
                case "thread_state_changed": {
                    const member = isDeliveryMember(b, event.threadId);
                    if (p.state === "idle" && p.reportDelivered === true && !member)
                        upsertWake(b, { threadId: event.threadId, title: p.title, kind: "finished", summary: null, at: Number.isFinite(p.wakeAt) ? p.wakeAt : event.at });
                    else
                        clearWake(b, event.threadId);
                    if (p.state === "failed" && !member)
                        report("failed", event, p.title, p.error ?? "Unknown error", true);
                    if (p.state === "interrupted" && !member)
                        report("interrupted", event, p.title, `${p.error ?? "The run stopped."} The user can resume it with /project retry-task ${event.threadId}.`, false);
                    break;
                }
                case "work_order_attention": {
                    const ev = { ...event, threadId: event.threadId ?? p.threadId ?? p.id };
                    report("delivery", ev, p.title, p.reason, true, undefined, p.id);
                    break;
                }
                case "thread_reopened":
                    clearWake(b, event.threadId);
                    if (p.by === "user") {
                        report("update", event, p.title, `The user reopened ${event.threadId}.`, false);
                        notice(`[${event.threadId} · ${p.title}] The user reopened ${event.threadId}.`);
                    }
                    break;
                case "thread_resolved":
                    if (p.by === "worker") {
                        report("resolved", event, p.title, [p.summary ?? "Done.", p.retained].filter(Boolean).join("\n"), false);
                        upsertWake(b, { threadId: event.threadId, title: p.title, kind: "resolved", summary: p.summary ?? null, at: Number.isFinite(p.wakeAt) ? p.wakeAt : event.at });
                    }
                    else {
                        clearWake(b, event.threadId);
                        if (p.by === "user") {
                            report("resolved", event, p.title, [`The user resolved ${event.threadId}.`, p.retained].filter(Boolean).join("\n"), false);
                            notice(`[${event.threadId} · ${p.title}] The user resolved ${event.threadId}.`);
                        }
                        else if (p.retained)
                            report("resolved", event, p.title, p.retained, false);
                    }
                    break;
                case "worktree_finished":
                    report(p.resolved ? "resolved" : "update", event, p.title, p.summary, false);
                    break;
                case "peer_message":
                    pi.appendEntry(RECEIPT, { kind: "peer", projectId: b.projectId, seq: event.seq, threadId: p.to, title: p.toTitle, text: `${p.from} → ${p.to} · ${p.summary}` });
                    break;
            }
        if (event.type.startsWith("delivery_") || event.type === "message_reaction") {
            const known = b.deliveries.get(p.id);
            if (known && event.type !== "message_reaction")
                known.status = event.type === "delivery_applied" ? "applied" : event.type === "delivery_failed" ? p.status ?? "failed" : known.status;
        }
        b.ackSeq = Math.max(b.ackSeq, event.seq);
        void refresh(b);
        if (!b.timers.size || event.type === "worker_update" || event.type === "decision_requested")
            void b.client?.request("ack_events", { seq: b.ackSeq }).catch(() => { });
        else
            b.later(200, () => { void b.client?.request("ack_events", { seq: b.ackSeq }).catch(() => { }); });
    }
    function receipt(result) {
        if (!result?.deliveryId)
            return;
        pi.appendEntry(RECEIPT, { kind: "delivery", deliveryId: result.deliveryId, messageId: result.citedMessageIds?.at(-1), threadId: result.threadId, title: result.title, status: "queued", model: result.model, thinkingLevel: result.thinkingLevel, modelReason: result.modelReason ?? null });
    }
    pi.registerEntryRenderer(RECEIPT, (entry, _options, theme) => ({
        invalidate() { },
        render(width) {
            const d = entry.data;
            if (!d)
                return [];
            if (d.kind === "peer")
                return [truncateToWidth(theme.fg("dim", `  ↔ ${d.text}`), width)];
            // Entries never change, so the live status comes from memory each time the line is drawn.
            const live = d.deliveryId ? bound?.deliveries.get(d.deliveryId) : undefined;
            const status = live?.status === "accepted" ? "queued" : live?.status ?? d.status ?? "";
            const reactions = (live?.reactions ?? []).map((e) => EMOJI[e] ?? e).join("");
            const lines = receiptLines({ messageId: d.messageId, threadId: d.threadId, title: d.title, status, reactions, model: d.model, thinkingLevel: d.thinkingLevel, modelReason: d.modelReason }, width);
            return lines.map((line) => truncateToWidth(theme.fg(status === "failed" ? "error" : "dim", line), width));
        },
    }));
    pi.registerEntryRenderer(STATUS, (entry) => new Text(entry.data?.text ?? "", 1, 1));
    pi.registerEntryRenderer(REPORT, (entry, _options, theme) => {
        const d = entry.data;
        if (!d)
            return undefined;
        const color = d.kind === "failed" ? "error" : d.kind === "decision" || d.kind === "interrupted" || d.kind === "delivery" ? "warning" : d.kind === "resolved" ? "success" : "accent";
        const suffix = { update: "", decision: "  needs you", failed: "  failed", interrupted: "  interrupted", resolved: "  resolved", reply: "  reply", delivery: "  needs you" }[d.kind];
        const box = new Box(1, 1, (line) => theme.bg("customMessageBg", line));
        const inner = new Container();
        const title = `↩ ${d.threadId} · ${d.title}`;
        const header = new Text(theme.fg(color, theme.bold(title + suffix)), 0, 0);
        if (d.kind === "decision") {
            const closed = new Text(theme.fg("dim", theme.bold(`${title}  question`)), 0, 0);
            inner.addChild({
                invalidate() { header.invalidate(); closed.invalidate(); },
                render: (width) => (pendingCard(d, bound?.snapshot) ? header : closed).render(width),
            });
        }
        else
            inner.addChild(header);
        inner.addChild(new Markdown(d.body, 0, 0, getMarkdownTheme()));
        box.addChild(inner);
        return box;
    });
    // Session lifecycle ------------------------------------------------------------------------------------------------------------------------
    pi.on("session_start", async (event, ctx) => {
        unbind(true);
        const carried = carrier[CARRIED];
        delete carrier[CARRIED];
        const file = ctx.sessionManager.getSessionFile();
        if (!file || !existsSync(path.join(projectsRoot, "index.sqlite")))
            return;
        const { IndexDb } = await load();
        const along = carried && carried.from === event.previousSessionFile ? carried : undefined;
        const root = realOrSelf(ctx.cwd);
        const { row, resume } = IndexDb.use(projectsRoot, (db) => {
            db.enter(file);
            const row = db.bySession(file) ?? (along && db.get(along.projectId));
            // A fresh start only: not /new, a reload, or a project the user closed, archived or has twice.
            const projects = !row && event.reason === "startup" ? db.byWorkspace(root) : [];
            return { row, resume: projects.length === 1 && projects[0].coordinator_session_file !== null };
        });
        if (!row) {
            if (resume)
                notify(ctx, RESUME_HINT);
            return;
        }
        if (along?.projectId === row.project_id) {
            // Their turn never came in the last conversation, so it comes in this one. bind() finds them through their cards.
            const here = new Set(ctx.sessionManager.getEntries().flatMap((e) => (e.type === "custom" && e.customType === REPORT ? [e.data.trigger] : [])));
            for (const card of along.triggers)
                if (!here.has(card.trigger))
                    pi.appendEntry(REPORT, card);
        }
        if (!await bind(ctx, row.project_id))
            return;
        // Conversations from before Pi moved to the project's folder. Only a command may move Pi.
        if (realOrSelf(ctx.cwd) !== row.workspace_root)
            notify(ctx, `Pi is in ${ctx.cwd}, but ${row.name} works in ${row.workspace_root}. Use /project open ${row.project_id} to move there.`, "warning");
        else if (along)
            notify(ctx, `Project ${row.name} is open in this conversation now. To go back to the previous one, use /resume.`);
    });
    pi.on("session_shutdown", async (event, ctx) => {
        const b = bound, file = ctx.sessionManager.getSessionFile();
        if (!b && (!file || !existsSync(path.join(projectsRoot, "index.sqlite"))))
            return;
        const { IndexDb } = await load();
        if (b) {
            // Another session may have taken over the project's lease, so this old Pi must not close the new coordinator's panes.
            const owner = IndexDb.use(projectsRoot, (db) => db.get(b.projectId)?.active_coordinator_pid);
            // A reload or a session switch keeps the project's panes; only quitting Pi closes them. The supervisor stays up.
            if (event.reason === "quit" && owner === process.pid)
                await b.client?.request("close_viewers", {}, 1000).catch(() => { });
            const target = event.targetSessionFile;
            // A new or forked conversation takes the project along, and so does going back to one that held it before. Any other leaves it.
            if (file && target && owner === process.pid && IndexDb.use(projectsRoot, (db) => !db.bySession(target)
                && (event.reason === "new" || event.reason === "fork" || (event.reason === "resume" && db.hasHeld(b.projectId, target))))) {
                const triggers = b.triggers.map((t) => t.report);
                carrier[CARRIED] = { projectId: b.projectId, from: file, triggers };
                // Marks them as handled here, or they would come again if this conversation is resumed.
                for (const card of triggers)
                    pi.sendMessage({ customType: TRIGGER, content: reportText(card), display: false, details: card }, { triggerTurn: false });
            }
            unbind(false, true);
        }
        IndexDb.use(projectsRoot, (db) => {
            if (b)
                db.release(b.projectId);
            if (file && event.reason !== "reload")
                db.leave(file);
        });
    });
    // Ledger --------------------------------------------------------------------------------------------------------------------------------------
    pi.on("input", async (event, ctx) => {
        const b = bound;
        if (!b || event.source === "extension")
            return { action: "continue" };
        const direct = /^@(t\d+)\s+([\s\S]+)$/i.exec(event.text);
        if (direct) {
            try {
                await sendTo(ctx, direct[1], direct[2], event.images);
            }
            catch (error) {
                notify(ctx, error.message, "error");
                if (ctx.hasUI)
                    ctx.ui.setEditorText(event.text);
            }
            return { action: "handled" };
        }
        if (steppedDown(b))
            return { action: "continue" };
        try {
            await ready(5000);
            const { messageId, previousCoordinatorId } = await send("record_chat_message", { author: "user", text: event.text, images: event.images }, 2000);
            const previous = previousCoordinatorId ? ` · previous coordinator message ${previousCoordinatorId}` : "";
            return { action: "transform", text: `${event.text}\n[${messageId}${previous}]`, images: event.images };
        }
        catch {
            if (!b.warnedOffline) {
                b.warnedOffline = true;
                notify(ctx, "The project supervisor did not respond, so this message was sent without an ID. Reconnecting.", "warning");
            }
            return { action: "continue" };
        }
    });
    pi.on("message_end", async (event) => {
        if (!bound || event.message.role !== "assistant" || steppedDown(bound))
            return;
        const text = event.message.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
        if (text)
            await send("record_chat_message", { author: "coordinator", text }, 2000).catch(() => { });
    });
    pi.on("agent_settled", () => { const b = bound; b?.later(0, () => b.nudge()); });
    pi.on("context_with_system", (event) => ({ messages: projectUpdates(event.messages) }));
    pi.on("before_agent_start", async (event, ctx) => {
        const sections = event.systemPromptOptions.sections;
        const b = bound;
        if (!b || steppedDown(b)) {
            for (const name of SECTIONS)
                delete sections[name];
            return;
        }
        await syncCatalog(b);
        await Promise.race([refresh(b, 1500), new Promise((resolve) => setTimeout(resolve, 1500))]);
        for (const message of b.notices.splice(0))
            pi.sendMessage(message, { triggerTurn: false });
        const paths = projectPaths(projectsRoot, b.projectId);
        const set = (name, text) => { if (text?.trim())
            sections[name] = text;
        else
            delete sections[name]; };
        let instructions = "";
        try {
            instructions = readFileSync(paths.instructions, "utf8").trim();
        }
        catch { }
        sections["pi-projects-policy"] = COORDINATOR_POLICY;
        set("project-instructions", instructions);
        // What cannot be read now is not gone: keep the value this conversation has, if it is this project's.
        const index = readMemoryIndex(paths);
        set(MEMORY, index === undefined ? recordedSection(ctx, MEMORY, b.projectId) : memorySection(paths.memory, index));
        set(STATE, b.snapshot ? stateSection(b.snapshot, knownModels(ctx), outsideModels(ctx)) : recordedSection(ctx, STATE, b.projectId));
    });
    // Main-chat comments on selected text ----------------------------------------------------------------------------------------------------
    pi.registerShortcut(COMMENT_SHORTCUT, {
        description: "Pi Projects: comment on selected text",
        handler: async (ctx) => {
            const b = bound;
            if (!b || b.disposed || steppedDown(b) || ctx.mode !== "tui")
                return;
            const tui = b.tui;
            await commentOnSelection({
                tui,
                clipboard: getNativeClipboard(),
                remote: isRemoteClipboard(),
                getEditorText: () => ctx.ui.getEditorText(),
                setEditorText: (text) => ctx.ui.setEditorText(text),
                askComment: (selection) => askForComment(ctx.ui, tui, selection),
                notify: (message, level) => notify(ctx, message, level),
            });
        },
    });
    // Coordinator tools ------------------------------------------------------------------------------------------------------------------------------
    const TOOL_NAMES = [];
    const tool = (name, label, op, description, parameters, say, prepare) => {
        TOOL_NAMES.push(name);
        pi.registerTool({
            name, label, description, parameters, defaultActive: false,
            // These can stop to ask the user. Whatever the model called next must wait for the answer.
            ...(["answer_decision", "start_task", "finish_worktree", "deliver"].includes(name) ? { executionMode: "sequential" } : {}), promptSnippet: description.split(". ")[0],
            async execute(_id, params, _signal, _update, ctx) {
                await ready();
                let result;
                try {
                    const body = { ...(prepare ? await prepare(params, ctx, _signal) : params) };
                    // Only the dialogs below may set these, never the model.
                    delete body.confirmed;
                    delete body.outsideConfirmed;
                    if (_signal?.aborted)
                        throw new Error("Cancelled before the request was sent. Nothing was done.");
                    result = await send(op, body).catch(async (error) => {
                        if (error.code !== "NEEDS_CONFIRM")
                            throw error;
                        if (op === "start_task" && body.scratch === true) {
                            const { cwd, identity } = error.data;
                            const prompt = `Use this scratch folder for one thread?\n\n${cwd}\n\nThe worker can change files here. This won’t link the folder to the project or grant Pi project trust.`;
                            if (!ctx.hasUI || !await askFirst(ctx, prompt, "No", "Yes") || _signal?.aborted)
                                throw new Error("Scratch folder not approved. No thread started. Do not retry without a new user request.");
                            return send(op, { ...body, confirmed: identity });
                        }
                        const { title, question, words } = error.data;
                        if (!ctx.hasUI)
                            throw new Error("Only the user can confirm this, and there is no screen to ask on. The question is still open.");
                        if (!await askFirst(ctx, `${title}\n\n${question}\n\nYou wrote: "${words.length > 500 ? `${words.slice(0, 500)}…` : words}"`, "No, leave it open", "Yes"))
                            throw new Error("The user did not confirm this. Nothing was done, and the question is still open.");
                        return send(op, { ...body, confirmed: true });
                    });
                }
                catch (error) {
                    const { code, message } = error;
                    throw new Error(code ? `${code}: ${message}` : message);
                }
                receipt(result);
                return { content: [{ type: "text", text: say(result) }], details: result };
            },
        });
    };
    function knownModelObjects(ctx) {
        return ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable();
    }
    function knownModels(ctx) {
        return [...new Set(knownModelObjects(ctx).map((m) => `${m.provider}/${m.id}`))].sort();
    }
    function outsideModels(ctx) {
        return knownModelObjects(ctx).filter((m) => isOutsideApi(m.api)).map((m) => `${m.provider}/${m.id}`);
    }
    function checkModel(model, ctx) {
        if (!model)
            return;
        const slash = model.indexOf("/");
        const provider = model.slice(0, slash), id = model.slice(slash + 1);
        const known = knownModels(ctx);
        if (slash > 0 && known.includes(model))
            return;
        const near = known.filter((m) => m.includes(id.split(/[-.]/)[0] || provider)).slice(0, 8);
        throw new Error(`Model ${model} is not available.${near.length ? ` Similar: ${near.join(", ")}` : ""}`);
    }
    /** For questions the user did not just ask for: they may be typing, so a stray Enter has to mean no. */
    const askFirst = async (ctx, text, no, yes) => (await ctx.ui.select(text, [no, yes])) === yes;
    const modelAskTimeoutMs = () => {
        const value = Number(process.env.PI_PROJECTS_MODEL_ASK_MS);
        return Number.isFinite(value) && value > 0 ? value : 10_000;
    };
    /**
     * A worktree starts from the last commit. Before it is made, the user hears what that leaves out, and decides whether a folder
     * without Git becomes a repository.
     */
    async function checkWorktree(ctx, cwd) {
        const { client } = need();
        const repo = await client.request("check_worktree", { cwd }, 60_000);
        if (repo.state !== "ready") {
            if (repo.problem)
                throw new Error(repo.problem);
            const ask = `${repo.root} ${repo.state === "none" ? "is not a Git repository yet" : "has no commit yet"}. A worktree needs one.\n\nThis ${repo.state === "none" ? "runs git init and " : ""}saves ${repo.files} file${repo.files === 1 ? "" : "s"} as the first commit. Secrets such as .env, and folders such as node_modules, are left out. Nothing leaves this computer.`;
            if (!ctx.hasUI || !await askFirst(ctx, `${repo.state === "none" ? "Set up Git in this folder?" : "Make the first commit?"}\n\n${ask}`, "No", "Yes"))
                throw new Error("The user did not set up Git here, so the thread was not started. It can still run without a worktree.");
            await client.request("init_repo", { cwd }, 120_000);
            return "";
        }
        if (!repo.changedCount)
            return "";
        const files = `${repo.changed.slice(0, 8).join("\n")}${repo.changedCount > 8 ? `\n… and ${repo.changedCount - 8} more` : ""}`;
        if (ctx.hasUI && !await ctx.ui.confirm("Start from the last commit?", `The thread's worktree starts from the last commit, so it will not contain these uncommitted changes:\n\n${files}\n\nChoose No to commit them first.`))
            throw new Error("The user wants their uncommitted changes in the worktree, so the thread was not started. Commit them if the user agrees, then start it again.");
        return ` Not in it: ${repo.changedCount} uncommitted file${repo.changedCount === 1 ? "" : "s"}.`;
    }
    const json = (value) => JSON.stringify(value, null, 1);
    tool("start_task", "Start task", "start_task", "Start a new worker thread for an independent piece of work.", Type.Object({
        title: Type.String({ minLength: 3, maxLength: 80 }),
        brief: Type.String({ description: "Clear task objective, scope boundaries, and completion criteria" }),
        citedMessageIds: Type.Array(Type.String(), { minItems: 1, description: "Mxx IDs of the messages to forward verbatim" }),
        cwd: Type.Optional(Type.String({ description: "Directory within workspaceRoot or allowedRoots, or the exact absolute folder for scratch mode" })),
        scratch: Type.Optional(Type.Boolean({ description: "Ask to use an existing private temporary directory as cwd for only this thread. Does not create a copy. Not for worktrees." })),
        thinkingLevel: Type.Optional(StringEnum(thinkingLevels)),
        model: Type.Optional(Type.String({ description: "Optional provider/modelId override" })),
        modelReason: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "One-line reason for the chosen model or effort; required when you set model or thinkingLevel" })),
        askModel: Type.Optional(Type.Boolean({ description: "Ask the user to confirm an uncertain model/effort choice, and proceed with it after about 10 seconds without a reply. Only for model or effort choice." })),
        artifactIds, dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Thread IDs that must resolve first" })),
        worktree: Type.Optional(Type.Boolean({ description: "Work on a separate branch in its own copy of the files. Only when the user asks for it" })),
    }), (r) => `Started ${r.threadId} · ${r.title}${r.waitingFor.length ? `, waiting for ${r.waitingFor.join(", ")}` : ""}${r.worktree ? ", in its own worktree" : ""}. Using ${r.model ?? "Pi's default model"} (${r.thinkingLevel})${r.modelReason ? ` — ${r.modelReason}` : ""}.`, async (params, ctx, signal) => {
        checkModel(params.model, ctx);
        if (params.worktree && params.scratch)
            throw new Error("Choose scratch or worktree, not both.");
        if (params.modelReason !== undefined)
            params.modelReason = String(params.modelReason).replace(/\s+/g, " ").trim();
        if ((params.model || params.thinkingLevel) && !params.modelReason)
            throw new Error("Give a one-line modelReason when you choose a model or thinkingLevel for a new thread.");
        if (params.askModel) {
            if (!params.modelReason)
                throw new Error("askModel needs a one-line modelReason explaining the choice.");
            if (!params.model && !params.thinkingLevel)
                throw new Error("askModel needs a proposed model or thinkingLevel.");
        }
        if (params.worktree)
            await checkWorktree(ctx, params.cwd);
        if (params.askModel && ctx.hasUI) {
            if (signal?.aborted)
                throw new Error("Cancelled. Nothing was started.");
            const project = bound?.snapshot?.project;
            const model = params.model ?? project?.defaultModel ?? "Pi's default model";
            const effort = params.thinkingLevel ?? project?.defaultThinking ?? "medium";
            const timeout = modelAskTimeoutMs();
            const seconds = Math.max(1, Math.round(timeout / 1000));
            const controller = new AbortController();
            let timedOut = false;
            const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
            const abortWithTool = () => controller.abort();
            signal?.addEventListener("abort", abortWithTool, { once: true });
            let picked;
            try {
                picked = await ctx.ui.select(`Use ${model} (${effort}) for "${params.title}"?\n${params.modelReason}\nThis starts with that choice in about ${seconds}s if you do not reply.`, [`Yes, use ${model} (${effort})`, "No, let me choose"], { signal: controller.signal });
            }
            finally {
                clearTimeout(timer);
                signal?.removeEventListener("abort", abortWithTool);
            }
            if (signal?.aborted)
                throw new Error("Cancelled. Nothing was started.");
            if (picked === "No, let me choose")
                throw new Error("The user wants to choose the model or effort themselves. Ask them what to use, then start the thread with it.");
            if (picked === undefined && !timedOut)
                throw new Error("The model choice was cancelled, so the thread was not started. Ask again or use the project default.");
        }
        const { askModel: _askModel, ...body } = params;
        return body;
    });
    const reviewerInput = Type.Object({
        model: Type.Optional(Type.String({ description: "provider/modelId" })), thinkingLevel: Type.Optional(StringEnum(thinkingLevels)),
        focus: Type.Optional(Type.String({ maxLength: 2000 })), backups: Type.Optional(Type.Array(Type.String())),
    });
    const reviewersInput = Type.Union([Type.Number(), Type.Array(reviewerInput)]);
    tool("deliver", "Deliver", "deliver", "Start a /project deliver run using a workflow from its config folder. Work phases run in order; review phases hand all reviews over together.", Type.Object({
        workflow: Type.Optional(Type.String({ description: "Workflow folder name; default build. Available workflows are listed in pi-projects-state" })),
        title: Type.Optional(Type.String({ minLength: 3, maxLength: 80 })),
        brief: Type.Optional(Type.String({ description: "Outcome, done-when criteria, out of scope and assumptions" })),
        citedMessageIds: Type.Optional(Type.Array(Type.String(), { description: "User message IDs that ask for this delivery" })),
        threadId: Type.Optional(Type.String({ description: "Thread whose agreed plan is the brief, such as T12" })),
        input: Type.Optional(Type.String({ description: "For a workflow starting with a review phase: a folder path, a commit, or a PR number to review" })),
        issue: Type.Optional(Type.String({ description: "GitHub issue as the brief, such as #26 or an issue link; its text is copied once as untrusted data" })),
        pr: Type.Optional(Type.String({ description: "GitHub PR to review first (number or link); reviews are posted as comments and it never pushes or merges" })),
        github: Type.Optional(Type.Boolean({ description: "Optional GitHub publishing: push the branch, open one PR, post review comments, follow CI and merge through GitHub after the user's own approval on the start card" })),
        ciChecks: Type.Optional(Type.Array(Type.String(), { description: "Optional check names to wait for; default is GitHub's required checks, or all checks" })),
        mergeMethod: Type.Optional(StringEnum(["squash", "merge", "rebase"])),
        model: Type.Optional(Type.String({ description: "Override model for all work phases (provider/modelId)" })),
        thinkingLevel: Type.Optional(StringEnum(thinkingLevels)),
        reviewers: Type.Optional(reviewersInput),
        rounds: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })),
        focus: Type.Optional(Type.String({ maxLength: 2000, description: "What reviewers should look hardest at" })),
        also: Type.Optional(Type.String({ maxLength: 10000, description: "Extra instructions for every phase in this delivery" })),
        autoMerge: Type.Optional(Type.Boolean({ description: "Ask to merge the approved commit into the branch checked out at start after completion. Requires the user's own approval on the start card (no timeout)." })),
        maxCostUsd: Type.Optional(Type.Number({ minimum: 0.0001, description: "Optional cost limit in USD (an estimate at list price). Pauses and asks after running turns finish when reached." })),
        overrideSource: Type.Optional(StringEnum(["user", "coordinator"])),
        phaseOverrides: Type.Optional(Type.Array(Type.Object({
            phase: Type.Union([Type.String(), Type.Number()]), model: Type.Optional(Type.String()), thinkingLevel: Type.Optional(StringEnum(thinkingLevels)),
            reviewers: Type.Optional(reviewersInput), rounds: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })),
            focus: Type.Optional(Type.String({ maxLength: 2000 })), instructions: Type.Optional(Type.String({ maxLength: 10000 })),
            source: Type.Optional(StringEnum(["user", "coordinator"])),
        }))),
        assumptions: Type.Optional(Type.String({ maxLength: 2000, description: "What the coordinator assumed because the request did not say" })),
    }), (r) => `Started ${r.workOrderId} · ${r.title} (workflow ${r.workflow}: ${(r.phases ?? []).join(" → ")}). Use /project deliver status ${r.workOrderId} to follow it.`, async (params, ctx, signal) => {
        const checkOverrideModels = (value) => {
            if (!value)
                return;
            if (typeof value.model === "string")
                checkModel(value.model, ctx);
            if (Array.isArray(value.reviewers))
                for (const r of value.reviewers)
                    if (r?.model)
                        checkModel(String(r.model), ctx);
        };
        checkOverrideModels(params);
        for (const over of params.phaseOverrides ?? [])
            checkOverrideModels(over);
        const body = { ...params };
        const preview = await send("preview_delivery", body);
        body.previewFingerprint = preview.fingerprint;
        const title = params.title ?? (params.threadId ? bound?.snapshot?.threads.find((t) => t.id.replace(/^T0*/, "") === params.threadId.toUpperCase().replace(/^T0*/, ""))?.title : undefined) ?? preview.github?.issue?.title ?? (preview.github?.pr ? `Review PR #${preview.github.pr.number}: ${preview.github.pr.title}` : undefined) ?? (params.brief ? titleFrom(params.brief) : preview.workflow?.name ?? "Delivery");
        const card = deliveryCardText(title, params, preview);
        const chosen = await chooseStartCard(ctx, card, preview.needsApproval ? null : cardSeconds(preview), signal, !!preview.needsApproval);
        if (chosen !== "start")
            throw new Error(chosen === "change" ? "Nothing was started. Ask the user what to change in chat, then call deliver again." : "Cancelled. Nothing was started.");
        if (preview.needsApproval)
            await send("confirm_start_card", { fingerprint: preview.fingerprint });
        return body;
    });
    tool("preview_delivery", "Preview workflow", "preview_delivery", "Check a workflow file and show its resolved phases, or return every mistake naming file and field. Use after writing a workflow before starting it.", Type.Object({
        workflow: Type.Optional(Type.String({ description: "Workflow folder name; default build" })),
    }), json);
    tool("update_delivery", "Update delivery", "update_delivery", "Change a delivery's brief, merge a finished delivery when the user asks, or pause, resume or stop it, citing the user's message that asks for it.", Type.Object({
        workOrderId: Type.String(), action: StringEnum(["brief", "pause", "resume", "stop", "merge"]),
        brief: Type.Optional(Type.String({ maxLength: 20000 })),
        citedMessageIds: Type.Optional(Type.Array(Type.String(), { description: "User message IDs that ask for this change" })),
        userMessageId: Type.Optional(Type.String({ description: "The user message that asks for this change" })),
        note: Type.Optional(Type.String({ maxLength: 1000 })),
    }), (r) => (r.briefVersion ? `${r.workOrderId} brief is now version ${r.briefVersion}; all earlier approvals no longer count (status ${r.status}).`
        : r.merge_json ? `${r.workOrderId} is now ${r.status}; merge ${JSON.parse(r.merge_json).state === "merged" ? "merged" : "requested"}.` : `${r.workOrderId} is now ${r.status}.`));
    tool("route_message", "Route", "route_message", "Forward the user's messages, word for word, to an existing thread.", Type.Object({
        threadId: Type.String(), citedMessageIds: Type.Array(Type.String(), { minItems: 1 }),
        coordinatorNote: Type.Optional(Type.String({ maxLength: 1000 })), delivery: StringEnum(["steer", "followUp"]),
        reason: Type.String({ maxLength: 120 }), artifactIds,
    }), (r) => (r.duplicate ? r.note : `Sent to ${r.threadId} · ${r.title}.`));
    tool("set_thread_model", "Model", "set_thread_model", "Change the model or effort of an existing thread, when the user asks for it.", Type.Object({
        threadId: Type.String(), userMessageId: Type.String({ description: "The user message that asks for the change" }),
        model: Type.Optional(Type.String({ description: 'provider/modelId, or "default" for the project default' })),
        thinkingLevel: Type.Optional(StringEnum(thinkingLevels)),
        modelReason: Type.Optional(Type.String({ maxLength: 200, description: "One short line saying why, for example what the user asked for; shown in the thread header and the project report" })),
        retry: Type.Optional(Type.Boolean({ description: "Also run a failed, interrupted or stopped thread again" })),
    }), (r) => `${r.threadId} · ${r.title} uses ${r.model} (${r.thinkingLevel}) ${r.applies}.`, (params, ctx) => { if (params.model !== "default")
        checkModel(params.model, ctx); return params; });
    tool("answer_decision", "Answer", "answer_decision", "Record what the user's reply decided for one pending question and deliver it to the worker.", Type.Object({
        decisionId: Type.String(), userMessageId: Type.String({ description: "The user message that contains the answer" }),
        outcome: StringEnum(["approved", "declined", "answered"]),
        answer: Type.String({ maxLength: 1000, description: "What the user decided" }),
    }), (r) => `${r.decisionId} recorded as ${r.outcome} and delivered to ${r.threadId}.${r.note ? ` ${r.note}.` : ""}`);
    tool("finish_worktree", "Worktree", "finish_worktree", "Merge, keep or discard a thread's worktree when the user asks for it and no question about it is open.", Type.Object({
        threadId: Type.String(), action: StringEnum(["merge", "keep", "discard"]), userMessageId: Type.String({ description: "The user message that asks for it" }),
    }), (r) => `${r.threadId}: ${r.action} started. The result follows as a report.`);
    tool("inspect_task", "Inspect", "inspect_task", "Read a thread's progress, updates, questions and jobs without waking it.", Type.Object({
        threadId: Type.String(), includeRecentUpdates: Type.Optional(Type.Boolean()), maxItems: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
    }), json);
    tool("list_tasks", "Threads", "list_tasks", "List the project's threads.", Type.Object({ states: Type.Optional(Type.Array(Type.String())) }), json);
    tool("list_messages", "Messages", "list_messages", "Find earlier project messages and their Mxx IDs.", Type.Object({
        query: Type.Optional(Type.String()), threadId: Type.Optional(Type.String()), limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
    }), json);
    tool("attach_context", "Attach", "attach_context", "Add a file or folder the user mentioned to the project's Context.", Type.Object({
        path: Type.String({ description: "File or directory path referenced by the user" }), title: Type.Optional(Type.String({ maxLength: 80 })),
        pinToProject: Type.Optional(Type.Boolean({ default: false })),
    }), (r) => (r.kind === "folder" ? `Linked ${r.path}.` : `Added ${r.id} · ${r.title}, version ${r.version}.`), async (params, ctx) => {
        const { isInside } = await import("../src/config/paths.js");
        const project = need().snapshot.project;
        const target = expandHome(params.path, project.workspaceRoot);
        const inside = [project.workspaceRoot, ...project.allowedRoots].some((root) => isInside(realOrSelf(target), realOrSelf(root)));
        // Reaching outside the project's folders is the user's call, not the model's.
        if (!inside && !(ctx.hasUI && await ctx.ui.confirm("Add to the project?", `${target} is outside this project's folders. Workers will be able to use it.`)))
            throw new Error("The user did not allow this path.");
        return { ...params, path: target, userInitiated: !inside };
    });
    tool("resolve_task", "Resolve", "resolve_task", "Mark a thread resolved, or reopen it.", Type.Object({
        threadId: Type.String(), resolved: Type.Boolean(), summary: Type.Optional(Type.String({ maxLength: 400 })),
    }), (r) => (r.decisionId ? `${r.threadId} has work in its worktree, so the user is asked what to do with it (${r.decisionId}).` : `${r.threadId} is ${r.state}.`));
    tool("update_memory", "Remember", "update_memory", "Save a lasting decision or fact for this project. Reusing a slug replaces that note.", memorySchema, (r) => `Saved to ${r.path}.`);
    tool("retire_memory", "Retire note", "retire_memory", RETIRE_MEMORY, retireMemorySchema, (r) => `Retired ${r.slug}. Its contents are in ${r.path}.`);
    tool("update_progress", "Progress", "update_progress", "Maintain the project's short top-level progress list shown at the top of Overview. Each call replaces the whole list; pass an empty items list to clear it.", Type.Object({
        items: Type.Array(Type.Object({
            status: StringEnum(["done", "in_progress", "pending"]),
            text: Type.String({ minLength: 1, maxLength: 180, description: "Short top-level item, not per-thread detail" }),
            threadId: Type.Optional(Type.String({ maxLength: 16, description: "Optional thread this item relates to, such as T02" })),
        }), { maxItems: 12 }),
    }), (r) => r.done === 0 && r.pending === 0 && r.inProgress === 0 ? "Progress cleared."
        : `Progress updated: ${r.done}/${r.done + r.inProgress + r.pending} done${r.inProgress ? `, ${r.inProgress} in progress` : ""}${r.pending ? `, ${r.pending} pending` : ""}.`);
    // Commands ------------------------------------------------------------------------------------------------------------------------------------------
    async function reopen(ctx, op, body) {
        try {
            return await send(op, body);
        }
        catch (error) {
            if (error.code !== "TARGET_RESOLVED" || !ctx.hasUI)
                throw error;
            if (!await ctx.ui.confirm(`Reopen ${String(body.threadId).toUpperCase()}?`, error.message))
                return undefined;
            return send(op, { ...body, reopen: true });
        }
    }
    async function sendTo(ctx, threadId, text, images) {
        receipt(await reopen(ctx, "reply_thread", { threadId, text, images }));
    }
    const command = (name, description, run, complete) => pi.registerCommand(name, {
        description, getArgumentCompletions: complete,
        handler: async (args, ctx) => { try {
            await run(args.trim(), ctx);
        }
        catch (error) {
            notify(ctx, error.message, "error");
        } },
    });
    const splitThread = (args) => {
        const match = /^(t\d+)\b\s*([\s\S]*)$/i.exec(args);
        if (!match)
            throw new Error("Name a thread first, for example T12.");
        return [match[1], match[2].trim()];
    };
    command("project", "Manage the Pi project in this conversation", async (args, ctx) => {
        const [, sub = "", rest = ""] = /^(\S*)\s*([\s\S]*)$/.exec(args);
        switch (sub) {
            case "init": return init(rest, ctx);
            case "open": return open(rest, ctx);
            case "list": return list(ctx);
            case "":
            case "help":
                showText(ctx, HELP);
                return;
            case "status":
                await refresh(need());
                showText(ctx, statusText(need()));
                return;
            case "report": {
                const result = await send("project_report");
                showText(ctx, [`Project report · ${result.id} v${result.version}`, ...result.summary, "", `Full report: ${result.path}`].join("\n"));
                return;
            }
            case "overview": {
                const b = need();
                if (!b.rex.available)
                    throw new Error(b.rex.problem);
                await b.client.request("open_rex_view", { scope: "overview", focus: true });
                return;
            }
            case "add": {
                const pin = /(^|\s)--pin(\s|$)/.test(rest);
                const target = rest.replace(/(^|\s)--pin(?=\s|$)/, " ").trim().replace(/^(["'])(.*)\1$/, "$2");
                if (!target)
                    throw new Error("Usage: /project add <path> [--pin]");
                const b = need();
                const result = await b.client.request("attach_context", { path: expandHome(target, b.snapshot.project.workspaceRoot), pinToProject: pin, userInitiated: true });
                notify(ctx, result.kind === "folder" ? `Linked folder ${result.path}` : `Added ${result.id} · ${result.title}${pin ? " (pinned)" : ""}`);
                return;
            }
            case "goal":
                await send("set_project", { goal: rest });
                notify(ctx, "Goal saved.");
                return;
            case "model": {
                const b = need();
                const current = async () => (await refresh(b), b.snapshot.project.defaultModel);
                if (!rest) {
                    const now = await current();
                    if (ctx.mode !== "tui") {
                        showText(ctx, `Threads that do not name a model use ${now ?? "Pi's default model"}. Use /project model <provider/id> to change it, or /project model default to reset.`);
                        return;
                    }
                    const choices = new Map();
                    choices.set("Pi's default model", null);
                    for (const model of knownModels(ctx))
                        choices.set(model, model);
                    const picked = await ctx.ui.select(`Default model for threads (now: ${now ?? "Pi's default model"}${now && !choices.has(now) ? " · not available" : ""})`, [...choices.keys()]);
                    if (!picked)
                        return;
                    const next = choices.get(picked);
                    await send("set_project", { defaultModel: next });
                    notify(ctx, next ? `Threads that do not name a model now use ${next}.` : "Threads that do not name a model now use Pi's default model.");
                    return;
                }
                const wanted = rest.trim();
                const value = ["default", "none"].includes(wanted.toLowerCase()) ? null : wanted;
                if (value)
                    checkModel(value, ctx);
                const { defaultModel } = await send("set_project", { defaultModel: value });
                notify(ctx, defaultModel ? `Threads that do not name a model now use ${defaultModel}.` : "Threads that do not name a model now use Pi's default model.");
                return;
            }
            case "workers":
                await send("set_project", { maxConcurrentWorkers: Number(rest) });
                notify(ctx, `Up to ${Number(rest)} threads will run at once.`);
                return;
            case "start-task": return startTask(rest, ctx);
            case "message-task": return messageTask(rest, ctx);
            case "stop-task": return stopTask(rest, ctx);
            case "retry-task": return retryTask(rest, ctx);
            case "resolve-task": return resolveTask(rest, ctx);
            case "reopen-task": return reopenTask(rest, ctx);
            case "worktree": return worktreeTask(rest, ctx);
            case "deliver": return deliveryCommand(rest, ctx);
            case "close": return close(ctx);
            case "stop": {
                if (rest) {
                    const thread = /^t\d+\b/i.exec(rest)?.[0];
                    throw new Error(thread ? `To stop one thread use /project stop-task ${thread}${/\s--jobs\b/.test(rest) ? " --jobs" : ""}. /project stop with no arguments stops the whole project.`
                        : "To stop one thread use /project stop-task T12 [--jobs]. /project stop with no arguments stops the whole project.");
                }
                return stop(ctx);
            }
            case "restart": return restart(ctx);
            case "archive": return stop(ctx, true);
            default: throw new Error(`Unknown command: /project ${sub}. Try /project help.`);
        }
    }, (prefix) => projectArgumentCompletions(prefix, bound?.snapshot?.threads ?? []));
    /** Asks which project to open. Needed when a folder has none, or has several from before "one project per folder". */
    async function pick(ctx, title, rows) {
        if (!ctx.hasUI)
            throw new Error(`${title} Use /project open <id>: ${rows.map((p) => `${p.name} (${p.project_id})`).join(", ")}`);
        const labels = rows.map((p) => `${p.name} · ${p.workspace_root} · ${p.project_id}${p.archived_at ? " · archived" : ""}`);
        const picked = await ctx.ui.select(title, labels);
        return picked ? rows[labels.indexOf(picked)] : undefined;
    }
    const SEVERAL = "This folder has several projects from an earlier version. Open which one? To keep only one, open each of the others and use /project archive.";
    const markFrom = (from) => from === "coordinator" ? " (coordinator chose)" : from === "user" ? " (from user)" : from === "default" ? " (default)" : "";
    function cardSeconds(p) {
        const env = Number(process.env.PI_PROJECTS_DELIVER_CONFIRM_MS);
        if (Number.isFinite(env) && env >= 0)
            return env / 1000;
        return p.confirmSeconds ?? 15;
    }
    function deliveryCardText(title, params, p) {
        const lines = [`Deliver · ${title}`, `Workflow     ${p.workflow.name} (${p.workflow.source}) — ${p.workflow.description || "no description"}`];
        for (const [index, ph] of (p.phases ?? []).entries()) {
            lines.push(`Phase ${index + 1}      ${ph.name} (${ph.type}${ph.output ? `, ${ph.output}` : ""}) — ${ph.description}`);
            if (ph.type === "work") {
                lines.push(`  model ${ph.model?.value ?? "project default"}${markFrom(ph.model?.from)} · effort ${ph.thinkingLevel?.value ?? "default"}${markFrom(ph.thinkingLevel?.from)}${ph.check ? ` · check: ${ph.check}` : ""}${ph.askBeforeNext ? " · waits for you before going on" : ""}`);
                if (ph.backups?.length)
                    lines.push(`  backups: ${ph.backups.join(", ")}`);
            }
            else {
                lines.push(`  reviewers ${ph.reviewers}${markFrom(ph.reviewersFrom)} · rounds ${ph.rounds}${markFrom(ph.roundsFrom)}${ph.askBeforeNext ? " · waits for you before going on" : ""}`);
                for (const [i, r] of (ph.reviewerConfigs ?? []).entries())
                    lines.push(`    review ${i + 1}: ${r.model ?? "project default"}${markFrom(r.modelFrom)} · ${r.thinkingLevel ?? "default"}${markFrom(r.thinkingFrom)}${r.focus ? ` · focus: ${String(r.focus).slice(0, 160)}` : ""}${r.backups?.length ? ` · backups: ${r.backups.join(", ")}` : ""}`);
            }
        }
        const hasCommit = (p.phases ?? []).some((ph) => ph.type === "work" && ph.output === "commit");
        const ghPublish = p.github?.mode === "publish";
        if (p.github) {
            lines.push(`GitHub       ${p.github.repo} (remote ${p.github.remote}: ${p.github.remoteUrl})`);
            if (p.github.mode === "read")
                lines.push(`Issue        ${p.github.issue ? `#${p.github.issue.number} ${String(p.github.issue.title).slice(0, 100)}` : ""} — read only; nothing will be written to GitHub`);
            else if (ghPublish)
                lines.push(`GitHub here  ${p.github.actions.join(", ")}. Every public action waits for your own approval here (no timeout).`);
            else {
                lines.push(`PR review    PR #${p.github.pr?.number} at ${String(p.github.commit ?? "").slice(0, 12)} — ${p.github.actions.join(", ")} only. Never pushes or merges. Waits for your own approval here (no timeout).`);
                if (p.github.fork)
                    lines.push(`Fork warning Code from fork ${p.github.headRepo} will run on this computer.`);
            }
        }
        if (p.autoMerge === true)
            lines.push(ghPublish
                ? `Auto-merge   Yes: after completion and passing GitHub checks, merges PR #${p.github.pr?.number ?? "(PR)"} through GitHub into ${p.github.base ?? "the base branch"} (${p.mergeMethod ?? "squash"} unless configured). Waits for your own approval here, with no timeout.`
                : "Auto-merge   Yes: after completion, merges the approved commit into the branch checked out at start (strict fast-forward; nothing pushed). Waits for your own approval here, with no timeout.");
        else if (ghPublish)
            lines.push("At the end   Asks whether to merge the PR through GitHub after checks pass or leave it open");
        else if (p.github?.mode === "review")
            lines.push("At the end   Posts review comments on the PR; nothing is pushed or merged");
        else if (hasCommit && p.mergeNote)
            lines.push(`At the end   ${p.mergeNote}`);
        else if (hasCommit)
            lines.push("At the end   Asks whether to merge the approved commit into the branch checked out at start or leave the branch; nothing pushed");
        else
            lines.push("At the end   File outputs are kept; nothing pushed");
        if (typeof p.maxCostUsd === "number")
            lines.push(`Cost limit   $${p.maxCostUsd} (an estimate at list price; running turns finish, then it pauses and asks)`);
        if (params.input)
            lines.push(`Input        ${String(params.input).slice(0, 300)}`);
        if (params.also)
            lines.push(`Extra        ${String(params.also).slice(0, 300)}`);
        if (params.assumptions)
            lines.push(`Assumes      ${String(params.assumptions).slice(0, 300)}`);
        if (params.brief)
            lines.push(`Brief        ${String(params.brief).slice(0, 400)}`);
        const start = p.needsApproval ? (p.github?.public ? "Waits for your own approval (no timeout) before any public GitHub action" : p.autoMerge === true ? "Waits for your own approval (no timeout) before starting with auto-merge" : "Waits for your own approval (no timeout): the coordinator chose some settings")
            : cardSeconds(p) === 0 ? "Starts now" : `Starts in ${Math.round(cardSeconds(p))} s without a reply`;
        lines.push(`${start} · Start now · Change in chat · Cancel`);
        return lines.join("\n");
    }
    async function chooseStartCard(ctx, card, confirmSeconds, signal, needsApproval = false) {
        showText(ctx, card);
        if (!ctx.hasUI) {
            if (needsApproval)
                throw new Error("The user must approve the settings the coordinator chose, and there is no screen to ask on. Nothing was started.");
            return "start";
        }
        if (!needsApproval && confirmSeconds === 0)
            return "start";
        if (signal?.aborted)
            return "cancel";
        const options = ["Start now", "Change in chat", "Cancel"];
        if (confirmSeconds === null) {
            const picked = await ctx.ui.select(card, options);
            return picked === "Start now" ? "start" : picked === "Change in chat" ? "change" : "cancel";
        }
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, Math.round(confirmSeconds * 1000)));
        const abortWithTool = () => controller.abort();
        signal?.addEventListener("abort", abortWithTool, { once: true });
        let picked;
        try {
            picked = await ctx.ui.select(card, options, { signal: controller.signal });
        }
        finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abortWithTool);
        }
        if (signal?.aborted)
            return "cancel";
        if (picked === "Start now")
            return "start";
        if (picked === "Change in chat")
            return "change";
        if (picked === undefined && timedOut)
            return "start";
        return "cancel";
    }
    function deliveryStatusText(d) {
        const o = d.order;
        const lines = [
            `${o.id} · ${o.title} · ${o.status}`, `Workflow: ${o.workflowName} — ${o.workflowDescription}`,
            `Phase ${o.phaseIndex + 1}/${o.phases.length}: ${o.phaseName}${o.statusReason ? ` · ${o.statusReason}` : ""}`,
            `Brief v${o.briefVersion}: ${String(o.brief).split("\n")[0]}`,
            ...(o.githubRepo ? [`GitHub: ${o.githubRepo} (${o.githubMode}${o.githubPr ? ` · PR #${o.githubPr}${o.githubPrUrl ? ` ${o.githubPrUrl}` : ""}` : ""}${o.githubState ? ` · ${o.githubState}` : ""}${o.githubCi ? ` · checks ${o.githubCi}` : ""})`] : []),
            ...(o.githubMessage ? [`GitHub note: ${o.githubMessage}`] : []),
            ...(o.branch ? [`Branch: ${o.branch} (${o.githubMode === "publish" ? "pushed to GitHub" : "local; nothing pushed"})`] : []),
            ...(o.implementerThreadIds.length ? [`Work threads: ${o.implementerThreadIds.join(", ")}`] : []),
            ...(o.reviewerThreadIds.length ? [`Reviewer threads: ${o.reviewerThreadIds.join(", ")}`] : []),
            ...(o.roundsLimit ? [`Rounds: ${o.round} of ${o.roundsLimit}${o.checkStatus ? ` · checks ${o.checkStatus}` : ""}`] : []),
            `Phases: ${o.phases.map((p, i) => `${i + 1}. ${p.name} (${p.type}${p.output ? `, ${p.output}` : ""})`).join(" → ")}`,
            `Members: ${d.members.map((m) => `${m.threadId} p${m.phaseIndex + 1} ${m.role}${m.model ? ` ${m.model}` : ""}${m.branch ? ` ${m.branch}` : ""}`).join("; ")}`,
            `Cost: about $${Number(o.costUsd ?? 0).toFixed(4)}${o.maxCostUsd ? ` of $${o.maxCostUsd} limit` : ""} (an estimate at list price)${o.autoMerge ? " · auto-merge after approval" : ""}`,
            ...(o.mergeState ? [`Merge: ${o.mergeState}${o.mergeMessage ? ` — ${o.mergeMessage}` : ""}`] : []),
        ];
        for (const r of d.rounds)
            if (r.check) {
                const c = r.check;
                lines.push(`  Phase ${r.phaseIndex + 1} round ${r.number} ${r.kind} ${String(r.version ?? "").slice(0, 24)}: checks ${c.status}${c.flaky ? " (flaky)" : ""}${c.attempts ? ` after ${c.attempts} attempt(s)` : ""}${c.note ? ` — ${c.note}` : ""}`);
                if (r.summary)
                    lines.push(`    Summary: ${String(r.summary).slice(0, 200)}`);
            }
        for (const r of d.reviews) {
            lines.push(`  Phase ${r.phaseIndex + 1} round ${r.round} · ${r.threadId} · ${r.verdict} at ${String(r.version).slice(0, 24)}${r.findings.length ? ` (${r.findings.length} finding${r.findings.length === 1 ? "" : "s"})` : ""}`);
            for (const f of r.findings)
                lines.push(`    ${f.id} [${f.blocking ? "blocking" : "optional"}]${f.title ? ` ${f.title}` : ""}: ${String(f.what).slice(0, 200)}`);
        }
        for (const a of d.answers)
            lines.push(`  Answer ${a.finding_id}: ${a.answer}${a.detail ? ` — ${String(a.detail).slice(0, 160)}` : ""}`);
        for (const q of d.decisions)
            lines.push(`  Question ${q.id}: ${q.status}${q.outcome ? ` (${q.outcome}: ${q.answer})` : ""} — ${q.question}`);
        return lines.join("\n");
    }
    async function deliveryCommand(args, ctx) {
        const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim());
        const first = match?.[1] ?? "", rest = (match?.[2] ?? "").trim();
        if (!first || first === "status") {
            const id = first === "status" ? rest : "";
            const b = need();
            await refresh(b);
            if (id) {
                const detail = await b.client.request("delivery_status", { workOrderId: id });
                showText(ctx, deliveryStatusText(detail));
                return;
            }
            const workflows = b.snapshot?.workflows ?? [];
            const orders = b.snapshot?.workOrders ?? [];
            const lines = ["Workflows", ...workflows.map((w) => `  ${w.name} (${w.source}) — ${w.description || "no description"}${w.errors?.length ? `\n    INVALID: ${w.errors.join("\n    ")}` : ""}`)];
            lines.push("", orders.length ? "Deliveries" : "No deliveries yet. Start one with /project deliver <request or T12>, or /project deliver <workflow> <request>.");
            for (const o of orders)
                lines.push(`  ${o.id} · ${o.title} · ${o.status} · ${o.workflowName} · phase ${o.phaseIndex + 1} ${o.phaseName}${o.roundsLimit ? ` · round ${o.round}/${o.roundsLimit}` : ""}${o.statusReason ? ` · ${o.statusReason}` : ""}`);
            showText(ctx, lines.join("\n"));
            return;
        }
        if (["pause", "resume", "stop", "merge"].includes(first)) {
            if (first === "merge") {
                const result = await send("deliver_merge", { workOrderId: rest || undefined });
                await refresh(need());
                let info = null;
                try {
                    info = result.merge_json ? JSON.parse(result.merge_json) : null;
                }
                catch { }
                notify(ctx, info?.state === "merged" ? `${result.id} is already merged into ${info?.target ?? "the target"}.`
                    : result.githubMode === "publish" ? `${result.id}: merging PR #${result.githubPr ?? "(PR)"} through GitHub into ${info?.target ?? "the base branch"}. The result follows as a report; your local branch is not touched.`
                        : `${result.id}: merging into ${info?.target ?? "the starting branch"}. The result follows as a report; nothing is pushed.`);
                return;
            }
            const result = await send(`deliver_${first}`, { workOrderId: rest || undefined });
            await refresh(need());
            notify(ctx, first === "pause" ? `${result.id} is paused. /project deliver resume ${result.id} continues.`
                : first === "resume" ? `${result.id} resumed (${result.status}).`
                    : `${result.id} stopped. Its outputs are kept.`);
            return;
        }
        const b = need();
        await refresh(b);
        const workflowNames = new Set((b.snapshot?.workflows ?? []).map((w) => w.name));
        let workflow;
        let request = args.trim();
        if (workflowNames.has(first) && (first !== "build" || !rest)) {
            workflow = first;
            if (!rest) {
                showText(ctx, `${first} — ${(b.snapshot?.workflows ?? []).find((w) => w.name === first)?.description ?? ""}\nPhases: ${((b.snapshot?.workflows ?? []).find((w) => w.name === first)?.phases ?? []).map((p, i) => `${i + 1}. ${p.name} (${p.type}${p.output ? `, ${p.output}` : ""})`).join(" → ")}`);
                return;
            }
            request = rest;
        }
        const threadMatch = /^t0*(\d+)$/i.exec(request);
        if (threadMatch) {
            const threadId = "T" + threadMatch[1].padStart(2, "0");
            const body = { threadId, ...(workflow ? { workflow } : {}) };
            const thread = b.snapshot?.threads.find((t) => t.id === threadId);
            if (!thread)
                throw new Error(`No thread ${threadId} in this project`);
            const preview = await send("preview_delivery", body);
            body.previewFingerprint = preview.fingerprint;
            const card = deliveryCardText(thread.title, body, preview);
            const chosen = await chooseStartCard(ctx, card, preview.needsApproval ? null : cardSeconds(preview), undefined, !!preview.needsApproval);
            if (chosen === "change") {
                notify(ctx, "Nothing was started. Tell the coordinator what to change, then say deliver again.");
                return;
            }
            if (chosen !== "start") {
                notify(ctx, "Cancelled. Nothing was started.");
                return;
            }
            if (preview.needsApproval)
                await send("confirm_start_card", { fingerprint: preview.fingerprint });
            const result = await send("deliver", body);
            notify(ctx, `Started ${result.workOrderId} from ${threadId}. /project deliver status ${result.workOrderId} follows it.`);
            return;
        }
        const isIssue = /^(?:#?\d+|https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/issues\/\d+)$/i.test(request);
        const isPr = /^(?:review\s+)?(?:pr\s*#?\d+|pull\s*#?\d+|https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/pull\/\d+)$/i.test(request);
        const { messageId } = await send("record_chat_message", { author: "user", text: request });
        const body = isIssue
            ? { issue: request, citedMessageIds: [messageId], ...(workflow ? { workflow } : {}) }
            : isPr ? { pr: request, citedMessageIds: [messageId], ...(workflow ? { workflow } : {}) }
                : { brief: request, citedMessageIds: [messageId], title: titleFrom(request), ...(workflow ? { workflow } : {}) };
        const preview = await send("preview_delivery", body);
        body.previewFingerprint = preview.fingerprint;
        const title = typeof body.title === "string" ? body.title : preview.github?.issue?.title ?? (preview.github?.pr ? `Review PR #${preview.github.pr.number}: ${preview.github.pr.title}` : preview.workflow?.name ?? "Delivery");
        const card = deliveryCardText(title, body, preview);
        const chosen = await chooseStartCard(ctx, card, preview.needsApproval ? null : cardSeconds(preview), undefined, !!preview.needsApproval);
        if (chosen === "change") {
            notify(ctx, "Nothing was started. Tell the coordinator what to change, then say deliver again.");
            return;
        }
        if (chosen !== "start") {
            notify(ctx, "Cancelled. Nothing was started.");
            return;
        }
        if (preview.needsApproval)
            await send("confirm_start_card", { fingerprint: preview.fingerprint });
        const result = await send("deliver", body);
        notify(ctx, `Started ${result.workOrderId} · ${result.title} (workflow ${result.workflow}). /project deliver status ${result.workOrderId} follows it.`);
    }
    async function init(name, ctx) {
        if (bound)
            throw new Error(`This conversation already holds ${bound.snapshot?.project.name ?? "a project"}. Use /project close first.`);
        const rex = await requireRex(ctx);
        if (!rex.available)
            return;
        if (!resolvePiBin(agentDir))
            throw new Error("The pi command was not found, so workers cannot start. Set PI_BIN to its path.");
        const { IndexDb, Store } = await load();
        const root = realOrSelf(ctx.cwd);
        const openExisting = async (row) => {
            notify(ctx, `This folder already has a project, ${row.name}, so that one opens. To start fresh, use /project archive and then /project init.`);
            await finishOpen(ctx, row, rex);
        };
        const existing = IndexDb.use(projectsRoot, (db) => db.byWorkspace(root));
        if (existing.length) {
            const row = existing.length > 1 ? await pick(ctx, SEVERAL, existing) : existing[0];
            if (row)
                await openExisting(row);
            return;
        }
        const file = ctx.sessionManager.getSessionFile();
        if (!file)
            throw new Error("This conversation is not saved, so it cannot hold a project. Start Pi without --no-session.");
        const id = `P-${randomBytes(4).toString("hex")}`;
        const title = (name || path.basename(root) || "Project").slice(0, 80);
        const paths = projectPaths(projectsRoot, id);
        ensureProjectDirs(paths);
        const store = new Store(paths.db, id);
        try {
            store.createProject({ name: title, workspaceRoot: root, sessionFile: file, model: null, thinking: "medium" });
        }
        finally {
            store.close();
        }
        writeFileSync(paths.instructions, "", { mode: 0o600 });
        const taken = IndexDb.use(projectsRoot, (db) => db.claim(id, title, root));
        if (taken) { // Another Pi created this folder's project a moment ago. Ours is still empty.
            rmSync(paths.dir, { recursive: true, force: true });
            return openExisting(taken);
        }
        const rows = IndexDb.use(projectsRoot, (db) => db.list());
        await finishOpen(ctx, rows.find((p) => p.project_id === id), rex);
        const near = rows.filter((p) => !p.archived_at && p.project_id !== id && (isInside(root, p.workspace_root) || isInside(p.workspace_root, root)));
        if (near.length)
            notify(ctx, `This folder overlaps with ${near.slice(0, 3).map((p) => `${p.name} (${p.workspace_root})`).join(", ")}${near.length > 3 ? ` and ${near.length - 3} more` : ""}. Threads in both can change the same files.`, "warning");
    }
    /**
     * Opens the project in its last conversation, so that the coordinator goes on where it left off. If that one cannot be used,
     * the current conversation takes the project, or a new one if this one cannot. Pi ties a conversation to one folder, so
     * switching also moves Pi to the project's folder, with its tools, settings and instructions.
     */
    async function finishOpen(ctx, row, rex) {
        const { IndexDb, sameFile } = await load();
        const check = rex ?? await requireRex(ctx);
        if (!check.available)
            return;
        const id = row.project_id, root = row.workspace_root, here = root === realOrSelf(ctx.cwd);
        // Check what can be checked before anything changes.
        if (!existsSync(root))
            throw new Error(`${row.name} works in ${root}, which does not exist now.`);
        const current = ctx.sessionManager.getSessionFile();
        if (!current)
            throw new Error("This conversation is not saved, so it cannot hold a project. Start Pi without --no-session.");
        const { last, holder, inLast, inCurrent } = IndexDb.use(projectsRoot, (db) => {
            const last = db.lastConversation(id);
            return { last, holder: db.leaseHolder(id), inLast: last && db.openIn(last), inCurrent: db.openIn(current) };
        });
        if (holder && !await askTakeover(ctx, holder))
            return;
        // Another Pi may still be writing to the conversation that the project is taken over from.
        const other = holder ?? inLast;
        const problem = last && !sameFile(last, current) ? (other ? `may still be in use by another Pi (PID ${other})` : whyNotResume(last, root)) : undefined;
        const resume = last && !sameFile(last, current) && !problem ? last : undefined;
        const stay = here && !resume && !inCurrent;
        const note = problem ? ` Its last conversation ${problem}, so the project is in ${stay ? "this" : "a new"} one. That conversation: ${last}` : "";
        if (stay) {
            if (await bind(ctx, id, check, holder))
                announce(ctx, row, !!bound?.client, note);
            return;
        }
        if (!ctx.isIdle())
            throw new Error("Pi is still answering. Open the project when it is done, or press Esc first.");
        const said = !here ? ` Pi moved to ${root}${resume ? " and is back in the project's conversation" : ""}.`
            : resume ? " Pi is back in the project's last conversation."
                : problem ? "" : " This is a new conversation, because the other one is open in another Pi.";
        await switchTo(ctx, row, resume, holder, said + note);
    }
    function announce(ctx, row, running, more = "") {
        if (!running)
            notify(ctx, `Project ${row.name} is saved, but its supervisor is not running yet. Pi keeps trying in the background.${more}`, "warning");
        else {
            const model = bound?.snapshot?.project.defaultModel;
            notify(ctx, `Project ${row.name} is ${row.archived_at ? "back from the archive and " : ""}open.${more} Threads use ${model ?? "Pi's default model"}; change that with /project model. Say what you want done, or type /project help.`);
        }
    }
    /** Switches Pi to the project's conversation, or to a new one in its folder. Cancelling or failing changes nothing. */
    async function switchTo(ctx, row, resume, over, said) {
        const { IndexDb, readLock } = await load();
        const id = row.project_id, manager = ctx.sessionManager, left = manager.getSessionFile();
        // Pi itself saves a conversation only after its first message to the model, so one with just shell commands has no file yet.
        const transcript = [manager.getHeader(), ...manager.getEntries()];
        const hasMessages = transcript.some((e) => e?.type === "message" && e.message.role !== "system");
        let file = resume;
        if (!file) {
            const fresh = SessionManager.create(row.workspace_root, manager.getCustomSessionDir?.());
            file = fresh.getSessionFile();
            mkdirSync(path.dirname(file), { recursive: true });
            // Pi reads the folder from the first line of the file, and would not write that line until the first answer.
            writeFileSync(file, `${JSON.stringify(fresh.getHeader())}\n`, { mode: 0o600, flag: "wx" });
        }
        const target = file;
        const dropFresh = () => { if (!resume)
            rmSync(target, { force: true }); };
        // The next conversation's session_start finds its project through this entry.
        const { taken, blocker, before } = IndexDb.use(projectsRoot, (db) => db.open(id, target, { over, arriving: true }));
        if (!before) {
            dropFresh();
            throw new Error(taken ? archivedBehind(row.name, taken) : openedElsewhere(row.name, blocker));
        }
        const old = bound && bound.projectId !== id ? bound : undefined;
        const undo = () => {
            IndexDb.use(projectsRoot, (db) => db.undoOpen(id, target, before));
            dropFresh();
            if (old && !old.disposed)
                void old.client?.request("open_rex_view", { scope: "overview", focus: false }, 30_000).catch(() => { });
        };
        const tell = !hasMessages ? "" : ` The conversation you were in stays saved; ${old ? `/project open ${old.projectId} goes back to it`
            : `/resume goes back to it${row.workspace_root === realOrSelf(ctx.cwd) ? "" : " (press Tab there to list all folders)"}`}.`;
        // The pane beside this chat shows one project. The old project's work goes on without it.
        await old?.client?.request("close_overview", {}, 2000).catch(() => { });
        let next;
        try {
            // From here on this extension instance is replaced, so the callback uses only plain values and its own ctx.
            const { cancelled } = await ctx.switchSession(target, { withSession: async (now) => { next = now; } });
            if (cancelled) {
                undo();
                notify(ctx, `${row.name} was not opened, because the switch to its conversation was cancelled.`, "warning");
                return;
            }
        }
        catch (error) {
            if (!next)
                undo();
            throw error;
        }
        if (hasMessages && !existsSync(left))
            writeFileSync(left, transcript.map((e) => `${JSON.stringify(e)}\n`).join(""), { mode: 0o600, flag: "wx" });
        // The conversation is there, but the project could not be opened in it, and bind() has said why.
        if (IndexDb.use(projectsRoot, (db) => { const failed = db.arriving(id) || db.lostTo(id) !== undefined; if (failed) {
            db.undoOpen(id, target, before);
            db.enter(target);
        } return failed; })) {
            if (next)
                notify(next, `${row.name} is not open.${tell}`, "warning");
            return;
        }
        // Said last, because Pi's own "Resumed session" line replaces whatever was there.
        if (next)
            announce(next, row, !!readLock(projectsRoot, id), said + tell);
    }
    async function list(ctx) {
        const { IndexDb } = await load();
        const [all, held] = IndexDb.use(projectsRoot, (db) => { const rows = db.list(); return [rows, new Set(rows.filter((p) => db.leaseHolder(p.project_id)).map((p) => p.project_id))]; });
        if (!all.length) {
            showText(ctx, `There are no projects yet. Use /project init.\nProjects are stored in ${projectsRoot}`);
            return;
        }
        const lines = (rows) => rows.flatMap((p) => {
            const where = bound?.projectId === p.project_id ? " · open here" : held.has(p.project_id) ? " · open in another Pi" : "";
            return [`${p.name} · ${p.project_id}${where}`, `  ${p.workspace_root}`];
        });
        const archived = all.filter((p) => p.archived_at);
        showText(ctx, ["Projects, most recently used first", "", ...lines(all.filter((p) => !p.archived_at)), ...(archived.length ? ["", "Archived", "", ...lines(archived)] : []),
            "", "Open one with /project open <name or id>. Pi moves to its folder.", `Stored in ${projectsRoot}`].join("\n"));
    }
    async function open(query, ctx) {
        const rex = await requireRex(ctx);
        if (!rex.available)
            return;
        const { IndexDb } = await load();
        const all = IndexDb.use(projectsRoot, (db) => db.list());
        const active = all.filter((p) => !p.archived_at);
        let matches, title = "More than one project matches. Open which one?";
        if (query) {
            const q = query.toLowerCase();
            const find = (rows) => {
                const exact = rows.filter((p) => p.project_id.toLowerCase() === q || p.name.toLowerCase() === q);
                return exact.length ? exact : rows.filter((p) => p.name.toLowerCase().includes(q));
            };
            matches = all.filter((p) => p.project_id.toLowerCase() === q);
            if (!matches.length)
                matches = find(active);
            if (!matches.length)
                matches = find(all);
            if (!matches.length)
                throw new Error(`No project matches "${query}". See /project list.`);
        }
        else {
            // This folder's project, or else the nearest one above it, the way Git finds a repository.
            let dir = realOrSelf(ctx.cwd);
            while (!(matches = active.filter((p) => p.workspace_root === dir)).length && path.dirname(dir) !== dir)
                dir = path.dirname(dir);
            title = SEVERAL;
            if (!matches.length) {
                if (!active.length)
                    throw new Error(all.length ? "Every project is archived. See /project list, or use /project init." : "There are no projects yet. Use /project init.");
                const row = await pick(ctx, "This folder has no project. Open one from another folder?", active);
                matches = row ? [row] : [];
            }
        }
        const project = matches.length > 1 ? await pick(ctx, title, matches) : matches[0];
        if (!project)
            return;
        if (bound?.projectId === project.project_id && project.workspace_root === realOrSelf(ctx.cwd)) {
            notify(ctx, "That project is already open here.");
            return;
        }
        await finishOpen(ctx, project, rex);
    }
    /** Leaves the project. Its threads, queued work and jobs go on, and wait for the user where they need an answer. */
    async function close(ctx) {
        const b = bound;
        if (!b)
            return void need();
        if (steppedDown(b))
            return;
        // If the supervisor is restarting, the next one has to close the panes. Without that they stay, and keep it running.
        let online = false, gone;
        for (let tries = 0; tries < 3 && !online; tries++) {
            try {
                gone = (await ready(15_000, gone)).client;
            }
            catch {
                if (b.disposed)
                    return;
                break;
            }
            // Another Pi may have the project by now, and these would be its panes.
            if (bound !== b || steppedDown(b))
                return;
            online = await gone.request("close_viewers", {}, 5000).then(() => true, () => false);
        }
        // What this conversation has shown must not come again when the project is opened.
        if (online && b.ackSeq)
            await gone.request("ack_events", { seq: b.ackSeq }, 2000).catch(() => { });
        await refresh(b, 2000);
        if (bound !== b || steppedDown(b))
            return;
        const s = b.snapshot, count = (state) => s.threads.filter((t) => t.state === state).length;
        const { IndexDb } = await load();
        unbind(true);
        IndexDb.use(projectsRoot, (db) => { if (db.get(b.projectId)?.active_coordinator_pid === process.pid)
            db.unbind(b.projectId); });
        const name = s?.project.name ?? "The project";
        if (!online || !s) {
            notify(ctx, `${name} is closed here. Its supervisor could not be reached, so its panes may still be open.`, "warning");
            return;
        }
        const goes = [count("running") && plural(count("running"), "running thread"), count("queued") && plural(count("queued"), "queued thread"), s.jobs.length && plural(s.jobs.length, "background job")].filter((part) => typeof part === "string");
        const waits = [...new Set(s.decisions.map((d) => d.threadId))];
        notify(ctx, [`${name} is closed here.`, goes.length ? ` ${goes.join(", ")} ${goes.length === 1 && goes[0].startsWith("1 ") ? "goes" : "go"} on without it.` : " Nothing is running.",
            waits.length ? ` ${waits.join(", ")} ${waits.length === 1 ? "waits" : "wait"} for your answer.` : "",
            ` /project open shows what happened${goes.length ? ", and /project stop there ends the work" : ""}.`].join(""));
    }
    /** Runs an action the user agreed to. If the work it would interrupt has changed since, the user is asked again. */
    async function agreeing(ctx, act) {
        for (;;)
            try {
                return await act();
            }
            catch (error) {
                if (error.code !== "NEEDS_CONFIRM")
                    throw error;
                if (!ctx.hasUI)
                    throw error;
                notify(ctx, "The project's work changed while you were asked, so nothing was interrupted. Please check the new list.", "warning");
            }
    }
    /** Restarts the supervisor for an update without waiting for the turns that hold it up. */
    async function restart(ctx) {
        const { readLock } = await load();
        let busy = [];
        const done = await agreeing(ctx, async () => {
            const b = need(), { client } = b, pid = readLock(projectsRoot, b.projectId)?.pid;
            if (!await refresh(b))
                throw new Error("The project supervisor did not answer. Try again in a moment.");
            const s = b.snapshot, work = workOf(s.threads, s.jobs);
            if (!s.restart && !b.legacy) {
                notify(ctx, "No restart is pending: the project's supervisor runs the installed version.");
                return false;
            }
            if (s.restart?.problem && !work.turns.length)
                notify(ctx, "Checking the updated plugin again.");
            busy = work.turns.map((turn) => turn.split("@")[0]);
            if (busy.length) {
                if (!ctx.hasUI)
                    throw new Error(`This would interrupt ${busy.join(", ")}, and there is no screen to ask on.`);
                const lines = busy.map((id) => `Interrupts ${id} · ${s.threads.find((t) => t.id === id)?.title ?? ""}`);
                if (!await ctx.ui.confirm("Restart now?", [...lines, "Background jobs and queued work continue. Run an interrupted thread again with /project retry-task. Choose No to let the turns finish first."].join("\n")))
                    return false;
            }
            // The answer was about this supervisor, not about one that has replaced it meanwhile.
            if (b.disposed || b.client !== client || client.closed)
                throw new Error("The project supervisor has already restarted. Nothing was interrupted.");
            if (!b.legacy) {
                await client.request("restart_now", { agreed: work }, 60_000);
                return true;
            }
            if (!await refresh(b) || b.client !== client || client.closed || readLock(projectsRoot, b.projectId)?.pid !== pid)
                throw new Error("The project supervisor has already restarted. Nothing was interrupted.");
            if (workOf(b.snapshot.threads, []).turns.some((turn) => !work.turns.includes(turn)))
                throw Object.assign(new Error("The project's work changed"), { code: "NEEDS_CONFIRM" });
            if (pid)
                process.kill(pid, "SIGTERM");
            return true;
        });
        if (done)
            notify(ctx, `The project supervisor restarts now.${busy.length ? ` Run again with /project retry-task: ${busy.join(", ")}.` : ""}`);
    }
    /** Ends the project's work and supervisor, and leaves it. Archiving also frees its folder for a new project. */
    async function stop(ctx, archive = false) {
        const b = await ready(), { IndexDb, readLock } = await load();
        let name = "", pid;
        const done = await agreeing(ctx, async () => {
            if (!await refresh(b))
                throw new Error("The project supervisor did not answer, so nothing was stopped. Try again in a moment.");
            const s = b.snapshot, work = workOf(s.threads, s.jobs), some = work.turns.length + work.queued.length + work.jobs.length > 0;
            name = s.project.name;
            // It would start queued threads again later, and it cannot check what was agreed to.
            if (b.legacy && some)
                throw new Error("This project's supervisor is from before the update and cannot stop everything reliably, so nothing was stopped. It is replaced when no thread is working. Use /project restart to replace it now, and then this command again.");
            const titled = (id) => `${id} · ${s.threads.find((t) => t.id === id)?.title ?? ""}`;
            const lines = [
                ...work.turns.map((turn) => `Interrupts ${titled(turn.split("@")[0])}`), ...work.queued.map((id) => `Takes ${titled(id)} out of the queue`),
                ...s.jobs.map((j) => `Stops job ${j.id} · ${j.description} (${j.threadId})`),
                archive ? "Its threads, memory and files are kept, and this folder can start a new project. /project open brings it back."
                    : `${some ? "" : "Nothing is running. "}Threads, messages and files are kept. After /project open, /project retry-task runs a thread again. To leave the work running, use /project close instead.`,
            ];
            if (!ctx.hasUI && some)
                throw new Error("This would end running work, and there is no screen to ask on.");
            if (ctx.hasUI && !await ctx.ui.confirm(`${archive ? "Archive" : "Stop"} ${name}?`, lines.join("\n")))
                return false;
            if (steppedDown(b))
                return false;
            const { client } = b;
            if (!client || client.closed)
                throw new Error("The project supervisor is restarting. Nothing was stopped. Try again in a moment.");
            pid = readLock(projectsRoot, b.projectId)?.pid;
            b.leaving = true;
            try {
                await client.request("shutdown", { stopJobs: true, agreed: work });
            }
            catch (error) {
                b.leaving = false;
                if (client.closed) {
                    b.client = undefined;
                    reconnect(b, 300);
                }
                const { code } = error;
                if (code === "RESTARTING" || code === "DISCONNECTED")
                    throw new Error("The project supervisor is restarting, so the project was not stopped. Try again in a moment.");
                throw error;
            }
            return true;
        });
        if (!done)
            return;
        // It still accepts connections for a moment. Opening the project again must not reach the one that is ending.
        for (let i = 0; pid && i < 200 && readLock(projectsRoot, b.projectId)?.pid === pid; i++)
            await new Promise((resolve) => setTimeout(resolve, 50));
        unbind(true);
        IndexDb.use(projectsRoot, (db) => (archive ? db.archive(b.projectId) : db.unbind(b.projectId)));
        notify(ctx, archive ? `${name} is archived. Use /project init to start a new project, or /project open ${b.projectId} to bring it back.` : `${name} is stopped and closed. /project open brings it back.`);
    }
    function showText(ctx, text) {
        if (ctx.mode === "tui")
            pi.appendEntry(STATUS, { text });
        else
            notify(ctx, text);
    }
    function statusText(b) {
        const s = b.snapshot;
        const lines = [`${s.project.name} · ${s.project.workspaceRoot}`, `Default model: ${s.project.defaultModel ?? "Pi's default model"} (${s.project.defaultThinking})`];
        if (s.restart)
            lines.push(`Update: ${restartText(s)}${s.restart.holding.length ? " /project restart interrupts them." : ""}`);
        else if (b.legacy)
            lines.push("Update: the supervisor is from an earlier version and restarts as soon as no thread is working. /project restart interrupts them.");
        const progress = s.progress?.items ?? [];
        if (progress.length) {
            const marks = { done: "✓", in_progress: "✱", pending: "○" };
            const done = progress.filter((i) => i.status === "done").length;
            lines.push("", `Progress (${done}/${progress.length} done)`, ...progress.map((i) => `  ${marks[i.status]} ${i.text}${i.threadId ? ` · ${i.threadId}` : ""}`));
        }
        if (s.decisions.length)
            lines.push("", "Needs you", ...s.decisions.map((d) => `  ${d.id} · ${d.threadId} · ${d.question.split("\n")[0]}`));
        lines.push("", s.threads.length ? "Threads" : "No threads yet");
        for (const t of s.threads) {
            const done = t.checklist ? ` ${t.checklist.items.filter((i) => i.status === "done").length}/${t.checklist.items.length}` : "";
            lines.push(`  ${t.id} · ${t.title} · ${t.state.replace("_", " ")}${done}${t.worktree && ["ready", "kept"].includes(t.worktree.status) ? ` · ⎇ ${t.worktree.branch}` : ""}${t.liveSubtitle && t.state === "running" ? ` · ${t.liveSubtitle}` : ""}${t.lastError ? ` · ${t.lastError.split("\n")[0].slice(0, 120)}` : ""}`);
        }
        if (s.jobs.length)
            lines.push("", "Background jobs", ...s.jobs.map((j) => `  ${j.id} · ${j.threadId} · ${j.description}`));
        return lines.join("\n");
    }
    async function startTask(args, ctx) {
        await ready();
        let worktree = false, model, left = args;
        for (let flag; (flag = /^--(worktree|model[= ]+(\S+))(?:\s+|$)/.exec(left)); left = left.slice(flag[0].length)) {
            if (flag[1] === "worktree")
                worktree = true;
            else
                model = flag[2];
        }
        checkModel(model, ctx);
        const brief = left || (ctx.hasUI ? (await ctx.ui.input("What should the new thread do?"))?.trim() : "");
        if (!brief)
            return;
        if (worktree)
            await checkWorktree(ctx);
        const { messageId } = await send("record_chat_message", { author: "user", text: brief });
        receipt(await send("start_task", { title: titleFrom(brief), brief, citedMessageIds: [messageId], worktree, model }));
    }
    /** The user's own command, so typing or picking the action is the approval. */
    async function finishWorktree(ctx, threadId, wanted = "") {
        const b = need();
        await refresh(b);
        const t = b.snapshot.threads.find((x) => x.id.replace(/^T0*/, "") === threadId.toUpperCase().replace(/^T0*/, ""));
        if (!t)
            throw new Error(`No thread ${threadId} in this project`);
        const w = t.worktree;
        if (!w || !["ready", "kept"].includes(w.status))
            throw new Error(`${t.id} has no worktree${w ? ` (${w.status})` : ""}.`);
        let action = wanted.toLowerCase();
        if (!action) {
            if (!ctx.hasUI)
                throw new Error(`Usage: /project worktree ${t.id} merge|keep|discard`);
            action = (await ctx.ui.select(`${t.id} · ${t.title} · ${w.branch}`, [...(w.target ? [`Merge into ${w.target}`] : []), "Keep for later", "Discard"]))?.split(" ")[0].toLowerCase() ?? "";
            if (!action)
                return;
        }
        if (!["merge", "keep", "discard"].includes(action))
            throw new Error(`Usage: /project worktree ${t.id} merge|keep|discard`);
        if (action === "discard" && ctx.hasUI && !await ctx.ui.confirm(`Discard ${t.id}'s work?`, `This deletes branch ${w.branch} and its folder ${w.path}.`))
            return;
        const { messageId } = await send("record_chat_message", { author: "user", text: `/project worktree ${t.id} ${action}` });
        await send("finish_worktree", { threadId: t.id, action, userMessageId: messageId, confirmed: true });
    }
    async function worktreeTask(args, ctx) {
        const [id, rest] = splitThread(args);
        await finishWorktree(ctx, id, rest);
    }
    async function messageTask(args, ctx) {
        const [id, rest] = splitThread(args);
        const text = rest || (ctx.hasUI ? (await ctx.ui.input(`Message to ${id.toUpperCase()}`))?.trim() : "");
        if (text)
            await sendTo(ctx, id, text);
    }
    async function stopTask(args, ctx) {
        const [id, rest] = splitThread(args);
        const result = await send("stop_task", { threadId: id, jobs: /--jobs\b/.test(rest) });
        notify(ctx, `Stopping ${result.threadId} · ${result.title}.${result.runningJobs.length ? ` Its jobs keep running: ${result.runningJobs.join(", ")}. Use --jobs to stop them too.` : ""}`);
    }
    async function retryTask(args, ctx) {
        const [id, rest] = splitThread(args);
        const model = /--model[= ]+(\S+)/.exec(rest)?.[1];
        checkModel(model, ctx);
        const result = await send("retry_task", { threadId: id, model });
        notify(ctx, `Retrying ${result.threadId} · ${result.title}${model ? ` with ${model}` : ""}.`);
    }
    async function resolveTask(args, ctx) {
        const [id] = splitThread(args);
        const result = await send("resolve_task", { threadId: id, resolved: true, userInitiated: true });
        if (result.decisionId)
            return finishWorktree(ctx, result.threadId);
        notify(ctx, `${result.threadId} · ${result.title} is resolved.`);
    }
    async function reopenTask(args, ctx) {
        const [id] = splitThread(args);
        const result = await send("resolve_task", { threadId: id, resolved: false, userInitiated: true });
        notify(ctx, `${result.threadId} · ${result.title} is ${result.state}.`);
    }
}
