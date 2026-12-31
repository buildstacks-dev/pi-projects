import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { formatDecisionAnswer, formatDirect, formatPeer, formatRelay, formatTask, } from "../protocol/relay.js";
import { WireError } from "../protocol/wire.js";
import { checkedPath, storeBlob } from "./artifacts.js";
import { allowedRoots, scratchIdentity } from "./core.js";
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const PEER_LIMIT = 6;
export const PEER_WINDOW_MS = 10 * 60_000;
export function text(value, name, max, min = 1) {
    if (typeof value !== "string" || value.trim().length < min)
        throw new WireError("BAD_REQUEST", `${name} is required`);
    if (value.length > max)
        throw new WireError("BAD_REQUEST", `${name} is longer than ${max} characters`);
    return value;
}
/** Like text(), but shortens over-long display text at a word boundary instead of refusing it: finished work
 * should not fail because a summary or title ran long. The schema accepts more than this, so the wire is lenient. */
export function shortened(value, name, max) {
    const s = text(value, name, 4000);
    if (s.length <= max)
        return s;
    const cut = s.slice(0, max - 1);
    const space = cut.lastIndexOf(" ");
    return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
function strings(value, name) {
    if (value === undefined || value === null)
        return [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
        throw new WireError("BAD_REQUEST", `${name} must be a list of strings`);
    return [...new Set(value)];
}
const YES = [
    "y", "yes", "yes please", "yep", "yeah", "ok", "okay", "sure",
    "approve", "approved", "approve it", "approve this", "i approve", "i approve it", "please approve",
    "allow", "allow it", "allow this", "please allow", "agree", "agreed", "i agree",
    "go ahead", "do it", "ok to approve", "okay to approve", "ok to approve here", "okay to approve here",
];
const YES_WORDS = new Set(YES);
const APPROVAL_PREFIXES = [
    "yes please ", "yes to ", "yes ", "yeah ", "yep ", "ok ", "okay ", "sure ", "agree to ", "agree ", "agreed ", "i agree ",
    "i approve ", "approve ", "allow ", "please ",
];
function normalizeText(value) {
    return String(value).toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ").trim().replace(/[\s.!;:]+$/, "");
}
/** The original strict normalization, kept for exact non-approval matching. */
function legacyText(value) {
    return String(value).toLowerCase().replace(/\s+/g, " ").trim().replace(/[\s.!]+$/, "");
}
/** Exact wordings the user might use, including one approval word before another ("yes, allow once") or a trailing please. */
function wordingVariants(words) {
    const variants = new Set([normalizeText(words)]);
    const queue = [...variants];
    while (queue.length) {
        const current = queue.shift();
        const next = [];
        for (const prefix of APPROVAL_PREFIXES)
            if (current.startsWith(prefix))
                next.push(current.slice(prefix.length).trim().replace(/[\s.!;:]+$/, ""));
        if (current.endsWith(" please"))
            next.push(current.slice(0, -7).trim());
        for (const value of next)
            if (value && !variants.has(value)) {
                variants.add(value);
                queue.push(value);
            }
    }
    return [...variants];
}
function isPlainApproval(words) {
    return wordingVariants(words).some((variant) => YES_WORDS.has(variant));
}
function normalizeId(value) {
    return value.toLowerCase().replace(/^([a-z]+)0*/, "$1");
}
function baseScope(base) {
    if (!base)
        return "none";
    if (/^(?:allow|approve|proceed|continue|yes|ok|okay)(?: (?:it|this))?$/.test(base))
        return "generic";
    if (/^(?:allow|approve|proceed|continue|yes|reject|deny|refuse|block)(?: it)? (?:once|one time|just once|just this time|this time|only once|once only)$/.test(base))
        return "once";
    if (/^(?:allow|approve|proceed)(?: it)? (?:for )?(?:this |the )?(?:session|conversation)$/.test(base)
        || /^(?:allow|approve|proceed)(?: it)? temporarily$/.test(base))
        return "session";
    if (/^(?:allow|approve|proceed)(?: it)? (?:always|forever|permanently|every time|from now on)$/.test(base)
        || /^(?:always )?(?:allow|approve)$/.test(base))
        return "always";
    return "broad";
}
function parseBracket(b) {
    const hasAllow = /\b(allow|approve|yes)\b/.test(b);
    const hasReject = /\b(deny|block|reject|refuse|no)\b/.test(b);
    if (hasAllow && hasReject)
        return { conflict: true };
    if (/^(?:allow|approve|yes) (?:once|one time)$/.test(b))
        return { scope: "once" };
    if (/^(?:allow|approve|yes) (?:for )?(?:this |the )?(?:session|conversation)$/.test(b))
        return { scope: "session" };
    if (/^(?:allow|approve|yes) (?:always|forever|permanent(?:ly)?)$/.test(b))
        return { scope: "always" };
    if (/^(?:reject|deny|refuse|block|no)(?: (?:once|always))?$/.test(b))
        return {};
    if (hasAllow)
        return { scope: "broad", remainder: b.replace(/^(?:allow|approve|yes)\s*/, "").trim() };
    if (hasReject)
        return { scope: "broad", remainder: b.replace(/^(?:deny|block|reject|refuse|no)\s*/, "").trim() };
    return { scope: "broad" };
}
/** Positive recognition of simple allow labels, known one-off/session/always forms, and explicit tags. */
function labelInfo(label) {
    const raw = String(label);
    const brackets = [...raw.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1].toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim());
    const scopes = new Set();
    const remainders = new Set();
    let conflict = false;
    for (const b of brackets) {
        const parsed = parseBracket(b);
        if (parsed.conflict)
            conflict = true;
        if (parsed.scope)
            scopes.add(parsed.scope);
        if (parsed.remainder)
            remainders.add(parsed.remainder);
    }
    const base = normalizeText(raw.replace(/\[[^\]]*\]/g, " ")).replace(/^[\W\d_]+/, "").trim();
    const baseKind = baseScope(base);
    if (baseKind !== "none" && baseKind !== "generic")
        scopes.add(baseKind);
    if (baseKind === "generic" && (!brackets.length || scopes.size === 0))
        scopes.add("generic");
    if (scopes.size > 1)
        conflict = true;
    const choice = permissionChoice(label);
    if (choice === "conflict")
        conflict = true;
    const scope = conflict ? "conflict" : ([...scopes][0] ?? "broad");
    const phrases = new Set();
    const aliases = new Set();
    const full = normalizeText(raw);
    const bareFull = full.replace(/^[\W\d_]+/, "").trim();
    phrases.add(full);
    phrases.add(bareFull);
    if (!conflict) {
        const simple = baseKind === "generic";
        if (base && (!simple || scope === "generic" || scope === "once"))
            phrases.add(base);
        if (base && scope === "once") {
            if (!base.includes("once"))
                phrases.add(`${base} once`);
            aliases.add("once");
            aliases.add("this time");
            aliases.add("just this time");
        }
        else if (base && scope === "session") {
            if (baseKind !== "session") {
                phrases.add(`${base} session`);
                phrases.add(`${base} for this session`);
            }
            aliases.add("session");
            aliases.add("for this session");
        }
        else if (base && scope === "always") {
            if (baseKind !== "always")
                phrases.add(`${base} always`);
            aliases.add("always");
            aliases.add("forever");
        }
        else if (base && scope === "broad") {
            for (const r of remainders) {
                phrases.add(`${base} ${r}`);
                aliases.add(r);
            }
            const rem = base.replace(/^(?:allow|approve|proceed|continue|yes)(?: it)?\s*/, "").trim();
            if (rem && rem !== base) {
                aliases.add(rem);
                aliases.add(rem.replace(/^(?:for|to) /, "").trim());
            }
        }
    }
    return { label, choice, scope, phrases: [...phrases].filter(Boolean), aliases: [...aliases].filter(Boolean) };
}
/** Plain approval only ever maps to a clearly one-off option, or a simple unqualified Allow/Approve. */
function safeAllow(options) {
    const allow = options.filter((o) => o.choice === "allow" && (o.scope === "once" || o.scope === "generic"));
    return allow.find((o) => o.scope === "once") ?? allow.find((o) => o.scope === "generic");
}
function pickNamedOption(options, variants) {
    const hit = (list) => list.some((phrase) => variants.includes(phrase));
    if (options.some((o) => (o.choice === "conflict" || o.scope === "conflict") && hit(o.phrases)))
        return { conflict: true };
    const explicit = options.filter((o) => hit(o.phrases));
    if (explicit.length === 1)
        return { candidate: explicit[0] };
    if (explicit.length > 1)
        return { ambiguous: true };
    const alias = options.filter((o) => hit(o.aliases));
    if (alias.length === 1)
        return { candidate: alias[0] };
    if (alias.length > 1)
        return { ambiguous: true };
    return {};
}
function optionLabels(decision) {
    if (!decision.options_json)
        return [];
    try {
        const raw = JSON.parse(decision.options_json);
        return Array.isArray(raw) ? raw.map((o) => typeof o === "string" ? o : String(o?.label ?? "")).filter(Boolean) : [];
    }
    catch {
        return [];
    }
}
function optionEntries(decision) {
    if (!decision.options_json)
        return [];
    try {
        const raw = JSON.parse(decision.options_json);
        if (!Array.isArray(raw))
            return [];
        return raw.map((o, i) => typeof o === "string" ? { id: String(i + 1), label: o } : { id: String(o?.id ?? i + 1), label: String(o?.label ?? "") })
            .filter((o) => o.id || o.label);
    }
    catch {
        return [];
    }
}
/** An option that grants something. Labels such as "Proceed once" count too, although they do not start with allow or yes. */
function grants(info) {
    return info.choice === "allow" || (info.choice === undefined && ["once", "generic", "session", "always"].includes(info.scope));
}
const NO_WORDS = new Set(["n", "no", "nope", "no thanks", "deny", "denied", "reject", "refuse", "decline", "don't", "do not", "stop"]);
/** Validates targets and turns every kind of message into a durable delivery. The scheduler sends them. */
export function modelName(value) {
    if (typeof value !== "string" || !/^[^/]+\/.+/.test(value))
        throw new WireError("BAD_REQUEST", "model must look like provider/model");
    return value;
}
export class Router {
    core;
    /** Set by the daemon. Carries out the user's choice about a thread's worktree. */
    worktreeChoice = () => { };
    /** Set by the daemon. Says whether the effective model (given or the project default) is an outside agent. */
    outside = () => undefined;
    /** Set by the daemon. Carries out the delivery answer to a work-order question. */
    workOrderChoice = () => { };
    /** Set by the daemon. Applies delivery peer rules. */
    delivery;
    constructor(core) {
        this.core = core;
    }
    get store() { return this.core.store; }
    // Ledger ------------------------------------------------------------------------------------------------------------
    message(id) {
        const match = /^m0*(\d+)$/i.exec(String(id ?? "").trim());
        const row = match && this.store.get("SELECT * FROM chat_messages WHERE id = ?", "M" + match[1].padStart(3, "0"));
        if (!row)
            throw new WireError("NOT_FOUND", `No message ${String(id)} in this project`);
        return row;
    }
    recordMessage(input) {
        const images = (input.images ?? []).filter((i) => typeof i?.data === "string").map((image) => ({
            artifactId: `sha256:${storeBlob(this.core.paths.objects, Buffer.from(image.data, "base64"))}`, mimeType: String(image.mimeType),
        }));
        const previous = this.store.get("SELECT id FROM chat_messages WHERE author='coordinator' AND thread_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 1");
        const id = this.store.nextId("M");
        this.store.run("INSERT INTO chat_messages (id,project_id,thread_id,author,body,images_json,created_at) VALUES (?,?,?,?,?,?,?)", id, this.store.projectId, input.threadId ?? null, input.author, input.text, JSON.stringify(images), Date.now());
        this.store.emit("chat_message_recorded", input.threadId ?? null, { id, author: input.author });
        return { messageId: id, previousCoordinatorId: previous?.id ?? null };
    }
    listMessages(input) {
        const thread = input.threadId ? this.store.requireThread(input.threadId).id : null;
        const like = `%${(input.query ?? "").replace(/[\\%_]/g, "\\$&")}%`;
        return this.store.all(`SELECT id, author, thread_id, body, created_at FROM chat_messages
      WHERE body LIKE ? ESCAPE '\\' AND (? IS NULL OR thread_id = ?) ORDER BY created_at DESC, id DESC LIMIT ?`, like, thread, thread, Math.min(Math.max(input.limit ?? 20, 1), 50))
            .reverse().map((r) => ({ id: r.id, author: r.author, threadId: r.thread_id, text: r.body, at: new Date(r.created_at).toISOString() }));
    }
    // Deliveries ----------------------------------------------------------------------------------------------------------
    createDelivery(input) {
        const id = this.store.nextId("DLV");
        const wakes = input.wakes !== false;
        this.store.run(`INSERT INTO deliveries (id,project_id,thread_id,origin,cited_message_ids_json,source_ref,coordinator_note,artifact_ids_json,
      delivery_mode,routing_reason,status,created_at,payload_text,wakes) VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?,?,?)`, id, this.store.projectId, input.threadId, input.origin, JSON.stringify(input.cited ?? []), input.sourceRef ?? null, input.note ?? null, JSON.stringify(input.artifactIds ?? []), input.mode ?? "steer", input.reason ?? null, Date.now(), input.payload ?? null, wakes ? 1 : 0);
        this.store.emit("delivery_queued", input.threadId, { id, origin: input.origin, citedMessageIds: input.cited ?? [], reason: input.reason ?? null });
        if (wakes)
            this.requeue(input.threadId, input.wakeFrom ?? "user");
        return id;
    }
    /** Moves a resting thread to queued. Threads with a live run or a paused dialog keep their state. */
    requeue(threadId, from) {
        const thread = this.store.threadRow(threadId);
        const live = this.store.get("SELECT 1 AS x FROM runs WHERE thread_id=? AND status IN ('starting','running')", threadId);
        const states = from === "user" ? ["idle", "waiting_user", "stopped", "failed", "interrupted"] : ["idle", "waiting_user"];
        if (!live && states.includes(thread.state))
            this.store.setThreadState(threadId, "queued");
        this.core.wake();
    }
    cited(ids) {
        return ids.map((id) => this.message(id)).sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id, undefined, { numeric: true }))
            .map((m) => ({ id: m.id, author: m.author, at: m.created_at, body: m.body, images: JSON.parse(m.images_json).length }));
    }
    files(ids) {
        const latest = this.store.latestArtifacts();
        return ids.flatMap((id) => latest.filter((a) => a.id === id)).map((a) => {
            const view = this.store.artifactView(a, this.core.paths.objects);
            return { title: `${view.id} ${view.title}`, path: view.path ?? "" };
        });
    }
    /** Builds the wrapped text and images for one delivery, always from the ledger. */
    compose(d) {
        const ids = JSON.parse(d.cited_message_ids_json);
        const files = this.files(JSON.parse(d.artifact_ids_json));
        const images = ids.flatMap((id) => JSON.parse(this.message(id).images_json)).map((image) => ({
            type: "image", mimeType: image.mimeType,
            data: readFileSync(path.join(this.core.paths.objects, String(image.artifactId).replace("sha256:", ""))).toString("base64"),
        }));
        const thread = this.store.threadRow(d.thread_id);
        switch (d.origin) {
            case "task":
                return { images, message: formatTask({ delivery: d.id, threadId: thread.id, title: thread.title, brief: thread.brief, cited: this.cited(ids), files }) };
            case "project_relay":
                return { images, message: formatRelay({ delivery: d.id, projectId: d.project_id, at: d.created_at, reason: d.routing_reason ?? "", cited: this.cited(ids), note: d.coordinator_note, files }) };
            case "direct_thread": {
                const message = this.message(ids[0]);
                return { images, message: formatDirect({ delivery: d.id, id: message.id, body: message.body }) };
            }
            case "decision_answer": {
                const decision = this.store.get("SELECT * FROM decisions WHERE id=?", d.source_ref);
                return { images, message: formatDecisionAnswer({
                        delivery: d.id, decisionId: decision.id, question: decision.question, outcome: decision.outcome, interpretedBy: decision.interpreted_by,
                        answer: JSON.parse(decision.answer_json), cited: this.cited(ids)[0],
                    }) };
            }
            case "peer": {
                const peer = this.store.get("SELECT * FROM peer_messages WHERE id=?", d.source_ref);
                const from = this.store.threadRow(peer.from_thread_id);
                return { images, message: formatPeer({ delivery: d.id, from: from.id, title: from.title, summary: peer.summary, body: peer.body }) };
            }
            default: // job_finished and system carry preformatted text with the delivery ID left as a placeholder
                return { images, message: String(d.payload_text).replaceAll("{{delivery}}", d.id) };
        }
    }
    /**
     * The thread's own messages so far, for a worker that has no record of them. Used when a run is repeated, so that "continue the
     * task" names a task. Agent output is not included, and neither are old answers to questions: they approved only what was asked then.
     */
    earlier(threadId, retry) {
        const member = !!this.delivery?.isMember(threadId);
        const rows = this.store.all("SELECT * FROM deliveries WHERE thread_id=? AND origin IN ('task','project_relay','direct_thread','system') ORDER BY created_at, id", threadId)
            .filter((d) => d.status === "applied" || (retry && d.origin === "task"))
            .filter((d) => d.origin !== "system" || member);
        const texts = rows.map((d) => this.compose(d).message.replace(` delivery="${d.id}"`, ""));
        let room = 60_000 - (texts[0]?.length ?? 0);
        const kept = texts.filter((_t, i) => i === 0);
        const later = [];
        for (const text of texts.slice(1).reverse()) {
            if ((room -= text.length) < 0)
                break;
            later.unshift(text);
        }
        const dropped = texts.length - kept.length - later.length;
        return texts.length ? ["<earlier-messages>\nThese were already sent to this thread. Some or all of the work may be done.",
            ...kept, ...(dropped > 0 ? [`(${dropped} older message(s) left out)`] : []), ...later, "</earlier-messages>"].join("\n") : "";
    }
    // Tasks ---------------------------------------------------------------------------------------------------------------
    startTask(b, plan) {
        const title = text(b.title, "title", 80, 3).trim();
        const brief = text(b.brief, "brief", 20_000);
        const cited = strings(b.citedMessageIds, "citedMessageIds").map((id) => this.message(id).id);
        if (!cited.length)
            throw new WireError("BAD_REQUEST", "citedMessageIds needs at least one message ID");
        const project = this.store.projectRow();
        const scratch = b.scratch === true;
        if (scratch && (b.worktree || !path.isAbsolute(text(b.cwd, "cwd", 4096))))
            throw new WireError("BAD_REQUEST", "Scratch requires an absolute cwd and cannot be combined with a worktree.");
        const cwd = checkedPath(b.cwd ?? project.workspace_root, project.workspace_root, scratch ? null : allowedRoots(this.store));
        if (!statSync(cwd).isDirectory())
            throw new WireError("BAD_REQUEST", `${cwd} is not a folder`);
        const level = b.thinkingLevel ?? project.default_thinking;
        if (!LEVELS.includes(level))
            throw new WireError("BAD_REQUEST", `Unknown thinking level ${level}`);
        if (b.model)
            modelName(b.model);
        const modelReason = b.modelReason === undefined || b.modelReason === null ? null
            : text(b.modelReason, "modelReason", 200).replace(/\s+/g, " ").trim();
        const artifactIds = this.artifactIds(b.artifactIds);
        const dependsOn = strings(b.dependsOn, "dependsOn").map((id) => this.store.requireThread(id).id);
        // Ask only after validating the task. A second request must still point to exactly the directory shown.
        const identity = scratch ? scratchIdentity(cwd) : undefined;
        if (identity && b.confirmed !== identity) {
            if (b.confirmed !== undefined)
                throw new WireError("PATH_DENIED", "The scratch folder changed before the thread could start.");
            throw new WireError("NEEDS_CONFIRM", "Confirm this thread's scratch folder", { cwd, identity });
        }
        const outside = this.outside(cwd, b.model ?? null);
        if (outside && b.outsideConfirmed !== true)
            throw new WireError("NEEDS_CONFIRM", outside.notice, { outside });
        const id = this.store.nextId("T");
        const now = Date.now();
        this.store.run(`INSERT INTO threads (id,project_id,title,brief,state,cwd,session_file,model,model_reason,thinking_level,last_activity_at,created_at)
      VALUES (?,?,?,?,'queued',?,?,?,?,?,?,?)`, id, this.store.projectId, title, brief, cwd, path.join(this.core.paths.sessions, `${id}.jsonl`), b.model ?? null, modelReason, level, now, now);
        if (identity)
            this.store.setState(`scratch:${id}`, identity);
        for (const dependency of dependsOn)
            this.addDependency(id, dependency);
        plan?.(id, title, cwd);
        this.store.emit("thread_created", id, { title, dependsOn, model: b.model ?? null, modelReason: modelReason ?? null });
        const deliveryId = this.createDelivery({ threadId: id, origin: "task", cited, artifactIds, mode: "followUp", reason: "new task" });
        return { threadId: id, title, deliveryId, citedMessageIds: cited, state: "queued", modelReason, waitingFor: dependsOn.filter((d) => this.store.threadRow(d).state !== "resolved") };
    }
    addDependency(threadId, dependsOn) {
        const seen = new Set();
        const stack = [dependsOn];
        while (stack.length) {
            const current = stack.pop();
            if (current === threadId)
                throw new WireError("CYCLE_DETECTED", `${threadId} and ${dependsOn} would wait for each other`);
            if (seen.has(current))
                continue;
            seen.add(current);
            stack.push(...this.store.all("SELECT depends_on_thread_id AS d FROM thread_dependencies WHERE thread_id=?", current).map((r) => r.d));
        }
        this.store.run("INSERT OR IGNORE INTO thread_dependencies (thread_id,depends_on_thread_id) VALUES (?,?)", threadId, dependsOn);
    }
    artifactIds(value) {
        return strings(value, "artifactIds").map((id) => {
            const row = this.store.get("SELECT id FROM artifacts WHERE id = ?", id.toUpperCase());
            if (!row)
                throw new WireError("NOT_FOUND", `No artifact ${id}`);
            return row.id;
        });
    }
    reopen(thread, by) {
        if (thread.state !== "resolved")
            return;
        this.store.setThreadState(thread.id, "idle");
        this.store.emit("thread_reopened", thread.id, { title: thread.title, by });
    }
    openThread(id, reopen, by) {
        const thread = this.store.requireThread(id);
        if (thread.state === "stopping")
            throw new WireError("BAD_REQUEST", `${thread.id} is stopping; try again in a moment`);
        if (thread.state === "resolved") {
            if (!reopen)
                throw new WireError("TARGET_RESOLVED", `${thread.id} · ${thread.title} is resolved. Reopen it first.`);
            this.reopen(thread, by);
        }
        return thread;
    }
    routeMessage(b) {
        const thread = this.openThread(b.threadId, b.reopen === true, "coordinator");
        const cited = strings(b.citedMessageIds, "citedMessageIds").map((id) => this.message(id));
        if (!cited.length)
            throw new WireError("BAD_REQUEST", "citedMessageIds needs at least one message ID");
        const ids = cited.map((m) => m.id);
        const userIds = cited.filter((m) => m.author === "user").map((m) => m.id);
        // Some models call answer_decision and route_message for the same reply; the worker must see it once.
        const answered = new Set(this.store.all("SELECT cited_message_ids_json AS c FROM deliveries WHERE thread_id=? AND origin='decision_answer' AND status<>'cancelled'", thread.id)
            .flatMap((r) => JSON.parse(r.c)));
        for (const r of this.store.all("SELECT answer_message_id AS id FROM decisions WHERE thread_id=? AND source='worktree' AND answer_message_id IS NOT NULL", thread.id))
            answered.add(r.id);
        if (userIds.length && userIds.every((id) => answered.has(id)))
            return { delivered: false, duplicate: true, threadId: thread.id, title: thread.title, note: "answer_decision already handled this message" };
        const deliveryId = this.createDelivery({
            threadId: thread.id, origin: "project_relay", cited: ids, note: b.coordinatorNote ? text(b.coordinatorNote, "coordinatorNote", 1000) : null,
            artifactIds: this.artifactIds(b.artifactIds), mode: b.delivery === "followUp" ? "followUp" : "steer", reason: text(b.reason ?? "routed", "reason", 120),
        });
        return { threadId: thread.id, title: thread.title, deliveryId, citedMessageIds: ids };
    }
    replyThread(b) {
        const thread = this.openThread(b.threadId, b.reopen === true, "user");
        const { messageId } = this.recordMessage({ author: "user", text: text(b.text, "text", 100_000), images: b.images, threadId: thread.id });
        const deliveryId = this.createDelivery({ threadId: thread.id, origin: "direct_thread", cited: [messageId], reason: "direct reply" });
        return { threadId: thread.id, title: thread.title, deliveryId, messageId, citedMessageIds: [messageId] };
    }
    // Decisions -------------------------------------------------------------------------------------------------------------
    pending(id) {
        const match = /^dec0*(\d+)$/i.exec(String(id ?? "").trim());
        const row = match && this.store.get("SELECT * FROM decisions WHERE id=?", "DEC" + match[1].padStart(3, "0"));
        if (!row)
            throw new WireError("NOT_FOUND", `No decision ${String(id)}`);
        if (row.status !== "pending")
            throw new WireError("DECISION_NOT_PENDING", `${row.id} is already ${row.status}`);
        return row;
    }
    userReplyAfter(decision, messageId) {
        const message = this.message(messageId);
        if (message.author !== "user")
            throw new WireError("BAD_REQUEST", `${message.id} was not written by the user, so it cannot answer a question`);
        if (message.created_at < decision.created_at)
            throw new WireError("BAD_REQUEST", `${message.id} was written before ${decision.id} was asked`);
        return message;
    }
    /** Splits off a leading or trailing thread/decision name without deciding whether it binds yet. */
    addressed(message) {
        const words = legacyText(message.body);
        const id = "(t0*\\d+|dec0*\\d+|d0*\\d+)";
        const kindOf = (value) => value.startsWith("dec") ? "decision" : value.startsWith("t") ? "thread" : "delivery";
        const start = new RegExp(`^${id}[ :,]+(.+)$`).exec(words);
        if (start)
            return { words: start[2].trim(), named: { kind: kindOf(start[1].toLowerCase()), name: normalizeId(start[1]) } };
        const end = new RegExp(`^(.+?),? (?:to |for |on )?${id}$`).exec(words);
        if (end)
            return { words: end[1].trim(), named: { kind: kindOf(end[2].toLowerCase()), name: normalizeId(end[2]) } };
        return { words, named: null };
    }
    /** Decisions still open in the ledger when this message was recorded, in event order so equal timestamps are safe. */
    openAt(message) {
        const event = this.store.get("SELECT seq FROM events WHERE type='chat_message_recorded' AND json_extract(payload_json,'$.id')=? ORDER BY seq LIMIT 1", message.id);
        if (event) {
            const open = new Map();
            for (const row of this.store.all("SELECT type, payload_json FROM events WHERE seq <= ? AND type IN ('decision_requested','decision_answered') ORDER BY seq", event.seq)) {
                const p = JSON.parse(row.payload_json);
                if (row.type === "decision_requested")
                    open.set(p.id, p.threadId);
                else
                    open.delete(p.id);
            }
            return [...open].map(([id, threadId]) => ({ id, threadId }));
        }
        return this.store.all("SELECT id, thread_id AS threadId FROM decisions WHERE created_at <= ? AND (answered_at IS NULL OR answered_at > ?)", message.created_at, message.created_at);
    }
    isBound(decision, message, parsed, allowSinglePending) {
        const typed = this.store.state(`answers:${message.id}`);
        const real = !!decision.id && !!this.store.get("SELECT 1 AS x FROM decisions WHERE id=? AND status='pending'", decision.id);
        const open = real ? this.openAt(message) : null;
        const contains = !!open?.some((d) => d.id === decision.id);
        if (parsed.named) {
            const same = (value) => normalizeId(value) === parsed.named.name;
            if (parsed.named.kind === "decision") {
                if (!(same(decision.id) && (!open || contains)))
                    return false;
            }
            else if (parsed.named.kind === "delivery") {
                if (!decision.work_order_id || !same(decision.work_order_id) || !contains)
                    return false;
            }
            else {
                if (!same(decision.thread_id))
                    return false;
                if (open) {
                    if (!(contains && open.filter((d) => d.threadId === decision.thread_id).length === 1))
                        return false;
                }
                else if (this.store.pendingDecisions(decision.thread_id).length > 1)
                    return false;
            }
            // A typed dialog binding cannot override a conflicting explicit target or be reused for another question.
            return !typed || typed === decision.id;
        }
        if (typed)
            return typed === decision.id;
        if (!real || !contains)
            return false;
        if (message.thread_id !== null)
            return message.thread_id === decision.thread_id && open.filter((d) => d.threadId === decision.thread_id).length === 1;
        return allowSinglePending && open.length === 1;
    }
    /**
     * True when the message, taken word for word, says one of these things about this very question. Approval wording is flexible;
     * exact paths (inputs, ordinary selects, worktree actions) keep the old strict comparison. A bare project-chat approval is only
     * clear when the user wrote it while this was the only open question, or when the message names the thread or the question.
     */
    plainlySays(decision, message, wanted, mode = "exact") {
        const parsed = this.addressed(message);
        if (!this.isBound(decision, message, parsed, mode === "approval"))
            return false;
        if (mode === "approval") {
            const variants = wordingVariants(parsed.words);
            return variants.some((variant) => wanted.some((w) => variant === normalizeText(w)));
        }
        return wanted.some((w) => w.toLowerCase() === parsed.words);
    }
    needsConfirm(decision, message, what) {
        return new WireError("NEEDS_CONFIRM", `${message.id} does not plainly answer this question, so the user has to confirm it`, {
            title: `${decision.thread_id}: ${what}?`, question: decision.question, words: message.body,
        });
    }
    /** The gate for everything that acts on a user's yes. A model may read a message, but it cannot vouch for one. */
    requireApproval(decision, message, wanted, what, confirmed, mode = "exact") {
        if (confirmed === true || this.plainlySays(decision, message, wanted, mode))
            return;
        throw this.needsConfirm(decision, message, what);
    }
    /** The exact branch name the user wrote after "merge ... into", preserving case. */
    mergeTargetWord(message) {
        const body = String(message.body ?? "").trim();
        const stripped = body.replace(/^(?:dec\d+|t\d+|d\d+)[ :,]+/i, "").replace(/[, ]+(?:to |for |on )?(?:dec\d+|t\d+|d\d+)\s*$/i, "").trim();
        const m = /(?:^|\s)merge(?:\s+(?:it|this|the branch))?(?:\s+now)?\s+into\s+["'`]?([^\s"'`,;]+)/i.exec(stripped);
        return m ? m[1].replace(/[.,;]+$/, "") : null;
    }
    /**
     * For update_delivery action merge: the user's own message must plainly ask to merge this delivery, and for an open merge
     * question it must bind to that question. Negative, vague, earlier or misaddressed words never grant merge consent.
     */
    requireMergeWords(messageId, decision, order, memberThreadIds = [], target = null, readyIds = []) {
        let message;
        if (decision) {
            message = this.userReplyAfter(decision, messageId);
        }
        else {
            message = this.message(messageId);
            if (message.author !== "user")
                throw new WireError("BAD_REQUEST", `${message.id} was not written by the user, so it cannot approve a merge`);
            const since = Math.max(Number(order.ended_at ?? 0), Number(order.updated_at ?? 0), Number(order.created_at ?? 0));
            if (message.created_at < since)
                throw new WireError("BAD_REQUEST", `${message.id} was written before ${order.id} was ready to merge`);
        }
        const ids = [...String(message.body).matchAll(/\bd0*(\d+)\b/gi)].map((m) => "D" + m[1].padStart(2, "0"));
        if (ids.some((id) => id !== order.id))
            throw new WireError("BAD_REQUEST", `${message.id} names another delivery, not ${order.id}`);
        const parsed = this.addressed(message);
        if (parsed.named?.kind === "delivery" && parsed.named.name !== normalizeId(order.id))
            throw new WireError("BAD_REQUEST", `${message.id} names another delivery, not ${order.id}`);
        if (message.thread_id !== null && memberThreadIds.length && !memberThreadIds.includes(message.thread_id))
            throw new WireError("BAD_REQUEST", `${message.id} was written in another thread, not about ${order.id}`);
        if (parsed.named?.kind === "thread" && memberThreadIds.length && !memberThreadIds.map(normalizeId).includes(parsed.named.name))
            throw new WireError("BAD_REQUEST", `${message.id} names a thread that is not part of ${order.id}`);
        const explicitDelivery = ids.length > 0 || parsed.named?.kind === "delivery";
        const explicitThread = (message.thread_id !== null && memberThreadIds.includes(message.thread_id))
            || (parsed.named?.kind === "thread" && memberThreadIds.map(normalizeId).includes(parsed.named.name));
        if (readyIds.length > 1 && !explicitDelivery && !explicitThread)
            throw new WireError("NEEDS_CONFIRM", `Several deliveries are ready to merge (${readyIds.join(", ")}). Name one, for example merge ${order.id}.`, { title: `merge ${order.id}?`, question: `Which delivery should be merged: ${readyIds.join(", ")}?`, words: message.body });
        if (decision) {
            const chosen = this.workOrderOption(decision, message, "Merge", false);
            if (chosen.id !== "merge")
                throw new WireError("BAD_REQUEST", `${message.id} chose "${chosen.label}", not merging ${order.id}`);
            return message;
        }
        const words = normalizeText(parsed.words).replace(/\bd0*\d+\b/gi, " ").replace(/\s+/g, " ").trim();
        if (/\b(no|not|don't|dont|never|stop|wait|later|cancel|hold|decline)\b/i.test(words))
            throw new WireError("NEEDS_CONFIRM", `${message.id} does not plainly say to merge ${order.id}`, { title: `merge ${order.id}?`, question: `Should ${order.id} be merged?`, words: message.body });
        const namedTarget = this.mergeTargetWord(message);
        if (namedTarget !== null && namedTarget !== target)
            throw new WireError("NEEDS_CONFIRM", `${namedTarget} is not the merge target ${target ?? "(none)"}`, { title: `merge into ${target ?? "(none)"}?`, question: `Should the merge go into ${target ?? "(none)"}, not ${namedTarget}?`, words: message.body });
        const variants = wordingVariants(words).map((v) => normalizeText(v.replace(/\bd0*\d+\b/gi, " ")));
        const matched = variants.some((v) => /^merge(?: (?:it|this|the (?:branch|pr)|pr))?(?: now)?(?: into \S+)?$/.test(v));
        if (!matched)
            throw new WireError("NEEDS_CONFIRM", `${message.id} does not plainly say to merge ${order.id}`, { title: `merge ${order.id}?`, question: `Should ${order.id} be merged?`, words: message.body });
        return message;
    }
    clarifyOption(decision, message, options) {
        const list = options.length ? options.join(" | ") : "(no options)";
        return new WireError("BAD_REQUEST", `${message.id} does not select one option for ${decision.id}. Ask the user to choose one of: ${list}`);
    }
    /**
     * Maps an approval to a permission select's option. Plain approval maps only to a clearly one-off option (or a simple
     * Allow/Deny choice) and never to persistent scope. A wider option is used only when the user's own words name it.
     * The candidate is deterministic; if confirmation is needed, the exact option shown is the one submitted on retry.
     */
    mapPermissionSelect(decision, message, requested, options, confirmed) {
        const parsed = this.addressed(message);
        const infos = options.map(labelInfo);
        const variants = wordingVariants(parsed.words);
        const plain = isPlainApproval(parsed.words);
        const requestedInfo = infos.find((i) => legacyText(i.label) === legacyText(requested) || normalizeText(i.label) === normalizeText(requested));
        let candidate;
        let needsExplicitConfirmation = false;
        if (plain) {
            candidate = requestedInfo?.choice === "reject" ? requestedInfo : safeAllow(infos);
            if (!candidate)
                throw this.clarifyOption(decision, message, options);
        }
        else {
            const picked = pickNamedOption(infos, variants);
            if (picked.conflict)
                throw new WireError("BAD_REQUEST", "This option has conflicting permission labels");
            if (picked.ambiguous)
                throw this.clarifyOption(decision, message, options);
            if (picked.candidate)
                candidate = picked.candidate;
            else {
                candidate = safeAllow(infos);
                if (!candidate)
                    throw this.clarifyOption(decision, message, options);
                needsExplicitConfirmation = true;
            }
        }
        if (confirmed !== true) {
            if (needsExplicitConfirmation || !this.isBound(decision, message, parsed, true))
                throw this.needsConfirm(decision, message, `answer "${candidate.label.slice(0, 80)}"`);
        }
        return candidate.label;
    }
    /**
     * The answer to pass on when a worker's own question is approved. It comes from the user's words, or from the exact text the user
     * confirmed, never from the coordinator's wording alone. A refusal or an option that grants nothing is not an approval.
     */
    approvedToolAnswer(decision, message, requested, confirmed) {
        const parsed = this.addressed(message);
        const options = optionLabels(decision);
        const infos = options.map(labelInfo);
        const variants = wordingVariants(parsed.words);
        const plain = isPlainApproval(parsed.words);
        const bound = this.isBound(decision, message, parsed, true);
        const allow = infos.filter(grants);
        if (!allow.length) {
            // An open question, or a choice that is not about permission: a yes says yes, but does not pick what the coordinator names.
            const vague = isPlainApproval(requested);
            if (confirmed === true)
                return requested;
            if (plain && bound && (vague || !options.length))
                return vague ? requested : String(message.body).trim();
            throw this.needsConfirm(decision, message, vague ? "approve" : `approve with the answer "${requested}"`);
        }
        const notApproval = () => new WireError("BAD_REQUEST", `${message.id} does not approve ${decision.id}. Use outcome declined for a refusal, or answered for anything else`);
        const picked = pickNamedOption(infos, variants);
        let candidate;
        let ask = !bound;
        if (plain)
            candidate = allow.find((o) => o.scope === "once") ?? allow.find((o) => o.scope === "generic");
        else {
            if (picked.conflict)
                throw new WireError("BAD_REQUEST", "This option has conflicting permission labels");
            if (picked.ambiguous)
                throw this.clarifyOption(decision, message, options);
            if (picked.candidate ? !grants(picked.candidate) : variants.some((v) => NO_WORDS.has(v)))
                throw notApproval();
            candidate = picked.candidate;
            if (!candidate) {
                ask = true;
                candidate = allow.find((o) => o.scope === "once") ?? allow.find((o) => o.scope === "generic");
            }
        }
        // Only one option grants anything, but it is not clearly one-off: the user has to see it before it counts.
        if (!candidate && allow.length === 1 && allow[0].scope !== "conflict") {
            ask = true;
            candidate = allow[0];
        }
        if (!candidate)
            throw this.clarifyOption(decision, message, options);
        if (ask && confirmed !== true)
            throw this.needsConfirm(decision, message, `answer "${candidate.label}"`);
        return candidate.label;
    }
    requestDecision(threadId, runId, b) {
        const question = text(b.question, "question", 500);
        const options = Array.isArray(b.options) && b.options.length ? b.options : null;
        return { decisionId: this.insertDecision({ threadId, runId, source: "tool", kind: "question", question, options, freeform: b.allowFreeform !== false }) };
    }
    insertDecision(d) {
        const id = this.store.nextId("DEC");
        this.store.run(`INSERT INTO decisions (id,project_id,thread_id,run_id,source,work_order_id,rpc_request_id,rpc_method,kind,question,options_json,allow_freeform,status,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`, id, this.store.projectId, d.threadId, d.runId, d.source, d.workOrderId ?? null, d.requestId ?? null, d.method ?? null, d.kind, d.question, d.options ? JSON.stringify(d.options) : null, d.freeform ? 1 : 0, Date.now());
        // The merge question for a finished delivery stays attached to its resolved thread without reopening it.
        if (!d.keepThreadState)
            this.store.setThreadState(d.threadId, "waiting_user");
        const view = this.store.decisionView(this.store.get("SELECT * FROM decisions WHERE id=?", id));
        this.store.emit("decision_requested", d.threadId, { ...view, title: this.store.threadRow(d.threadId).title }, d.runId);
        return id;
    }
    settleDecision(decision, outcome, answer, by, messageId) {
        this.store.run("UPDATE decisions SET status='answered', outcome=?, answer_json=?, interpreted_by=?, answer_message_id=?, answered_at=? WHERE id=?", outcome, JSON.stringify(answer), by, messageId, Date.now(), decision.id);
        const id = decision.thread_id;
        if (this.store.threadRow(id).state === "waiting_user" && !this.store.pendingDecisions(id).length) {
            // An answer can arrive before the asking turn settles, or without starting another turn at all.
            const live = decision.source === "rpc_ui" || this.store.get("SELECT 1 FROM runs WHERE thread_id=? AND status IN ('starting','running')", id);
            this.store.setThreadState(id, live ? "running" : "idle");
        }
        this.store.emit("decision_answered", id, { id: decision.id, outcome, answer, by });
    }
    cancelDecision(id) {
        if (this.store.run("UPDATE decisions SET status='cancelled', answered_at=? WHERE id=? AND status='pending'", Date.now(), id))
            this.store.emit("decision_answered", this.store.get("SELECT thread_id FROM decisions WHERE id=?", id).thread_id, { id, outcome: "cancelled" });
    }
    /**
     * A delivery question is answered by the user's own words or key press. A coordinator's interpretation is not trusted for it:
     * the option is matched against the user's message (or the option the user selected directly), and a plain yes never grants
     * extra rounds or widens anything.
     */
    workOrderOption(decision, message, answer, direct) {
        const options = optionEntries(decision);
        if (direct) {
            const wanted = normalizeText(answer);
            const picked = options.find((o) => normalizeText(o.id) === wanted || normalizeText(o.label) === wanted || legacyText(o.label) === legacyText(answer));
            if (!picked)
                throw new WireError("BAD_REQUEST", `answer must be one of: ${options.map((o) => o.label || o.id).join(" | ") || "(no options)"}`);
            return picked;
        }
        if (!message)
            throw new WireError("BAD_REQUEST", `${decision.id} needs the user's own message`);
        const parsed = this.addressed(message);
        if (!this.isBound(decision, message, parsed, true))
            throw new WireError("NEEDS_CONFIRM", `${message.id} does not answer ${decision.id}`, { title: `answer ${decision.id}?`, question: decision.question, words: message.body });
        const variants = new Set(wordingVariants(parsed.words).map((v) => normalizeText(v)));
        const plainYes = isPlainApproval(parsed.words);
        const mergeOpt = options.find((o) => o.id === "merge"), leaveOpt = options.find((o) => o.id === "leave");
        const targetOf = mergeOpt ? /^Merge into (.+)$/.exec(mergeOpt.label ?? "")?.[1]?.trim() ?? null : null;
        const namedTarget = mergeOpt ? this.mergeTargetWord(message) : null;
        if (targetOf && namedTarget !== null && namedTarget !== targetOf)
            throw new WireError("NEEDS_CONFIRM", `${namedTarget} is not the merge target ${targetOf}`, { title: `merge into ${targetOf}?`, question: `Should the merge go into ${targetOf}, not ${namedTarget}?`, words: message.body });
        const byLabel = options.find((o) => variants.has(normalizeText(o.label)) || variants.has(normalizeText(o.id)));
        if (byLabel)
            return byLabel;
        if (mergeOpt && leaveOpt && ![...variants].some((v) => /\b(no|not|don't|dont|never|stop|wait|later|cancel|hold|decline)\b/.test(v))) {
            if ([...variants].some((v) => /^merge(?: (?:it|this|the (?:branch|pr)|pr))?(?: now)?(?: into \S+)?$/.test(v)))
                return mergeOpt;
            if ([...variants].some((v) => /^(?:leave|keep)(?: (?:it|this|the (?:branch|pr)|pr))?$/.test(v)))
                return leaveOpt;
        }
        const more = options.find((o) => o.id === "more");
        if (more && [...variants].some((v) => /^(yes )?(allow )?((2|two) )?more rounds$|^(yes )?more rounds$|^(yes )?allow more rounds$/.test(v)))
            return more;
        const cont = options.find((o) => o.id === "continue"), stop = options.find((o) => o.id === "stop");
        if (cont && stop && plainYes)
            return cont;
        // Anything else (wait, not yet, plain no, unrelated words) is ambiguous: leave the question open for the user to choose.
        // Only an explicit option label or id, or a plain yes at a Continue/Stop checkpoint, chooses an option.
        throw new WireError("NEEDS_CONFIRM", `${message.id} does not plainly select an option for ${decision.id}`, {
            title: `answer ${decision.id}?`, question: `${decision.question} Choose one of: ${options.map((o) => o.label || o.id).join(" | ")}. You wrote: "${message.body.slice(0, 500)}"`, words: message.body,
        });
    }
    /**
     * Records what the user decided. It checks who wrote the answer and when, never what the words mean: that judgment belongs to the
     * agent that read them. Viewers pass `direct` instead of a message when the user picked an option with a key.
     */
    answerDecision(b, role, answerDialog) {
        const decision = this.pending(b.decisionId);
        const outcome = b.outcome;
        if (role === "viewer" && outcome === "ignored") {
            // Never interpret a label or user-supplied answer as a worktree action or permission.
            this.settleDecision(decision, outcome, "The user ignored this question. No permission was granted.", "user", null);
            if (decision.source === "rpc_ui")
                this.store.after(() => answerDialog(decision, dialogResponse(decision, "declined", "")));
            if (decision.source === "work_order") {
                this.workOrderChoice(decision, outcome, "ignore", "Ignored");
                return { decisionId: decision.id, threadId: decision.thread_id, outcome };
            }
            // A finished worktree must not start another run just to repeat the question.
            const deliveryId = this.createDelivery({ threadId: decision.thread_id, origin: "decision_answer", sourceRef: decision.id, reason: "ignored", wakes: decision.source !== "worktree" });
            return { decisionId: decision.id, threadId: decision.thread_id, outcome, deliveryId };
        }
        if (!["approved", "declined", "answered"].includes(outcome))
            throw new WireError("BAD_REQUEST", "outcome must be approved, declined or answered");
        let answer = text(b.answer, "answer", decision.source === "rpc_ui" || role === "viewer" ? 100_000 : 1000);
        const direct = role === "viewer";
        const message = direct ? null : this.userReplyAfter(decision, b.userMessageId);
        const by = direct || b.confirmed === true ? "user" : "coordinator";
        let workOrderChosen = null;
        if (message) {
            // Saying no is always safe. Everything a paused dialog accepts, and every yes, needs the user's own clear word or a key press.
            const { source, rpc_method: method } = decision;
            const options = optionLabels(decision);
            if (source === "worktree") {
                if (!/^\s*(merge|keep|discard)\b/i.test(answer))
                    throw new WireError("BAD_REQUEST", "answer must be Merge, Keep or Discard. If the user wants more work first, send their message to the thread with route_message instead");
                if (!/^\s*keep\b/i.test(answer))
                    this.requireApproval(decision, message, worktreeWords(answer), answer, b.confirmed);
            }
            else if (source === "rpc_ui" && method === "select" && decision.kind === "permission" && outcome !== "declined") {
                answer = this.mapPermissionSelect(decision, message, answer, options, b.confirmed);
                dialogResponse(decision, outcome, answer);
            }
            else if (source === "tool") {
                if (outcome === "approved")
                    answer = this.approvedToolAnswer(decision, message, answer, b.confirmed);
            }
            else if (source === "work_order") {
                workOrderChosen = this.workOrderOption(decision, message, answer, false);
            }
            else if (outcome !== "declined") {
                if (method !== "confirm")
                    dialogResponse(decision, outcome, answer); // Refuse an unusable answer before asking.
                this.requireApproval(decision, message, method !== "confirm" ? (options.length ? options.filter((o) => o.toLowerCase() === answer.trim().toLowerCase()) : [answer]) : YES, method === "select" || method === "input" || method === "editor" ? `answer "${answer.slice(0, 80)}"` : "approve", b.confirmed, method === "confirm" ? "approval" : "exact");
            }
        }
        if (decision.source === "work_order") {
            const chosen = workOrderChosen ?? this.workOrderOption(decision, null, answer, true);
            this.settleDecision(decision, outcome, chosen.label, by, message?.id ?? null);
            this.workOrderChoice(decision, outcome, chosen.id, chosen.label);
            return { decisionId: decision.id, threadId: decision.thread_id, outcome, chosen: chosen.id };
        }
        if (decision.source === "rpc_ui") {
            const response = dialogResponse(decision, outcome, answer);
            this.settleDecision(decision, outcome, answer, by, message?.id ?? null);
            this.store.after(() => answerDialog(decision, response));
            return { decisionId: decision.id, threadId: decision.thread_id, outcome };
        }
        if (decision.source === "worktree")
            this.worktreeChoice(decision.thread_id, answer);
        this.settleDecision(decision, outcome, answer, by, message?.id ?? null);
        if (decision.source === "worktree")
            return { decisionId: decision.id, threadId: decision.thread_id, outcome, note: "The result follows as a report" };
        if (message) {
            const relays = this.store.all("SELECT * FROM deliveries WHERE thread_id=? AND origin='project_relay' AND status<>'cancelled'", decision.thread_id)
                .filter((d) => JSON.parse(d.cited_message_ids_json).includes(message.id));
            for (const relay of relays.filter((d) => d.status === "queued")) {
                this.store.run("UPDATE deliveries SET status='cancelled' WHERE id=?", relay.id);
                this.store.emit("delivery_failed", decision.thread_id, { id: relay.id, status: "cancelled" });
            }
            // The worker may act on an approval only when told that it is one, so that is sent even if it already has the words.
            if (outcome !== "approved" && relays.some((d) => d.status === "accepted" || d.status === "applied"))
                return { decisionId: decision.id, threadId: decision.thread_id, outcome, note: "The worker already received this message" };
        }
        const deliveryId = this.createDelivery({ threadId: decision.thread_id, origin: "decision_answer", sourceRef: decision.id, cited: message ? [message.id] : [], reason: "answer" });
        return { decisionId: decision.id, threadId: decision.thread_id, title: this.store.threadRow(decision.thread_id).title, outcome, deliveryId, citedMessageIds: message ? [message.id] : [] };
    }
    /** Free text typed at a paused yes/no or choice dialog: recorded, then left for the coordinator to interpret. */
    textForDialog(b) {
        const decision = this.pending(b.decisionId);
        const { messageId } = this.recordMessage({ author: "user", text: text(b.text, "text", 100_000), threadId: decision.thread_id });
        this.store.setState(`answers:${messageId}`, decision.id); // Typed at this question, so it needs no name.
        this.store.emit("decision_text_reply", decision.thread_id, { id: decision.id, messageId, text: b.text, question: decision.question, title: this.store.threadRow(decision.thread_id).title });
        return { messageId, decisionId: decision.id };
    }
    closeDecision(threadId, b) {
        const decision = this.pending(b.decisionId);
        if (decision.thread_id !== threadId)
            throw new WireError("BAD_REQUEST", `${decision.id} belongs to another thread`);
        if (!["approved", "declined", "answered", "withdrawn"].includes(b.outcome))
            throw new WireError("BAD_REQUEST", "Unknown outcome");
        const message = b.outcome === "withdrawn" && !b.userMessageId ? null : this.userReplyAfter(decision, b.userMessageId);
        if (message && (b.outcome === "approved" || (decision.source === "worktree" && !/^\s*keep\b/i.test(String(b.answer))))) {
            // A worker cannot ask for a key press here, so only the user's plain words to this thread count.
            if (!this.plainlySays(decision, message, decision.source === "worktree" ? worktreeWords(String(b.answer)) : YES, decision.source === "worktree" ? "exact" : "approval"))
                throw new WireError("BAD_REQUEST", decision.source === "worktree" ? `${message.id} does not plainly say that. Ask the user to pick an option in the question`
                    : `${message.id} is not a plain yes to ${decision.id}. Record it as answered with what the user said, or ask again`);
        }
        const chosen = decision.source === "worktree" && message !== null;
        if (chosen)
            this.worktreeChoice(threadId, String(b.answer));
        this.settleDecision(decision, b.outcome, shortened(b.answer, "answer", 1000), "worker", message?.id ?? null);
        return { decisionId: decision.id, outcome: b.outcome, worktree: chosen };
    }
    // Peers ----------------------------------------------------------------------------------------------------------------
    listPeers(threadId) {
        return this.store.threads().filter((t) => t.id !== threadId)
            .map((t) => ({ threadId: t.id, title: t.title, state: t.state, cwd: t.cwd, liveSubtitle: t.liveSubtitle }));
    }
    sendPeer(fromId, b) {
        const target = this.store.requireThread(b.toThreadId);
        if (target.id === fromId)
            throw new WireError("BAD_REQUEST", "A thread cannot message itself");
        const summary = text(b.summary, "summary", 100);
        const body = text(b.message, "message", 4000);
        if (target.state === "resolved")
            return { delivered: false, reason: "TARGET_RESOLVED" };
        const deliveryGate = this.delivery?.peerGate(fromId, target.id) ?? null;
        let since = 0;
        if (deliveryGate)
            since = deliveryGate.since;
        else {
            const lastUser = this.store.get(`SELECT MAX(created_at) AS at FROM deliveries WHERE thread_id IN (?,?)
        AND origin IN ('task','project_relay','direct_thread','decision_answer')`, fromId, target.id)?.at ?? 0;
            since = Math.max(Date.now() - PEER_WINDOW_MS, lastUser);
        }
        const count = this.store.get("SELECT COUNT(*) AS n FROM peer_messages WHERE from_thread_id=? AND to_thread_id=? AND created_at>? AND status<>'rejected'", fromId, target.id, since).n;
        if (count >= PEER_LIMIT) {
            throw new WireError("PEER_LOOP_LIMIT", deliveryGate
                ? `${PEER_LIMIT} messages already went to ${target.id} this round without settling it. The coordinator has been told about the communication breakdown; use request_decision if the user must decide.`
                : `${PEER_LIMIT} messages already went to ${target.id} in 10 minutes without the user stepping in. Use request_decision to involve the user.`, deliveryGate ? { deliveryEscalation: { orderId: deliveryGate.order.id, fromId, toId: target.id } } : undefined);
        }
        const id = this.store.nextId("P");
        this.store.run("INSERT INTO peer_messages VALUES (?,?,?,?,?,?,'queued',?)", id, this.store.projectId, fromId, target.id, summary, body, Date.now());
        this.store.emit("peer_message", target.id, { id, from: fromId, to: target.id, summary, fromTitle: this.store.threadRow(fromId).title, toTitle: target.title });
        this.createDelivery({ threadId: target.id, origin: "peer", sourceRef: id, reason: summary, wakes: b.wakeIfIdle !== false, wakeFrom: "background" });
        return { delivered: true, threadId: target.id, state: target.state };
    }
    react(threadId, b) {
        const message = this.message(b.messageId);
        if (!["+1", "eyes", "check", "heart"].includes(b.emoji))
            throw new WireError("BAD_REQUEST", "Unknown emoji");
        const reactions = JSON.parse(message.reactions_json);
        if (!reactions.some((r) => r.threadId === threadId && r.emoji === b.emoji)) {
            reactions.push({ threadId, emoji: b.emoji, at: Date.now() });
            this.store.run("UPDATE chat_messages SET reactions_json=? WHERE id=?", JSON.stringify(reactions), message.id);
            this.store.emit("message_reaction", threadId, { messageId: message.id, emoji: b.emoji });
        }
        return { messageId: message.id };
    }
    // Thread history for viewers and inspect_task ----------------------------------------------------------------------------
    timeline(threadId, limit = 200) {
        const items = [];
        for (const d of this.store.all("SELECT * FROM deliveries WHERE thread_id=? ORDER BY created_at DESC LIMIT ?", threadId, limit)) {
            const ids = JSON.parse(d.cited_message_ids_json);
            const messages = ids.map((id) => this.message(id)).map((m) => ({
                id: m.id, author: m.author, text: m.body, images: JSON.parse(m.images_json).length,
                reactions: JSON.parse(m.reactions_json).filter((r) => r.threadId === threadId).map((r) => r.emoji),
            }));
            const base = { at: d.created_at, id: d.id, status: d.status, messages, note: d.coordinator_note, reason: d.routing_reason };
            if (d.origin === "peer") {
                const peer = this.store.get("SELECT * FROM peer_messages WHERE id=?", d.source_ref);
                items.push({ ...base, kind: "peer_in", peer: peer.from_thread_id, summary: peer.summary, text: peer.body });
            }
            else if (d.origin === "job_finished" || d.origin === "system") {
                if (d.origin === "job_finished")
                    items.push({ ...base, kind: "job", text: d.routing_reason });
            }
            else
                items.push({ ...base, kind: d.origin });
        }
        for (const u of this.store.all("SELECT * FROM worker_updates WHERE thread_id=? ORDER BY created_at DESC LIMIT ?", threadId, limit))
            items.push({ at: u.created_at, id: u.id, kind: "update", text: u.body, artifactIds: JSON.parse(u.artifact_ids_json), fallback: !!u.is_fallback });
        for (const p of this.store.all("SELECT * FROM peer_messages WHERE from_thread_id=? ORDER BY created_at DESC LIMIT ?", threadId, limit))
            items.push({ at: p.created_at, id: p.id, kind: "peer_out", peer: p.to_thread_id, summary: p.summary, text: p.body });
        for (const d of this.store.all("SELECT * FROM decisions WHERE thread_id=? ORDER BY created_at DESC LIMIT ?", threadId, limit))
            items.push({ ...this.store.decisionView(d), kind: "decision", decisionKind: d.kind, at: d.created_at });
        // Tool calls, capped so a busy thread cannot bury its updates and decisions. Run facts come along for
        // the thread tab's waterfall and drill-down.
        for (const e of this.store.all(`SELECT e.seq, e.created_at, e.payload_json, e.run_id, r.model AS run_model, r.started_at AS run_started,
        r.tokens_in, r.tokens_out, r.cost_usd, r.status AS run_status FROM events e LEFT JOIN runs r ON e.run_id = r.id
      WHERE e.thread_id=? AND e.type='tool_call' ORDER BY e.seq DESC LIMIT ?`, threadId, Math.min(limit, 100))) {
            let p = {};
            try {
                p = JSON.parse(e.payload_json);
            }
            catch { }
            items.push({ at: e.created_at, id: `TC${e.seq}`, kind: "tool", tool: p.tool, ok: p.ok !== false, durationMs: p.durationMs, bytes: p.bytes,
                errorKind: p.errorKind, cmdHash: p.cmdHash, runId: e.run_id, runModel: e.run_model, runStartedAt: e.run_started,
                runTokensIn: e.tokens_in, runTokensOut: e.tokens_out, runCostUsd: e.cost_usd, runStatus: e.run_status });
        }
        return items.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).slice(-limit);
    }
}
/** The ways to say Merge or Discard in so many words. */
function worktreeWords(answer) {
    const action = /^\s*(\w+)/.exec(answer)?.[1]?.toLowerCase() ?? "";
    return [action, `${action} it`, `yes, ${action}`, `yes, ${action} it`, `please ${action}`, `please ${action} it`, answer.trim()];
}
/** Only a leading action (after numbering/decorations) or an explicit bracketed kind signals permission. */
export function permissionChoice(label) {
    const allow = /^[\W\d_]*(allow|approve|yes)\b/i.test(label) || /\[allow(?:[ _-](once|always))?\]/i.test(label);
    const reject = /^[\W\d_]*(deny|block|reject|refuse|no)\b/i.test(label) || /\[reject(?:[ _-](once|always))?\]/i.test(label);
    if (allow && reject)
        return "conflict";
    if (allow)
        return "allow";
    if (reject)
        return "reject";
}
/** Translates an interpreted answer into the exact value a paused Pi dialog accepts. */
export function dialogResponse(decision, outcome, answer) {
    if (decision.rpc_method === "confirm") {
        if (outcome === "answered")
            throw new WireError("BAD_REQUEST", "This is a yes/no dialog: use outcome approved or declined");
        return { confirmed: outcome === "approved" };
    }
    if (decision.rpc_method === "select") {
        // Declines bypass the approval gate, so never submit a choice for them, even on older, misclassified dialogs.
        if (outcome !== "approved" && outcome !== "answered")
            return { cancelled: true };
        const options = JSON.parse(decision.options_json ?? "[]");
        let picked = options.find((o) => o.label.trim().toLowerCase() === answer.trim().toLowerCase());
        if (!picked && decision.kind === "permission") {
            const infos = options.map((o) => labelInfo(o.label));
            const variants = wordingVariants(answer);
            if (isPlainApproval(answer)) {
                const safe = safeAllow(infos);
                if (safe)
                    picked = options.find((o) => o.label === safe.label);
            }
            else {
                const selected = pickNamedOption(infos, variants);
                if (selected.conflict)
                    throw new WireError("BAD_REQUEST", "This option has conflicting permission labels");
                if (selected.candidate)
                    picked = options.find((o) => o.label === selected.candidate.label);
            }
        }
        if (!picked)
            throw new WireError("BAD_REQUEST", `answer must be one of: ${options.map((o) => o.label).join(" | ")}`);
        if (decision.kind === "permission") {
            const info = labelInfo(picked.label);
            const choice = info.choice;
            if (choice === "conflict" || info.scope === "conflict")
                throw new WireError("BAD_REQUEST", "This option has conflicting permission labels");
            if (outcome === "approved" && choice !== "allow")
                throw new WireError("BAD_REQUEST", "A permission approval must select an allow option");
        }
        return { value: picked.label };
    }
    return outcome === "declined" ? { cancelled: true } : { value: answer };
}
