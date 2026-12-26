import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getAgentDir, getMarkdownTheme, getPackageDir, SessionManager, } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Text, truncateToWidth } from "@earendil-works/pi-tui";
import agyCommands from "#agy-commands";
import { AGY_PROFILES, AGY_SETUP, agySettingsFile, checkAgyBinary, findAgy, forgetAgyPermissions, isAgy, knownAgyModels, listAgyModels, resolveAgy, saveAgy, saveAgyModels, } from "../src/config/agy.js";
import { applyHook, checkHook, checkHookFiles, planHook } from "../src/config/agy-hook.js";
import { ensureProjectDirs, expandHome, isInside, projectPaths, realOrSelf } from "../src/config/paths.js";
import { checkRuntime, hostModulesDir, resolvePiBin } from "../src/config/preflight.js";
import { titleFrom } from "../src/protocol/relay.js";
import { VERSION } from "../src/protocol/wire.js";
import { COORDINATOR_POLICY, HELP, stateSection } from "./policy.js";
import { artifactIds, memorySchema, StringEnum, thinkingLevels, Type } from "./schemas.js";
const RECEIPT = "pi-projects-receipt", REPORT = "pi-projects-report", STATUS = "pi-projects-status", WIDGET = "pi-projects";
const EMOJI = { "+1": "👍", eyes: "👀", check: "✅", heart: "❤️" };
const SECTIONS = ["pi-projects-policy", "project-instructions", "project-memory", "pi-projects-state"];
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
    // node:sqlite must not be touched before the check above.
    const load = async () => ({
        ...(await import("../src/db/index-db.js")), ...(await import("../src/db/store.js")),
        ...(await import("../src/protocol/launch.js")), ...(await import("../src/rex/adapter.js")),
    });
    // The supervisor and viewers start in other folders, so both paths must be absolute before anything uses them.
    const agentDir = path.resolve(getAgentDir());
    const projectsRoot = process.env.PI_PROJECTS_ROOT ? expandHome(process.env.PI_PROJECTS_ROOT, process.cwd()) : path.join(agentDir, "projects");
    // /agy-start and its companions, for a plain Pi session. They register commands only; nothing starts until the user types one.
    agyCommands(pi, async (cwd) => { const { binary, permissions } = resolveAgy(agentDir); await checkHook(permissions, realOrSelf(cwd)); return { binary, permissions }; });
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
        timers = new Set();
        deliveries = new Map();
        resolvedBatch = [];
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
        render() { this.tui?.requestRender(); }
        dispose() {
            this.disposed = true;
            for (const timer of this.timers)
                clearTimeout(timer);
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
        if (!bound.client || bound.client.closed)
            throw new Error("The project supervisor is reconnecting. Try again in a moment.");
        return bound;
    };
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
                    role: "coordinator", projectId: b.projectId, scope: "project", rexBlock: b.rex.available ? process.env.REX_BLOCK : undefined, rexBin,
                    version: VERSION, installed, pid: process.pid, projectTrusted: b.ctx.isProjectTrusted(),
                });
                if (b.disposed) {
                    client.close();
                    return;
                }
                b.client = client;
                const linkedAt = Date.now();
                client.onClose = () => {
                    if (b.disposed)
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
                if (installed && installed !== VERSION && !b.warnedUpdate) {
                    b.warnedUpdate = true;
                    notify(b.ctx, `Pi Projects was updated from ${VERSION} to ${installed} while Pi was running. Quit Pi and start it again to use the new version.`, "warning");
                }
                apply(b, hello.snapshot);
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
    function reconnect(b, delay) {
        b.later(delay, () => {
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
        for (const delivery of snapshot.deliveries)
            b.deliveries.set(delivery.id, delivery);
        b.render();
    }
    async function refresh(b, timeoutMs = 5000) {
        if (b.refreshing) {
            b.refreshAgain = true;
            return b.refreshing;
        }
        b.refreshing = (async () => {
            do {
                b.refreshAgain = false;
                if (!b.client || b.client.closed)
                    return;
                apply(b, await b.client.request("get_snapshot", {}, timeoutMs));
            } while (b.refreshAgain && !b.disposed);
        })().catch(() => { }).finally(() => { b.refreshing = undefined; });
        return b.refreshing;
    }
    async function bind(ctx, projectId) {
        const { IndexDb, RexAdapter } = await load();
        const file = ctx.sessionManager.getSessionFile();
        if (!file) {
            notify(ctx, "This conversation is not saved, so it cannot hold a project. Start Pi without --no-session.", "error");
            return false;
        }
        const holder = IndexDb.use(projectsRoot, (db) => db.leaseHolder(projectId));
        if (holder && !(ctx.hasUI && await ctx.ui.confirm("Take over this project?", `Another Pi session (PID ${holder}) owns this project. Take over coordinator lease?`)))
            return false;
        unbind(false);
        const b = bound = new Binding(projectId, ctx);
        IndexDb.use(projectsRoot, (db) => db.acquire(projectId, file));
        b.rex = await RexAdapter.verify();
        if (b.disposed)
            return false;
        try {
            await link(b);
        }
        catch (error) {
            notify(ctx, error.message, "error");
            reconnect(b, 2000);
        }
        if (b.disposed)
            return false;
        pi.setActiveTools([...new Set([...pi.getActiveTools(), ...TOOL_NAMES])]);
        if (ctx.mode === "tui")
            ctx.ui.setWidget(WIDGET, (tui, theme) => {
                b.tui = tui;
                return { invalidate() { }, render: (width) => [truncateToWidth(theme.fg("dim", statusLine(b)), width)] };
            });
        if (!b.rex.available)
            notify(ctx, b.rex.problem ?? "Rex is not available.", "warning");
        else
            b.client?.request("open_rex_view", { scope: "overview", focus: false }, 30_000).catch((error) => notify(ctx, `The Overview pane did not open: ${error.message}`, "warning"));
        return true;
    }
    function unbind(deactivate) {
        const b = bound;
        bound = undefined;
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
        return parts.join(" · ");
    }
    // Events from the supervisor -----------------------------------------------------------------------------------------------------------
    function report(kind, event, title, body, trigger, decisionId) {
        const label = { update: "", decision: " needs the user's answer", failed: " failed", interrupted: " was interrupted", resolved: " is resolved", reply: "" }[kind];
        pi.sendMessage({ customType: REPORT, content: `[${event.threadId} · ${title}]${label}${decisionId ? ` (${decisionId})` : ""}\n${body}`, display: true, details: { threadId: event.threadId, title, kind, decisionId } }, trigger ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false });
    }
    function handle(b, event) {
        if (b.disposed)
            return;
        const p = event.payload;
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
            case "thread_state_changed":
                if (p.state === "failed")
                    report("failed", event, p.title, p.error ?? "Unknown error", true);
                if (p.state === "interrupted")
                    report("interrupted", event, p.title, `${p.error ?? "The run stopped."} The user can resume it with /retry ${event.threadId}.`, false);
                break;
            case "thread_resolved":
                if (p.by === "worker") {
                    b.resolvedBatch.push(event);
                    if (b.resolvedBatch.length === 1)
                        b.later(1500, () => {
                            const batch = b.resolvedBatch.splice(0);
                            // Several results landing together are worth one combined comment; a single one speaks for itself.
                            batch.forEach((e, i) => report("resolved", e, e.payload.title, e.payload.summary ?? "Done.", batch.length > 1 && i === batch.length - 1));
                        });
                }
                break;
            case "worktree_finished":
                report(p.resolved ? "resolved" : "update", event, p.title, p.summary, false);
                break;
            case "peer_message":
                pi.appendEntry(RECEIPT, { kind: "peer", threadId: p.to, title: p.toTitle, text: `${p.from} → ${p.to} · ${p.summary}` });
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
        pi.appendEntry(RECEIPT, { kind: "delivery", deliveryId: result.deliveryId, messageId: result.citedMessageIds?.at(-1), threadId: result.threadId, title: result.title, status: "queued" });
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
            return [truncateToWidth(theme.fg(status === "failed" ? "error" : "dim", `  ↳ ${d.messageId ?? ""} → ${d.threadId} · ${d.title} · ${status}${reactions ? ` ${reactions}` : ""}`), width)];
        },
    }));
    pi.registerEntryRenderer(STATUS, (entry) => new Text(entry.data?.text ?? "", 1, 1));
    pi.registerMessageRenderer(REPORT, (message, { outputPad }, theme) => {
        const d = message.details;
        const content = typeof message.content === "string" ? message.content : "";
        if (!d)
            return undefined;
        const color = d.kind === "failed" ? "error" : d.kind === "decision" || d.kind === "interrupted" ? "warning" : d.kind === "resolved" ? "success" : "accent";
        const suffix = { update: "", decision: "  needs you", failed: "  failed", interrupted: "  interrupted", resolved: "  resolved", reply: "  reply" }[d.kind];
        const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
        const inner = new Container();
        inner.addChild(new Text(theme.fg(color, theme.bold(`↩ ${d.threadId} · ${d.title}${suffix}`)), 0, 0));
        inner.addChild(new Markdown(content.slice(content.indexOf("\n") + 1), 0, 0, getMarkdownTheme()));
        box.addChild(inner);
        return box;
    });
    // Session lifecycle ------------------------------------------------------------------------------------------------------------------------
    pi.on("session_start", async (_event, ctx) => {
        unbind(true);
        const file = ctx.sessionManager.getSessionFile();
        if (!file || !existsSync(path.join(projectsRoot, "index.sqlite")))
            return;
        const { IndexDb } = await load();
        const row = IndexDb.use(projectsRoot, (db) => db.bySession(file));
        if (!row || !await bind(ctx, row.project_id))
            return;
        // Conversations from before Pi moved to the project's folder. Only a command may move Pi.
        if (realOrSelf(ctx.cwd) !== row.workspace_root)
            notify(ctx, `Pi is in ${ctx.cwd}, but ${row.name} works in ${row.workspace_root}. Use /project open ${row.project_id} to move there.`, "warning");
    });
    pi.on("session_shutdown", async () => {
        const b = bound;
        if (!b)
            return;
        unbind(false);
        const { IndexDb } = await load();
        IndexDb.use(projectsRoot, (db) => db.release(b.projectId));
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
        try {
            if (!b.client)
                throw new Error("offline");
            const { messageId, previousCoordinatorId } = await b.client.request("record_chat_message", { author: "user", text: event.text, images: event.images }, 2000);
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
        if (!bound?.client || event.message.role !== "assistant")
            return;
        const text = event.message.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
        if (text)
            await bound.client.request("record_chat_message", { author: "coordinator", text }, 2000).catch(() => { });
    });
    pi.on("before_agent_start", async (event) => {
        const sections = event.systemPromptOptions.sections;
        const b = bound;
        if (!b) {
            for (const name of SECTIONS)
                delete sections[name];
            return;
        }
        await Promise.race([refresh(b, 1500), new Promise((resolve) => setTimeout(resolve, 1500))]);
        const { readFileSync } = await import("node:fs");
        const paths = projectPaths(projectsRoot, b.projectId);
        const file = (name, target, prefix = "") => {
            let text = "";
            try {
                text = readFileSync(target, "utf8").trim();
            }
            catch { }
            if (text)
                sections[name] = prefix + text;
            else
                delete sections[name];
        };
        sections["pi-projects-policy"] = COORDINATOR_POLICY;
        file("project-instructions", paths.instructions);
        file("project-memory", paths.memoryIndex, `Notes are in ${paths.memory}. Read one when its title is relevant.\n`);
        if (b.snapshot)
            sections["pi-projects-state"] = stateSection(b.snapshot, knownAgyModels(agentDir));
    });
    // Coordinator tools ------------------------------------------------------------------------------------------------------------------------------
    const TOOL_NAMES = [];
    const tool = (name, label, op, description, parameters, say, prepare) => {
        TOOL_NAMES.push(name);
        pi.registerTool({
            name, label, description, parameters, defaultActive: false,
            // These can stop to ask the user. Whatever the model called next must wait for the answer.
            ...(["answer_decision", "start_task", "finish_worktree"].includes(name) ? { executionMode: "sequential" } : {}), promptSnippet: description.split(". ")[0],
            async execute(_id, params, _signal, _update, ctx) {
                const { client } = need();
                let result;
                try {
                    const body = { ...(prepare ? await prepare(params, ctx) : params) };
                    // Only the dialog below may set this, never the model.
                    delete body.confirmed;
                    result = await client.request(op, body).catch(async (error) => {
                        if (error.code !== "NEEDS_CONFIRM")
                            throw error;
                        if (op === "start_task" && body.scratch === true) {
                            const { cwd, identity } = error.data;
                            const prompt = `Use this scratch folder for one thread?\n\n${cwd}\n\nThe worker can change files here. This won’t link the folder to the project or grant Pi project trust.`;
                            if (!ctx.hasUI || !await askFirst(ctx, prompt, "No", "Yes") || _signal?.aborted)
                                throw new Error("Scratch folder not approved. No thread started. Do not retry without a new user request.");
                            return client.request(op, { ...body, confirmed: identity });
                        }
                        const { title, question, words } = error.data;
                        if (!ctx.hasUI)
                            throw new Error("Only the user can confirm this, and there is no screen to ask on. The question is still open.");
                        if (!await askFirst(ctx, `${title}\n\n${question}\n\nYou wrote: "${words.length > 500 ? `${words.slice(0, 500)}…` : words}"`, "No, leave it open", "Yes"))
                            throw new Error("The user did not confirm this. Nothing was done, and the question is still open.");
                        return client.request(op, { ...body, confirmed: true });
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
    function checkModel(model, ctx) {
        if (!model)
            return;
        if (isAgy(model)) {
            const running = bound?.snapshot?.version;
            if (running && running !== VERSION)
                throw new Error(`The project's supervisor still runs version ${running}. It restarts by itself when no thread is working; start the AGY thread after that.`);
            // The session makes the final check. This catches a wrong ID early, and only when the user has listed the models.
            const { models } = knownAgyModels(agentDir);
            if (models.length && !models.includes(model.slice(4)))
                throw new Error(`${model} is not in the AGY models the user listed: ${models.map((id) => `agy/${id}`).join(", ")}. If it is new, the user can run /project agy models.`);
            return;
        }
        const slash = model.indexOf("/");
        const provider = model.slice(0, slash), id = model.slice(slash + 1);
        const known = ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable();
        if (slash > 0 && known.some((m) => m.provider === provider && m.id === id))
            return;
        const near = known.filter((m) => `${m.provider}/${m.id}`.includes(id.split(/[-.]/)[0] || provider)).slice(0, 8).map((m) => `${m.provider}/${m.id}`);
        throw new Error(`Model ${model} is not available.${near.length ? ` Similar: ${near.join(", ")}` : ""}`);
    }
    /** For questions the user did not just ask for: they may be typing, so a stray Enter has to mean no. */
    const askFirst = async (ctx, text, no, yes) => (await ctx.ui.select(text, [no, yes])) === yes;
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
        model: Type.Optional(Type.String({ description: "Optional provider/modelId override, or agy/<modelId> to run the thread on AGY, with an ID from pi-projects-state" })),
        artifactIds, dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Thread IDs that must resolve first" })),
        worktree: Type.Optional(Type.Boolean({ description: "Work on a separate branch in its own copy of the files. Only when the user asks for it" })),
    }), (r) => `Started ${r.threadId} · ${r.title}${r.waitingFor.length ? `, waiting for ${r.waitingFor.join(", ")}` : ""}${r.worktree ? ", in its own worktree" : ""}.${r.noEffort ? " AGY has no separate effort setting, so thinkingLevel was ignored." : ""}`, async (params, ctx) => {
        checkModel(params.model, ctx);
        if (params.worktree && params.scratch)
            throw new Error("Choose scratch or worktree, not both.");
        if (params.worktree)
            await checkWorktree(ctx, params.cwd);
        return params;
    });
    tool("route_message", "Route", "route_message", "Forward the user's messages, word for word, to an existing thread.", Type.Object({
        threadId: Type.String(), citedMessageIds: Type.Array(Type.String(), { minItems: 1 }),
        coordinatorNote: Type.Optional(Type.String({ maxLength: 1000 })), delivery: StringEnum(["steer", "followUp"]),
        reason: Type.String({ maxLength: 120 }), artifactIds,
    }), (r) => (r.duplicate ? r.note : `Sent to ${r.threadId} · ${r.title}.`));
    tool("set_thread_model", "Model", "set_thread_model", "Change the model or effort of an existing thread, when the user asks for it.", Type.Object({
        threadId: Type.String(), userMessageId: Type.String({ description: "The user message that asks for the change" }),
        model: Type.Optional(Type.String({ description: 'provider/modelId, agy/<modelId>, or "default" for the project default' })),
        thinkingLevel: Type.Optional(StringEnum(thinkingLevels)),
        retry: Type.Optional(Type.Boolean({ description: "Also run a failed, interrupted or stopped thread again" })),
    }), (r) => `${r.threadId} · ${r.title} uses ${r.model} (${r.thinkingLevel}) ${r.applies}.`, (params, ctx) => { if (params.model !== "default")
        checkModel(params.model, ctx); return params; });
    tool("answer_decision", "Answer", "answer_decision", "Record what the user's reply decided for one pending question and deliver it to the worker.", Type.Object({
        decisionId: Type.String(), userMessageId: Type.String({ description: "The user message that contains the answer" }),
        outcome: StringEnum(["approved", "declined", "answered", "dismissed"]),
        answer: Type.String({ maxLength: 1000, description: "What the user decided. For AGY permission only: approved/allow_once, declined/reject_once or dismissed/dismissed." }),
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
    // Commands ------------------------------------------------------------------------------------------------------------------------------------------
    async function reopen(ctx, op, body) {
        const { client } = need();
        try {
            return await client.request(op, body);
        }
        catch (error) {
            if (error.code !== "TARGET_RESOLVED" || !ctx.hasUI)
                throw error;
            if (!await ctx.ui.confirm(`Reopen ${String(body.threadId).toUpperCase()}?`, error.message))
                return undefined;
            return client.request(op, { ...body, reopen: true });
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
    // A fully typed word offers nothing, or Enter would accept the suggestion instead of running the command.
    const threadCompletions = (prefix) => {
        const items = (bound?.snapshot?.threads ?? []).filter((t) => t.id.toLowerCase().startsWith(prefix.toLowerCase()) && t.id.toLowerCase() !== prefix.toLowerCase()).map((t) => ({ value: `${t.id} `, label: `${t.id} · ${t.title}` }));
        return items.length ? items : null;
    };
    const splitThread = (args) => {
        const match = /^(t\d+)\b\s*([\s\S]*)$/i.exec(args);
        if (!match)
            throw new Error("Name a thread first, for example T12.");
        return [match[1], match[2].trim()];
    };
    const SUB = ["init", "open", "list", "overview", "add", "goal", "workers", "status", "close", "archive", "agy", "agy setup", "agy models", "agy default", "agy remove", "help"];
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
                await need().client.request("set_project", { goal: rest });
                notify(ctx, "Goal saved.");
                return;
            case "workers":
                await need().client.request("set_project", { maxConcurrentWorkers: Number(rest) });
                notify(ctx, `Up to ${Number(rest)} threads will run at once.`);
                return;
            case "agy": return agy(rest, ctx);
            case "close": return close(ctx);
            case "archive": return close(ctx, true);
            default: throw new Error(`Unknown command: /project ${sub}. Try /project help.`);
        }
    }, (prefix) => { const items = SUB.filter((s) => s.startsWith(prefix) && s !== prefix).map((s) => ({ value: `${s} `, label: s })); return items.length ? items : null; });
    // AGY setup. These run only when the user types them. The choice is saved for the user, never for a folder.
    let listing = false;
    async function agy(args, ctx) {
        const [, sub = "", rest = ""] = /^(\S*)\s*([\s\S]*)$/.exec(args);
        switch (sub) {
            case "":
                showText(ctx, agyText());
                return;
            case "setup": return agySetup(rest.trim().replace(/^(["'])(.*)\1$/, "$2"), ctx);
            case "models": return agyModels(ctx);
            case "remove": return agyRemove(ctx);
            case "default": return agyDefault(rest.trim(), ctx);
            default: throw new Error("Usage: /project agy [setup [path] | models | default [modelId|off] | remove]");
        }
    }
    function agyText() {
        const { problem, setup, models, at } = knownAgyModels(agentDir);
        if (!setup)
            return `AGY\n  ${problem}`;
        const fallback = bound?.snapshot?.project.defaultModel, { label, text } = AGY_PROFILES[setup.permissions];
        let hook = "";
        try {
            checkHookFiles();
        }
        catch (error) {
            hook = `\n  Cannot start: ${error.message}`;
        }
        return ["AGY", `  Program: ${setup.binary}${setup.source === "environment" ? " (from PI_PROJECTS_AGY_BIN)" : ""}`, `  Permissions: ${label}. ${text}${hook}`,
            ...(models.length ? [`  Models, listed ${new Date(at).toLocaleString()}:`, ...models.map((id) => `    agy/${id}`)] : ["  Models: not listed yet. Use /project agy models."]),
            ...(fallback ? [`  This project's default model: ${fallback}`] : []),
            "", "Start a thread with /newtask --agy <brief>, or ask for AGY in chat."].join("\n");
    }
    async function agySetup(typed, ctx) {
        if (!ctx.hasUI)
            throw new Error("The AGY setup needs your confirmation, and there is no screen to ask on.");
        const chosen = typed ? expandHome(typed, ctx.cwd) : findAgy();
        if (!chosen)
            throw new Error(`No agy program was found. Install it yourself, then use ${AGY_SETUP} <path>.`);
        const binary = checkAgyBinary(chosen);
        const inside = isInside(binary, realOrSelf(ctx.cwd)) ? "\n\nCareful: this file is inside the folder you are working in, so a project could have put it there." : "";
        const unchanged = () => notify(ctx, "The AGY setup was not changed.");
        if (!await askFirst(ctx, `Use this AGY program?\n\n${binary}${inside}\n\nProjects starts it for AGY threads and when you list its models. It runs as you, with your AGY sign-in. Next you choose when it must ask you. Projects cannot check where the file came from.`, "No", "Yes"))
            return unchanged();
        const profiles = Object.entries(AGY_PROFILES);
        const picked = await ctx.ui.select(`When must AGY ask you?\n\n${profiles.map(([, p]) => `${p.label}: ${p.text}`).join("\n\n")}\n\nReading files in the folder is not asked about. If AGY reports an action that it had to ask about and did not, Projects ends its session and tells you. That is after the fact and does not undo it. AGY runs as you, without a sandbox.`, ["Cancel", ...profiles.map(([, p]) => p.label)]);
        const permissions = profiles.find(([, p]) => p.label === picked)?.[0];
        if (!permissions)
            return unchanged();
        const change = planHook();
        if (change) {
            if (!await askFirst(ctx, `Add this to AGY's own hooks file?\n\n${change.file}${change.before === null ? " (new file)" : ""}\n\n${change.text}\n\nBoth settings need it. AGY runs it before each action, and it makes AGY ask you. In agy sessions that Projects did not start, it does nothing. ${change.rewrites ? "An older Projects entry is replaced. Your other hooks stay, but the file is formatted again." : "The rest of the file stays as it is."} /project agy remove takes it out again.`, "No", "Yes"))
                return unchanged();
            applyHook(change);
        }
        saveAgy(agentDir, binary, permissions);
        const override = ["PI_PROJECTS_AGY_BIN", "PI_PROJECTS_AGY_PERMISSIONS"].filter((name) => process.env[name] !== undefined).map((name) => ` ${name} is set and is used instead.`).join("");
        notify(ctx, `AGY is set up: ${binary}. ${AGY_PROFILES[permissions].label}. Saved in ${agySettingsFile(agentDir)}.${override} Next, use /project agy models to list its models.`);
    }
    async function agyRemove(ctx) {
        if (!ctx.hasUI)
            throw new Error("This needs your confirmation, and there is no screen to ask on.");
        const change = planHook(true);
        const file = change && (change.after === null ? `This file, which holds nothing else, is deleted:\n\n${change.file}` : `This is taken out of ${change.file}:\n\n${change.text}\n\n${change.rewrites ? "Your other hooks stay, but the file is formatted again." : "The rest of the file stays as it is."}`);
        if (!await askFirst(ctx, `Remove the AGY permission setup?\n\n${file ?? "AGY's hooks file has no Projects entry."}\n\nProjects also forgets when AGY must ask, so AGY threads cannot start until you use ${AGY_SETUP} again.`, "No", "Yes")) {
            notify(ctx, "The AGY setup was not changed.");
            return;
        }
        forgetAgyPermissions(agentDir); // First, so AGY cannot start without the hook.
        if (change)
            applyHook(change);
        notify(ctx, "The AGY permission setup was removed.");
    }
    async function agyModels(ctx) {
        if (listing)
            throw new Error("The AGY models are already being listed.");
        const setup = resolveAgy(agentDir);
        listing = true;
        let found;
        notify(ctx, "Starting AGY briefly to list its models. No prompt is sent.");
        try {
            found = await listAgyModels(setup);
        }
        catch (error) {
            throw new Error(`AGY did not list its models: ${error.message}. Check that agy works and is signed in by running it in a terminal.`);
        }
        finally {
            listing = false;
        }
        const models = saveAgyModels(agentDir, setup.binary, found);
        if (!models.length)
            throw new Error("AGY started, but it offered no models that Projects can use.");
        showText(ctx, agyText());
    }
    /** Lets the user pick one of the listed models. */
    async function pickAgy(ctx, title, more = []) {
        const { problem, models } = knownAgyModels(agentDir);
        if (problem)
            throw new Error(problem);
        if (!models.length)
            throw new Error("The AGY models are not listed yet. Use /project agy models first.");
        if (!ctx.hasUI)
            throw new Error("Name the model, for example --model agy/<id>. /project agy shows them.");
        return ctx.ui.select(title, [...models.map((id) => `agy/${id}`), ...more]);
    }
    async function agyDefault(typed, ctx) {
        const { client, snapshot } = need();
        const off = "Go back to the Pi model";
        const chosen = typed || await pickAgy(ctx, "Which model should new threads use, unless you ask for another?", isAgy(snapshot?.project.defaultModel) ? [off] : []);
        if (!chosen)
            return;
        const model = chosen === "off" || chosen === off ? null : isAgy(chosen) ? chosen : `agy/${chosen}`;
        if (model) {
            resolveAgy(agentDir);
            checkModel(model, ctx);
        }
        const { defaultModel } = await client.request("set_project", { defaultModel: model });
        notify(ctx, `New threads use ${defaultModel ?? "Pi's default model"}. Existing threads keep their model.`);
    }
    /** Asks which project to open. Needed when a folder has none, or has several from before "one project per folder". */
    async function pick(ctx, title, rows) {
        if (!ctx.hasUI)
            throw new Error(`${title} Use /project open <id>: ${rows.map((p) => `${p.name} (${p.project_id})`).join(", ")}`);
        const labels = rows.map((p) => `${p.name} · ${p.workspace_root} · ${p.project_id}${p.archived_at ? " · archived" : ""}`);
        const picked = await ctx.ui.select(title, labels);
        return picked ? rows[labels.indexOf(picked)] : undefined;
    }
    const SEVERAL = "This folder has several projects from an earlier version. Open which one? To keep only one, open each of the others and use /project archive.";
    async function init(name, ctx) {
        if (bound)
            throw new Error(`This conversation already holds ${bound.snapshot?.project.name ?? "a project"}. Use /project close first, or /new.`);
        if (!resolvePiBin(agentDir))
            throw new Error("The pi command was not found, so workers cannot start. Set PI_BIN to its path.");
        const { IndexDb, Store } = await load();
        const root = realOrSelf(ctx.cwd);
        const openExisting = async (row) => {
            notify(ctx, `This folder already has a project, ${row.name}, so that one opens. To start fresh, use /project archive and then /project init.`);
            await finishOpen(ctx, row);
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
            store.createProject({ name: title, workspaceRoot: root, sessionFile: file, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null, thinking: "medium" });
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
        await finishOpen(ctx, rows.find((p) => p.project_id === id));
        const near = rows.filter((p) => !p.archived_at && p.project_id !== id && (isInside(root, p.workspace_root) || isInside(p.workspace_root, root)));
        if (near.length)
            notify(ctx, `This folder overlaps with ${near.slice(0, 3).map((p) => `${p.name} (${p.workspace_root})`).join(", ")}${near.length > 3 ? ` and ${near.length - 3} more` : ""}. Threads in both can change the same files.`, "warning");
    }
    async function finishOpen(ctx, row) {
        const { IndexDb } = await load();
        const elsewhere = row.workspace_root !== realOrSelf(ctx.cwd);
        if (elsewhere) { // Check what can be checked before anything changes.
            if (!existsSync(row.workspace_root))
                throw new Error(`${row.name} works in ${row.workspace_root}, which does not exist now.`);
            if (!ctx.isIdle())
                throw new Error("Pi is still answering. Open the project when it is done, or press Esc first.");
            if (!ctx.sessionManager.getSessionFile())
                throw new Error("This conversation is not saved, so it cannot hold a project. Start Pi without --no-session.");
        }
        if (row.archived_at) {
            const taken = IndexDb.use(projectsRoot, (db) => db.restore(row.project_id));
            if (taken)
                throw new Error(`${row.name} is archived, and its folder now has another project, ${taken.name} (${taken.project_id}). Open that one and use /project archive first.`);
        }
        // The pane beside this chat shows one project. The old project's work goes on without it.
        if (bound && bound.projectId !== row.project_id)
            await bound.client?.request("close_overview", {}, 2000).catch(() => { });
        if (elsewhere)
            return moveTo(ctx, row);
        if (bound) {
            const old = bound.projectId;
            unbind(false);
            IndexDb.use(projectsRoot, (db) => db.release(old));
        }
        if (await bind(ctx, row.project_id))
            announce(ctx, row, !!bound?.client);
    }
    function announce(ctx, row, running, moved = "") {
        if (!running)
            notify(ctx, `Project ${row.name} is saved, but its supervisor is not running yet. Pi keeps trying in the background.${moved}`, "warning");
        else
            notify(ctx, `Project ${row.name} is ${row.archived_at ? "back from the archive and " : ""}open.${moved} Say what you want done, or type /project help.`);
    }
    /**
     * Opens a project of another folder by moving Pi there. Pi ties a conversation to one folder, so this switches to the
     * project's last conversation, or to a new one. Pi then reloads its tools, settings and instructions for that folder.
     */
    async function moveTo(ctx, row) {
        const { IndexDb, readLock } = await load();
        const id = row.project_id, root = row.workspace_root;
        const { holder, last } = IndexDb.use(projectsRoot, (db) => ({ holder: db.leaseHolder(id), last: db.get(id).coordinator_session_file }));
        if (holder && !(ctx.hasUI && await ctx.ui.confirm("Take over this project?", `Another Pi session (PID ${holder}) owns this project. Take over coordinator lease?`)))
            return;
        let file;
        // Another Pi may still be writing to the conversation it is taken over from.
        if (last && !holder && existsSync(last))
            try {
                if (realOrSelf(SessionManager.open(last).getCwd()) === root)
                    file = last;
            }
            catch { }
        const resumed = !!file;
        if (!file) {
            const fresh = SessionManager.create(root, ctx.sessionManager.getCustomSessionDir?.());
            file = fresh.getSessionFile();
            mkdirSync(path.dirname(file), { recursive: true });
            // Pi reads the folder from the first line of the file, and would not write that line until the first answer.
            writeFileSync(file, `${JSON.stringify(fresh.getHeader())}\n`, { mode: 0o600, flag: "wx" });
        }
        // The new conversation's session_start finds its project through this entry.
        IndexDb.use(projectsRoot, (db) => db.acquire(id, file));
        const undo = () => {
            IndexDb.use(projectsRoot, (db) => { if (last)
                db.acquire(id, last);
            else
                db.unbind(id); db.release(id); });
            if (!resumed)
                rmSync(file, { force: true });
        };
        let next;
        try {
            // From here on this extension instance is replaced, so the callback uses only plain values and its own ctx.
            const { cancelled } = await ctx.switchSession(file, { withSession: async (now) => { next = now; } });
            if (cancelled)
                return undo();
        }
        catch (error) {
            if (!next)
                undo();
            throw error;
        }
        // Said last, because Pi's own "Resumed session" line replaces whatever was there.
        if (next)
            announce(next, row, !!readLock(projectsRoot, id), ` Pi moved to ${root}${resumed ? " and is back in the project's conversation" : ""}.`);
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
        await finishOpen(ctx, project);
    }
    /** Stops the project's workers and leaves it. Archiving also frees its folder for a new project. */
    async function close(ctx, archive = false) {
        const b = need();
        await refresh(b);
        const s = b.snapshot;
        const active = s.threads.filter((t) => t.state === "running" || (t.state === "waiting_user" && t.runStartedAt));
        const lines = [
            ...active.map((t) => `Interrupts ${t.id} · ${t.title}`), ...s.jobs.map((j) => `Stops job ${j.id} · ${j.description} (${j.threadId})`),
            archive ? "Its threads, memory and files are kept, and this folder can start a new project. /project open brings it back." : "Threads and files are kept. Reopen with /project open.",
        ];
        if (ctx.hasUI && !await ctx.ui.confirm(`${archive ? "Archive" : "Close"} ${s.project.name}?`, lines.join("\n")))
            return;
        b.client.onClose = undefined;
        await b.client.request("shutdown", { stopJobs: true });
        const { IndexDb } = await load();
        unbind(true);
        IndexDb.use(projectsRoot, (db) => (archive ? db.archive(b.projectId) : db.unbind(b.projectId)));
        notify(ctx, archive ? `${s.project.name} is archived. Use /project init to start a new project, or /project open ${b.projectId} to bring it back.` : `${s.project.name} is closed.`);
    }
    function showText(ctx, text) {
        if (ctx.mode === "tui")
            pi.appendEntry(STATUS, { text });
        else
            notify(ctx, text);
    }
    function statusText(b) {
        const s = b.snapshot;
        const lines = [`${s.project.name} · ${s.project.workspaceRoot}`];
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
    command("newtask", "Start a new worker thread", async (args, ctx) => {
        const { client } = need();
        let worktree = false, pickModel = false, model, left = args;
        for (let flag; (flag = /^--(worktree|agy|model[= ]+(\S+))(?:\s+|$)/.exec(left)); left = left.slice(flag[0].length)) {
            if (flag[1] === "worktree")
                worktree = true;
            else if (flag[1] === "agy")
                pickModel = true;
            else
                model = flag[2];
        }
        checkModel(model, ctx);
        if (pickModel && !model && !(model = await pickAgy(ctx, "Which AGY model should this thread use?")))
            return;
        if (isAgy(model)) {
            resolveAgy(agentDir);
            checkModel(model, ctx);
        }
        const brief = left || (ctx.hasUI ? (await ctx.ui.input("What should the new thread do?"))?.trim() : "");
        if (!brief)
            return;
        if (worktree)
            await checkWorktree(ctx);
        const { messageId } = await client.request("record_chat_message", { author: "user", text: brief });
        receipt(await client.request("start_task", { title: titleFrom(brief), brief, citedMessageIds: [messageId], worktree, model }));
    });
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
                throw new Error(`Usage: /worktree ${t.id} merge|keep|discard`);
            action = (await ctx.ui.select(`${t.id} · ${t.title} · ${w.branch}`, [...(w.target ? [`Merge into ${w.target}`] : []), "Keep for later", "Discard"]))?.split(" ")[0].toLowerCase() ?? "";
            if (!action)
                return;
        }
        if (!["merge", "keep", "discard"].includes(action))
            throw new Error(`Usage: /worktree ${t.id} merge|keep|discard`);
        if (action === "discard" && ctx.hasUI && !await ctx.ui.confirm(`Discard ${t.id}'s work?`, `This deletes branch ${w.branch} and its folder ${w.path}.`))
            return;
        const { messageId } = await b.client.request("record_chat_message", { author: "user", text: `/worktree ${t.id} ${action}` });
        await b.client.request("finish_worktree", { threadId: t.id, action, userMessageId: messageId, confirmed: true });
    }
    command("worktree", "Merge, keep or discard a thread's worktree", async (args, ctx) => {
        const [id, rest] = splitThread(args);
        await finishWorktree(ctx, id, rest);
    }, threadCompletions);
    command("to", "Send a message straight to a thread", async (args, ctx) => {
        const [id, rest] = splitThread(args);
        const text = rest || (ctx.hasUI ? (await ctx.ui.input(`Message to ${id.toUpperCase()}`))?.trim() : "");
        if (text)
            await sendTo(ctx, id, text);
    }, threadCompletions);
    command("stop-task", "Stop a thread's current run", async (args, ctx) => {
        const [id, rest] = splitThread(args);
        const result = await need().client.request("stop_task", { threadId: id, jobs: /--jobs\b/.test(rest) });
        notify(ctx, `Stopping ${result.threadId} · ${result.title}.${result.runningJobs.length ? ` Its jobs keep running: ${result.runningJobs.join(", ")}. Use --jobs to stop them too.` : ""}`);
    }, threadCompletions);
    command("retry", "Run a thread again", async (args, ctx) => {
        const [id, rest] = splitThread(args);
        const model = /--model[= ]+(\S+)/.exec(rest)?.[1];
        checkModel(model, ctx);
        const result = await need().client.request("retry_task", { threadId: id, model });
        notify(ctx, `Retrying ${result.threadId} · ${result.title}${model ? ` with ${model}` : ""}.`);
    }, threadCompletions);
    command("resolve", "Mark a thread resolved", async (args, ctx) => {
        const [id] = splitThread(args);
        const result = await need().client.request("resolve_task", { threadId: id, resolved: true });
        if (result.decisionId)
            return finishWorktree(ctx, result.threadId);
        notify(ctx, `${result.threadId} · ${result.title} is resolved.`);
    }, threadCompletions);
}
