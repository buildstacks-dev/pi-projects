import path from "node:path";
import { fuzzyFilter, ScrollView, truncateToWidth, VStack } from "@earendil-works/pi-tui";
import { projectPaths } from "../config/paths.js";
import { titleFrom } from "../protocol/relay.js";
import { BaseApp, Lines } from "./base-app.js";
import { age, bold, cyan, dim, green, inverse, oneLine, red, row, size, STATE, wrap, yellow } from "./style.js";
const CHECK = { done: green("✓"), in_progress: cyan("✱"), pending: dim("○") };
const VIEWS = ["threads", "context", "memory"];
const RESOLVED_SHOWN = 5;
export class OverviewApp extends BaseApp {
    scope = "overview";
    view = "threads";
    /** Selection follows the item, never the row, so reordering cannot move it under the user's finger. */
    selected = {};
    filter = "";
    filtering = false;
    body = new Lines((width) => this.renderBody(width));
    scroll = new ScrollView(this.body, { primary: true, scrollbar: "auto" });
    rows = new Map();
    reveal = false;
    constructor(options) {
        super(options);
        this.body.handleMouse = (event) => {
            if (event.type !== "press" || event.button !== "left")
                return undefined;
            for (const [key, at] of this.rows)
                if (event.y >= at.top && event.y < at.top + at.height) {
                    this.selected[this.view] = key;
                    this.render();
                    return { handled: true };
                }
            return undefined;
        };
        this.tui.setLayoutRoot(new VStack([
            { component: new Lines((width) => this.renderHeader(width)), shrink: 0 }, { component: this.scroll, grow: 1, shrink: 1, basis: 0, minSize: 1 }, { component: this.footer, shrink: 0 },
        ]));
    }
    async load(_client) {
        this.options.terminal.setTitle(`Overview · ${oneLine(this.snapshot.project.name)}`);
    }
    // Content ---------------------------------------------------------------------------------------------------------------------------
    sections() {
        const sections = this.view === "threads" ? this.threadSections() : this.view === "context" ? this.contextSections() : this.memorySections();
        if (!this.filter)
            return sections;
        const hits = fuzzyFilter(sections.flatMap((s) => s.items), this.filter, (item) => item.search);
        return [{ title: `${hits.length} match${hits.length === 1 ? "" : "es"}`, items: hits }];
    }
    threadSections() {
        const s = this.snapshot;
        const item = (t, extra = {}, subtitle) => ({
            key: t.id, threadId: t.id, search: `${t.id} ${t.title} ${STATE[t.state].label}`, ...extra,
            lines: (width, selected) => {
                const done = t.checklist ? `${t.checklist.items.filter((i) => i.status === "done").length}/${t.checklist.items.length}` : "";
                const note = subtitle ?? (t.state === "failed" || t.state === "interrupted" ? t.lastError : t.state === "idle" || t.state === "stopped" || t.state === "resolved" ? null
                    : t.state === "queued" && t.dependsOn.some((d) => s.threads.find((x) => x.id === d)?.state !== "resolved") ? `Waits for ${t.dependsOn.join(", ")}` : t.liveSubtitle);
                const head = `${STATE[t.state].color(STATE[t.state].mark)} ${bold(t.id)}  ${oneLine(t.title)}`;
                const right = [t.worktree && ["planned", "ready", "kept"].includes(t.worktree.status) ? "⎇" : "", t.runningJobs ? `⚙${t.runningJobs}` : "", done, t.state === "idle" || t.state === "resolved" ? age(t.lastActivityAt) : ""].filter(Boolean).join(" ");
                return [row(mark(selected) + head, dim(right), width), ...(note ? [row(`       ${dim(oneLine(note))}`, "", width)] : [])];
            },
        });
        const of = (...states) => s.threads.filter((t) => states.includes(t.state));
        const needs = s.decisions.map((d) => {
            const t = s.threads.find((x) => x.id === d.threadId);
            return item(t, { key: d.id, decisionId: d.id, search: `${t.id} ${t.title} ${d.question}` }, d.question);
        });
        for (const t of of("waiting_user"))
            if (!s.decisions.some((d) => d.threadId === t.id))
                needs.push(item(t));
        // The newest files, in short. All of them are in Context.
        const recent = this.filter ? [] : [...s.artifacts].sort((a, b) => b.createdAt - a.createdAt).slice(0, 3).map((a) => ({
            ...this.fileItem(a), lines: (width, selected) => [row(`${mark(selected)}📄 ${oneLine(a.title)}`, dim(`${a.producerThreadId ?? "You"} · ${age(a.createdAt)}`), width)],
        }));
        const resolved = of("resolved").sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0));
        return [
            { title: `Artifacts (${s.artifacts.length})`, right: "[c] all", items: recent },
            { title: yellow(`! NEEDS YOU (${needs.length})`), items: needs },
            { title: red(`✗ TO RETRY (${of("failed", "interrupted").length})`), items: of("failed", "interrupted").map((t) => item(t)) },
            { title: `● WORKING (${of("running", "stopping").length})`, items: of("running", "stopping").map((t) => item(t)) },
            { title: `◌ QUEUED (${of("queued").length})`, items: of("queued").map((t) => item(t)) },
            { title: `○ IDLE (${of("idle", "stopped").length})`, items: of("idle", "stopped").sort((a, b) => b.lastActivityAt - a.lastActivityAt).map((t) => item(t)) },
            { title: `✓ RESOLVED (${resolved.length})`, items: (this.filter ? resolved : resolved.slice(0, RESOLVED_SHOWN)).map((t) => item(t)), note: !this.filter && resolved.length > RESOLVED_SHOWN ? `${resolved.length - RESOLVED_SHOWN} older, use / to find` : undefined },
        ].filter((section) => section.items.length);
    }
    fileItem(a) {
        const owner = a.producerKind === "worker" ? a.producerThreadId ?? "worker" : "You";
        return {
            key: a.id, artifact: a, file: a.path ?? undefined, search: `${a.title} ${owner} ${a.sourcePath ?? ""}`,
            lines: (width, selected) => [
                row(`${mark(selected)}${a.mimeType.startsWith("image/") ? "🖼" : "📄"} ${a.pinned ? yellow("★ ") : ""}${oneLine(a.title)}`, dim(`${owner}${a.version > 1 ? ` · v${a.version}` : ""} · ${size(a.sizeBytes)} · ${age(a.createdAt)}`), width),
                ...(a.snippet ? [row(`     ${dim(oneLine(a.snippet))}`, "", width)] : []),
            ],
        };
    }
    plain(key, icon, label, right, file) {
        return { key, file, search: `${label} ${right}`, lines: (width, selected) => [row(`${mark(selected)}${icon} ${oneLine(label)}`, dim(right), width)] };
    }
    contextSections() {
        const s = this.snapshot;
        const pinned = s.artifacts.filter((a) => a.pinned);
        return [
            { title: "Instructions", items: [this.plain("instructions", "✎", "project-instructions.md", "Enter to edit", projectPaths(this.options.projectsRoot, this.options.projectId).instructions)] },
            { title: `Pinned (${pinned.length})`, items: pinned.map((a) => this.fileItem(a)) },
            { title: "Folders", items: [s.project.workspaceRoot, ...s.project.allowedRoots].map((dir, i) => this.plain(`dir:${dir}`, "📁", path.basename(dir) || dir, i ? path.dirname(dir) : "default", dir)) },
            { title: `All files (${s.artifacts.length})`, items: s.artifacts.filter((a) => !a.pinned).sort((a, b) => b.createdAt - a.createdAt).map((a) => this.fileItem(a)), note: s.artifacts.length ? undefined : "Press + to add a file or folder" },
        ].filter((section) => section.items.length || section.note);
    }
    memorySections() {
        const notes = this.snapshot.memory;
        return [{ title: `Notes (${notes.length})`, items: notes.map((m) => this.plain(m.slug, "•", m.title, age(m.updatedAt), m.path)), note: notes.length ? undefined : "Decisions and facts the agents save appear here" }];
    }
    // Rendering -------------------------------------------------------------------------------------------------------------------------------
    renderHeader(width) {
        const s = this.snapshot;
        const active = s?.threads.filter((t) => t.state === "running").length ?? 0;
        const tabs = VIEWS.map((v) => { const name = v[0].toUpperCase() + v.slice(1); return v === this.view ? inverse(` ${name} `) : dim(` ${name} `); }).join(" ");
        const search = this.filtering || this.filter ? `${cyan("/")} ${this.filter}${this.filtering ? "▏" : dim("  Esc clears")}` : dim(`/ search ${this.view}…`);
        const model = s ? `${s.project.defaultModel ?? "Pi's default model"} · ${s.project.defaultThinking}` : "";
        return [row(bold(`OVERVIEW · ${oneLine(s?.project.name ?? "")}`), active ? `${active} active` : "", width), row(dim("Default model"), dim(model), width), tabs, search, ...this.renderProgress(width), dim("─".repeat(width))];
    }
    /**
     * The coordinator's top-level progress block, at the top of every Overview view. Empty when there are no items.
     * Its height is capped to leave rows for the thread list, and items wrap in narrow panes.
     */
    renderProgress(width) {
        const items = this.snapshot?.progress?.items ?? [];
        if (!items.length)
            return [];
        const done = items.filter((item) => item.status === "done").length;
        const rows = this.options.terminal.rows || 40;
        // Title, model, tabs, search and separator take 5 lines. Keep at least 3 lines for the thread list.
        const maxLines = Math.min(12, Math.max(0, rows - 5 - this.footer.render(width).length - 3));
        if (!maxLines)
            return [];
        const current = items.find((item) => item.status === "in_progress") ?? items.find((item) => item.status !== "done") ?? items[0];
        if (maxLines === 1) {
            const label = current.status === "done" ? dim(oneLine(current.text)) : oneLine(current.text);
            return [truncateToWidth(`${bold("PROGRESS")} ${dim(`${done}/${items.length}`)}  ${CHECK[current.status]} ${label}${current.threadId ? dim(`  ${current.threadId}`) : ""}`, width)];
        }
        const lines = [row(bold("PROGRESS"), dim(`${done}/${items.length} done`), width)];
        let shown = 0;
        for (const item of items) {
            const itemLines = this.progressItemLines(item, width);
            const remaining = items.length - shown;
            if (lines.length + itemLines.length + (remaining > 1 ? 1 : 0) > maxLines)
                break;
            lines.push(...itemLines);
            shown++;
        }
        const more = items.length - shown;
        if (more > 0) {
            if (lines.length < maxLines)
                lines.push(dim(`  … ${more} more`));
            else
                lines[lines.length - 1] = dim(`  … ${more + 1} more`);
        }
        return lines;
    }
    progressItemLines(item, width) {
        const label = item.status === "done" ? dim(oneLine(item.text)) : oneLine(item.text);
        const link = item.threadId ? dim(`  ${item.threadId}`) : "";
        const wrapped = wrap(`${label}${link}`, Math.max(8, width - 4), "", Infinity);
        return wrapped.map((line, index) => `${index === 0 ? `  ${CHECK[item.status]} ` : "    "}${line}`);
    }
    renderBody(width) {
        this.rows.clear();
        if (!this.snapshot)
            return [];
        const lines = [];
        const sections = this.sections();
        const items = sections.flatMap((s) => s.items);
        const current = this.currentItem(items)?.key;
        for (const section of sections) {
            lines.push(section.right ? row(bold(section.title), dim(section.right), width) : bold(section.title));
            for (const item of section.items) {
                const drawn = item.lines(width, item.key === current);
                this.rows.set(item.key, { top: lines.length, height: drawn.length });
                lines.push(...drawn);
            }
            if (section.note)
                lines.push(dim(`  ${section.note}`));
            lines.push("");
        }
        if (this.view === "threads" && !this.snapshot.threads.length && !this.filter)
            lines.push(...wrap(dim("No threads yet. Ask for something in project chat, or press + to start one."), width));
        if (this.reveal && current) {
            this.reveal = false;
            const at = this.rows.get(current);
            const top = this.scroll.scrollTop, height = this.scroll.viewportHeight;
            if (at.top < top)
                this.scroll.scrollTo(Math.max(0, at.top - 1));
            else if (at.top + at.height > top + height)
                this.scroll.scrollTo(at.top + at.height - height);
        }
        return lines;
    }
    currentItem(items = this.snapshot ? this.sections().flatMap((s) => s.items) : []) {
        const wanted = this.selected[this.view];
        const found = items.find((i) => i.key === wanted)
            // An answered question leaves the list; stay on its thread.
            ?? items.find((i) => i.threadId && i.threadId === this.lastThread);
        // Threads come first in their own view, though files are listed above them.
        const item = found ?? (this.view === "threads" ? items.find((i) => i.threadId) : undefined) ?? items[0];
        // A file nobody chose is only a stand-in until there is a thread.
        if (item && (found || !item.artifact || this.view !== "threads")) {
            this.selected[this.view] = item.key;
            if (this.view === "threads")
                this.lastThread = item.threadId;
        }
        return item;
    }
    lastThread;
    hints(width) {
        const item = this.view === "threads" ? this.currentItem() : undefined;
        const thread = item?.threadId ? this.snapshot?.threads.find((t) => t.id === item.threadId) : undefined;
        const keys = item?.artifact ? ["[Enter] open", "[p] pin", "[c] all files", "[Tab] view", "[+] new", "[/] find", "[q] close"]
            : this.view === "threads"
                ? ["[Enter] tab", "[a] answer", "[r] reply", "[l] log", "[L] all logs", ...this.stateKeys(thread, "x"), "[Tab] view", "[+] new", "[/] find", "[q] close"]
                : this.view === "context" ? ["[Enter] open", "[p] pin", "[+] add", "[Tab] view", "[/] find", "[q] close"] : ["[Enter] open", "[Tab] view", "[/] find", "[q] close"];
        return wrap(keys.join("  "), width);
    }
    // Keys ----------------------------------------------------------------------------------------------------------------------------------------
    capturesText() { return this.filtering; }
    back() { this.filtering = false; this.filter = ""; }
    show(view) { this.view = view; this.filter = ""; this.filtering = false; this.scroll.scrollToStart(); this.reveal = true; }
    move(step) {
        const items = this.sections().flatMap((s) => s.items);
        if (!items.length)
            return;
        const at = items.findIndex((i) => i.key === this.currentItem(items)?.key);
        const next = items[Math.min(items.length - 1, Math.max(0, at + step))];
        this.selected[this.view] = next.key;
        if (next.threadId)
            this.lastThread = next.threadId;
        this.reveal = true;
    }
    key(key) {
        if (!this.snapshot)
            return;
        if (this.filtering && key.length === 1) {
            this.filter += key;
            return;
        }
        if (this.filtering && key === "backspace") {
            this.filter = [...this.filter].slice(0, -1).join("");
            return;
        }
        if (this.filtering && key === "enter") {
            this.filtering = false;
            if (!this.filter)
                return;
        }
        const item = this.currentItem();
        const thread = item?.threadId ? this.snapshot.threads.find((t) => t.id === item.threadId) : undefined;
        switch (key) {
            case "up":
            case "k": return this.move(-1);
            case "down":
            case "j": return this.move(1);
            case "tab": return this.show(VIEWS[(VIEWS.indexOf(this.view) + 1) % 3]);
            case "shift+tab": return this.show(VIEWS[(VIEWS.indexOf(this.view) + 2) % 3]);
            case "1":
            case "2":
            case "3": return this.show(VIEWS[Number(key) - 1]);
            case "c": return this.show("context");
            case "/":
                this.filtering = true;
                return;
            case "enter":
            case "w":
            case "o":
            case "e":
                if (thread && (key === "enter" || key === "w"))
                    this.visit(thread.id);
                else if (item?.file)
                    this.openFile(item.file, item.key === "instructions");
                return;
            case "r":
                if (thread)
                    this.reply(thread.id, thread.title);
                return;
            case "a": {
                if (item?.artifact)
                    return;
                const decision = this.snapshot.decisions.find((d) => d.id === item?.decisionId) ?? this.snapshot.decisions.find((d) => d.threadId === thread?.id);
                if (decision)
                    this.answer(decision);
                else
                    this.say(thread ? `${thread.id} has no open question` : "Nothing is waiting for you");
                return;
            }
            case "l":
                if (thread)
                    this.openLogs(thread.id);
                return;
            case "L": return this.openLogs();
            case "E": return this.chooseEditor();
            case "x":
                if (thread)
                    this.stopThread(thread.id);
                return;
            case "D":
                if (thread && !item?.artifact)
                    this.resolveThread(thread);
                return;
            case "R":
                if (thread && !item?.artifact)
                    this.reopenOrRetry(thread);
                return;
            case "p":
                if (item?.artifact) {
                    const { id } = item.artifact;
                    this.act(() => this.request("pin_artifact", { artifactId: id }));
                }
                return;
            case "+":
            case "=":
                if (this.view === "memory")
                    return;
                if (this.view === "context")
                    this.edit("add", "Add a file or folder (path)", async (text) => {
                        const result = await this.request("attach_context", { path: this.expand(text), userInitiated: true });
                        this.say(result.kind === "folder" ? `Linked ${result.path}` : `Added ${result.title}`);
                    });
                else
                    this.edit("new", "New thread: what should it do?", async (text) => {
                        const { messageId } = await this.request("record_chat_message", { author: "user", text });
                        const { threadId } = await this.request("start_task", { title: titleFrom(text), brief: text, citedMessageIds: [messageId] });
                        this.selected.threads = this.lastThread = threadId;
                        this.say(`Started ${threadId}`);
                    });
        }
    }
    expand(input) {
        const text = input.replace(/^(["'])(.*)\1$/, "$2");
        return text === "~" || text.startsWith("~/") ? path.join(process.env.HOME ?? "/", text.slice(1)) : path.resolve(this.snapshot.project.workspaceRoot, text);
    }
}
const mark = (selected) => (selected ? cyan("❯ ") : "  ");
