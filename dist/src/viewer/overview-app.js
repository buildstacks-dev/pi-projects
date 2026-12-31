import path from "node:path";
import { fuzzyFilter, ScrollView, visibleWidth, VStack } from "@earendil-works/pi-tui";
import { projectPaths } from "../config/paths.js";
import { titleFrom } from "../protocol/relay.js";
import { BaseApp, Lines } from "./base-app.js";
import { accent, age, bold, check, chip, clip, cut, dim, error, muted, oneLine, paint, roomy, row, rule, scrollbar, selectedBg, size, STATE, styled, underline, warning, wrap } from "./style.js";
const VIEWS = ["threads", "context", "memory"];
const RESOLVED_SHOWN = 5;
/** Room on each side of an item: the selection bar and an indent on the left, a blank on the right. */
const LEFT = 3, RIGHT = 1;
/** Lines the progress block always leaves to the list. */
const LIST_MIN = 4;
/** Below this width a row has no room for the worktree mark; below the second, only for one detail. */
const WIDE = 64, SLIM = 40;
export class OverviewApp extends BaseApp {
    scope = "overview";
    view = "threads";
    /** Selection follows the item, never the row, so reordering cannot move it under the user's finger. */
    selected = {};
    filter = "";
    filtering = false;
    body = new Lines((width) => this.renderBody(width));
    scroll = new ScrollView(this.body, { primary: true, scrollbar: "auto", ...scrollbar });
    rows = new Map();
    reveal = false;
    progressHeight = 0;
    revealTimer;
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
        this.layout(new VStack([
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
        const short = !roomy(this.options.terminal.rows || 40);
        const ages = new Map();
        for (const t of s.threads) {
            const at = t.state === "waiting_user" ? s.decisions.find((d) => d.threadId === t.id)?.createdAt ?? t.lastActivityAt
                : t.state === "running" || t.state === "stopping" ? t.runStartedAt ?? t.lastActivityAt : t.state === "resolved" ? t.resolvedAt ?? t.lastActivityAt : t.state === "queued" ? null : t.lastActivityAt;
            if (at)
                ages.set(t.id, age(at));
        }
        const steps = (t) => (t.checklist ? `${t.checklist.items.filter((i) => i.status === "done").length}/${t.checklist.items.length}` : "");
        const widest = (texts) => Math.max(0, ...texts.map((text) => text.length));
        const idWidth = widest(s.threads.map((t) => t.id)), stepsWidth = widest(s.threads.map(steps)), ageWidth = widest([...ages.values()]);
        const item = (t, extra = {}, question) => ({
            key: t.id, threadId: t.id, search: `${t.id} ${t.title} ${STATE[t.state].label}`, ...extra,
            lines: (width, selected) => {
                const full = width + LEFT + RIGHT, needs = question !== undefined || t.state === "waiting_user", broken = t.state === "failed" || t.state === "interrupted", over = t.state === "resolved";
                const note = question ?? (broken ? t.lastError : t.state === "idle" || t.state === "stopped" || over ? null
                    : t.state === "queued" && t.dependsOn.some((d) => s.threads.find((x) => x.id === d)?.state !== "resolved") ? `Waits for ${t.dependsOn.join(", ")}`
                        : t.state === "running" && t.currentTool ? `▶ ${oneLine(t.currentTool)}${t.liveSubtitle ? ` · ${oneLine(t.liveSubtitle)}` : ""}`
                            : t.outsideAgent && (t.state === "running" || t.state === "queued") ? "No live progress" : t.liveSubtitle);
                const state = needs ? STATE.waiting_user : STATE[t.state];
                const title = selected || needs ? bold(oneLine(t.title)) : over ? muted(oneLine(t.title)) : oneLine(t.title);
                const icons = [full >= WIDE && t.worktree && ["planned", "ready", "kept"].includes(t.worktree.status) ? "⎇" : "", t.runningJobs ? `⚙ ${t.runningJobs}` : "",
                    t.toolCalls ? `⚒ ${t.toolCalls}${t.toolFailures ? `·${t.toolFailures}✗` : ""}` : ""].filter(Boolean).join("  ");
                const done = steps(t), when = ages.get(t.id) ?? "", quiet = selected ? muted : dim;
                const right = full < SLIM ? muted(done || when)
                    : !icons && !done && !when ? "" : [icons ? quiet(icons) : "", stepsWidth ? muted(done.padStart(stepsWidth)) : "", ageWidth ? quiet(when.padStart(ageWidth)) : ""].filter(Boolean).join("  ");
                const indent = " ".repeat(4 + idWidth);
                const style = needs ? (text) => text : broken ? error : muted;
                return [row(`${state.color(state.mark)} ${muted(t.id.padEnd(idWidth))}  ${title}`, right && ` ${right}`, width),
                    // What the user has to read is shown in full when it can be; live notes keep to one line.
                    ...(note ? (needs || broken ? clip(style(oneLine(note)), width, indent, short ? 2 : 3) : [cut(`${indent}${style(oneLine(note))}`, width)]) : [])];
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
        const newest = this.filter ? [] : [...s.artifacts].sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
        const owner = (a) => a.producerThreadId ?? "You";
        const ownerWidth = widest(newest.map(owner)), madeWidth = widest(newest.map((a) => age(a.createdAt)));
        const recent = newest.map((a) => ({
            ...this.fileItem(a), lines: (width, selected) => [row(selected ? bold(oneLine(a.title)) : oneLine(a.title), (selected ? muted : dim)(`${owner(a).padEnd(ownerWidth)}  ${age(a.createdAt).padStart(madeWidth)}`), width)],
        }));
        const resolved = of("resolved").sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0));
        const deliveries = this.deliveryItems();
        return [
            { title: "Deliveries", count: deliveries.length, items: deliveries },
            { title: "! Needs you", loud: true, count: needs.length, items: needs },
            { title: "To retry", count: of("failed", "interrupted").length, items: of("failed", "interrupted").map((t) => item(t)) },
            { title: "Working", count: of("running", "stopping").length, items: of("running", "stopping").map((t) => item(t)) },
            { title: "Queued", count: of("queued").length, items: of("queued").map((t) => item(t)) },
            { title: "Idle", count: of("idle", "stopped").length, items: of("idle", "stopped").sort((a, b) => b.lastActivityAt - a.lastActivityAt).map((t) => item(t)) },
            { title: "Recent files", count: s.artifacts.length, right: "c all files", items: recent },
            { title: "Resolved", count: resolved.length, items: (this.filter ? resolved : resolved.slice(0, RESOLVED_SHOWN)).map((t) => item(t)), note: !this.filter && resolved.length > RESOLVED_SHOWN ? `${resolved.length - RESOLVED_SHOWN} older, press / to find them` : undefined },
        ].filter((section) => section.items.length);
    }
    /** One compact row per active delivery, above its threads, using the user's phase names. */
    deliveryItems() {
        const orders = (this.snapshot?.workOrders ?? []).filter((o) => !["done", "stopped", "failed"].includes(o.status));
        const marks = { working: "●", checking: "●", reviewing: "●", fixing: "●", waiting_user: "!", paused: "‖" };
        return orders.map((o) => ({
            key: `delivery:${o.id}`, search: `${o.id} ${o.title} ${o.status} ${o.phaseName} ${o.phases.map((p) => p.name).join(" ")}`,
            lines: (width) => {
                const full = width + LEFT + RIGHT;
                const mark = marks[o.status] ?? "●";
                const status = o.status === "waiting_user" ? "needs you" : o.status;
                const names = o.phases.map((p) => (p.name === o.phaseName ? accent(bold(oneLine(p.name))) : oneLine(p.name)));
                const phases = names.join(muted(" → "));
                const title = oneLine(o.title);
                if (full < SLIM)
                    return [cut(`${warning(mark)} ${muted(o.id)} ${bold(status)}`, width), cut(`  ${phases}`, width)];
                if (full < WIDE)
                    return [row(`${warning(mark)} ${muted(o.id)}  ${phases}`, muted(o.roundsLimit ? `${o.round}/${o.roundsLimit}` : ""), width)];
                return [row(`${warning(mark)} ${muted(o.id)}  ${phases}  ${muted(title)}`, muted(o.roundsLimit ? `${status} ${o.round}/${o.roundsLimit}` : status), width)];
            },
        }));
    }
    fileItem(a) {
        const owner = a.producerKind === "worker" ? a.producerThreadId ?? "worker" : "You";
        return {
            key: a.id, artifact: a, file: a.path ?? undefined, search: `${a.title} ${owner} ${a.sourcePath ?? ""}`,
            lines: (width, selected) => [
                row(`${a.pinned ? accent("★ ") : ""}${selected ? bold(oneLine(a.title)) : oneLine(a.title)}`, (selected ? muted : dim)(`${owner}${a.version > 1 ? ` · v${a.version}` : ""} · ${size(a.sizeBytes)} · ${age(a.createdAt)}`), width),
                ...(a.snippet ? [cut(`  ${muted(oneLine(a.snippet))}`, width)] : []),
            ],
        };
    }
    plain(key, label, right, file) {
        return { key, file, search: `${label} ${right}`, lines: (width, selected) => [row(selected ? bold(oneLine(label)) : oneLine(label), (selected ? muted : dim)(right), width)] };
    }
    contextSections() {
        const s = this.snapshot;
        const pinned = s.artifacts.filter((a) => a.pinned);
        return [
            { title: "Instructions", items: [this.plain("instructions", "project-instructions.md", "Enter to edit", projectPaths(this.options.projectsRoot, this.options.projectId).instructions)] },
            { title: "Pinned", count: pinned.length, items: pinned.map((a) => this.fileItem(a)) },
            { title: "Folders", items: [s.project.workspaceRoot, ...s.project.allowedRoots].map((dir, i) => this.plain(`dir:${dir}`, path.basename(dir) || dir, i ? path.dirname(dir) : "default", dir)) },
            { title: "All files", count: s.artifacts.length, items: s.artifacts.filter((a) => !a.pinned).sort((a, b) => b.createdAt - a.createdAt).map((a) => this.fileItem(a)), note: s.artifacts.length ? undefined : "Press + to add a file or folder" },
        ].filter((section) => section.items.length || section.note);
    }
    memorySections() {
        const notes = this.snapshot.memory;
        return [{ title: "Notes", count: notes.length, items: notes.map((m) => this.plain(m.slug, m.title, age(m.updatedAt), m.path)), note: notes.length ? undefined : "Decisions and facts the agents save appear here" }];
    }
    // Rendering -------------------------------------------------------------------------------------------------------------------------------
    renderHeader(full) {
        const s = this.snapshot, width = Math.max(8, full - 2);
        const active = s?.threads.filter((t) => t.state === "running").length ?? 0;
        const waiting = s ? s.decisions.length + s.threads.filter((t) => t.state === "waiting_user" && !s.decisions.some((d) => d.threadId === t.id)).length : 0;
        const counts = [waiting ? warning(`${waiting} need${waiting === 1 ? "s" : ""} you`) : "", active && (!waiting || full >= SLIM) ? muted(`${active} working`) : ""].filter(Boolean).join(muted(" · "));
        const tabs = VIEWS.map((v) => { const name = v[0].toUpperCase() + v.slice(1); return v === this.view ? accent(bold(underline(name))) : muted(name); }).join(full >= SLIM ? "   " : " ");
        if (this.cramped())
            return [row(bold(oneLine(s?.project.name ?? "")), counts, width), rule("─".repeat(width))].map((line) => ` ${line}`);
        const searching = this.filtering || !!this.filter;
        const lines = [row(bold(oneLine(s?.project.name ?? "")), counts, width), row(tabs, full >= SLIM && !searching ? dim("/ find") : "", width)];
        if (searching)
            lines.push(row(`${accent("/")} ${this.filter}${this.filtering ? "▏" : ""}`, muted("Esc clears"), width));
        const spaced = roomy(this.options.terminal.rows || 40);
        const progress = this.renderProgress(width, lines.length + (spaced ? 1 : 0) + 1);
        if (progress.length && spaced)
            lines.push("");
        return [...lines, ...progress, rule("─".repeat(width))].map((line) => ` ${line}`);
    }
    /**
     * The coordinator's top-level progress block, at the top of every Overview view. Empty when there are no items.
     * Its height is capped to leave rows for the thread list, and items wrap in narrow panes.
     */
    renderProgress(width, around) {
        const items = this.snapshot?.progress?.items ?? [];
        if (!items.length) {
            if (this.progressHeight) {
                this.progressHeight = 0;
                this.reveal = true;
                clearTimeout(this.revealTimer);
                // The scroll view learns its new height after this render; reveal the selection once it has.
                this.revealTimer = setTimeout(() => { this.reveal = true; this.render(); }, 0);
            }
            return [];
        }
        const done = items.filter((item) => item.status === "done").length;
        const rows = this.options.terminal.rows || 40;
        // Keep a few lines for the thread list under the rest of the header.
        const maxLines = Math.min(12, Math.max(0, rows - around - this.footer.render(width + 2).length - LIST_MIN));
        const lines = maxLines ? this.progressLines(items, width, done, maxLines) : [];
        if (lines.length !== this.progressHeight) {
            this.progressHeight = lines.length;
            if (this.snapshot) {
                this.reveal = true;
                clearTimeout(this.revealTimer);
                // The scroll view learns its new height after this render; reveal the selection once it has.
                this.revealTimer = setTimeout(() => { this.reveal = true; this.render(); }, 0);
            }
        }
        return lines;
    }
    progressLines(items, width, done, maxLines) {
        const inProgress = items.findIndex((item) => item.status === "in_progress");
        const next = items.findIndex((item) => item.status !== "done");
        const active = inProgress >= 0 ? inProgress : next >= 0 ? next : 0;
        const heading = row(muted("Progress"), muted(`${done} of ${items.length}`), width);
        const labelOf = (item) => (item.status === "done" ? muted(oneLine(item.text)) : oneLine(item.text));
        const linkOf = (item) => (item.threadId ? dim(`  ${item.threadId}`) : "");
        if (maxLines === 1) {
            const item = items[active];
            const hidden = items.length - 1;
            return [cut(`${muted("Progress")} ${muted(`${done}/${items.length}`)}  ${check(item.status)} ${labelOf(item)}${linkOf(item)}${hidden ? muted(`  +${hidden}`) : ""}`, width)];
        }
        const full = items.map((item) => this.progressItemLines(item, width, Infinity));
        if (1 + full.reduce((sum, lines) => sum + lines.length, 0) <= maxLines)
            return [heading, ...full.flat()];
        // Not everything fits. Keep the active item, then the next items and nearby earlier ones, one line each when space is tight.
        const compact = maxLines === 2;
        const itemBudget = maxLines - 1 - (compact ? 0 : 1);
        const chosen = new Map();
        let used = 0;
        const add = (index, cap) => {
            if (chosen.has(index))
                return;
            const limit = Math.min(cap, itemBudget - used);
            if (limit < 1)
                return;
            const lines = this.progressItemLines(items[index], width, limit);
            chosen.set(index, { lines, cap: limit });
            used += lines.length;
        };
        add(active, Math.min(2, itemBudget));
        for (let i = active + 1; i < items.length; i++)
            add(i, 1);
        for (let i = active - 1; i >= 0; i--)
            add(i, 1);
        const hidden = items.length - chosen.size;
        if (!hidden) {
            // Every item is present, so no overflow line is needed; give any spare lines to the active item first, then the others.
            const order = [active, ...Array.from({ length: items.length }, (_, i) => i).filter((i) => i !== active)];
            let spare = maxLines - 1 - used;
            for (const index of order) {
                if (spare <= 0)
                    break;
                const entry = chosen.get(index);
                if (!entry)
                    continue;
                const want = Math.min(spare, full[index].length - entry.lines.length);
                if (want <= 0)
                    continue;
                const before = entry.lines.length;
                entry.cap += want;
                entry.lines = this.progressItemLines(items[index], width, entry.cap);
                spare -= entry.lines.length - before;
            }
            const sorted = [...chosen.entries()].sort((a, b) => a[0] - b[0]);
            return [heading, ...sorted.flatMap(([, entry]) => entry.lines)];
        }
        const sorted = [...chosen.entries()].sort((a, b) => a[0] - b[0]);
        if (compact) {
            if (!sorted.length)
                return [heading, row("", muted(`+${hidden} more`), width)];
            const item = items[sorted[0][0]];
            const line = row(`  ${check(item.status)} ${labelOf(item)}${linkOf(item)}`, muted(`+${hidden} more`), width);
            return [heading, line];
        }
        return [heading, ...sorted.flatMap(([, entry]) => entry.lines), muted(`  … ${hidden} more`)];
    }
    progressItemLines(item, width, maxRows = 2) {
        const label = item.status === "done" ? muted(oneLine(item.text)) : oneLine(item.text);
        const link = item.threadId ? dim(item.threadId) : "", room = Math.max(8, width - 4 - (link ? visibleWidth(link) + 2 : 0));
        const wrapped = wrap(label, room), shown = wrapped.slice(0, maxRows);
        if (wrapped.length > maxRows && shown.length)
            shown[shown.length - 1] = cut(`${shown.at(-1)}…`, room);
        return shown.map((line, index) => (index ? `    ${line}` : row(`  ${check(item.status)} ${line}`, link, width)));
    }
    renderBody(width) {
        this.rows.clear();
        if (!this.snapshot)
            return [];
        const inner = Math.max(8, width - LEFT - RIGHT), spaced = roomy(this.options.terminal.rows || 40);
        const lines = spaced ? [""] : [];
        const sections = this.sections();
        const items = sections.flatMap((s) => s.items);
        const current = this.currentItem(items)?.key;
        for (const section of sections) {
            const count = section.count === undefined ? "" : `  ${section.count}`;
            lines.push(` ${row(section.loud ? `${chip(section.title)}${warning(bold(count))}` : muted(`${section.title}${count}`), section.right ? dim(section.right) : "", width - 2)}`);
            for (const item of section.items) {
                const selected = item.key === current;
                const drawn = item.lines(inner, selected).map((line) => (selected ? paint(`${accent("▌")}${" ".repeat(LEFT - 1)}${line}`, width, selectedBg()) : `${" ".repeat(LEFT)}${line}`));
                this.rows.set(item.key, { top: lines.length, height: drawn.length });
                lines.push(...drawn);
            }
            if (section.note)
                lines.push(`${" ".repeat(LEFT)}${muted(section.note)}`);
            lines.push("");
        }
        if (this.view === "threads" && !this.snapshot.threads.length && !this.filter)
            lines.push(...wrap(styled("No threads yet. Ask for something in project chat, or press + to start one.", muted), width - 1, " "));
        if (this.reveal && current) {
            this.reveal = false;
            const at = this.rows.get(current);
            const top = this.scroll.scrollTop, height = this.scroll.viewportHeight;
            if (at.top < top || at.height >= height)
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
    hints(narrow) {
        const item = this.view === "threads" ? this.currentItem() : undefined;
        const thread = item?.threadId ? this.snapshot?.threads.find((t) => t.id === item.threadId) : undefined;
        const browse = [["/", "find"], ["Tab", "next view"], ["q", "close"]];
        if (item?.artifact)
            return [["Enter", "open"], ["p", item.artifact.pinned ? "unpin" : "pin"], ["c", "all files"], ...browse, ["+", "new thread"]];
        if (this.view === "context")
            return [["Enter", "open"], ["p", "pin"], ["+", "add"], ...browse];
        if (this.view === "memory")
            return [["Enter", "open"], ...browse];
        if (!thread)
            return [["+", "new thread"], ...browse];
        const asks = this.snapshot.decisions.some((d) => d.threadId === thread.id);
        return [["Enter", narrow ? "open" : "open tab"], ...(asks ? [["a", "answer"]] : []), ["r", "reply"], ...this.stateKeys(thread, "x"), ...browse, ["+", "new thread"], ["q", "close"]];
    }
    helpGroups() {
        const project = this.snapshot?.project;
        return [
            { title: "Move", keys: [["↑ ↓", "select, also j and k"], ["Tab", "next view, Shift+Tab goes back"], ["1 2 3", "Threads, Context, Memory"], ["/", "find"], ["Esc", "back, or clear the search"]] },
            { title: "Selected thread", keys: [["Enter", "open its tab, also w"], ["a", "answer its question"], ["r", "reply to it"], ["x", "stop it"], ["D", "resolve it"], ["R", "reopen or run again"], ["l", "open its log"]] },
            { title: "Project", keys: [["+", "new thread, file or folder, also ="], ["c", "all files"], ["Enter", "open the selected file, also o, e"], ["p", "pin or unpin the selected file"], ["L", "open all logs"], ["E", "choose the log editor"], ["q", "close this pane, also Ctrl+C"]] },
            this.marks(),
            ...(project ? [{ title: "New threads use", text: [`${project.defaultModel ?? "Pi's default model"} · ${project.defaultThinking}`, "Change it with /project model in chat"] }] : []),
        ];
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
