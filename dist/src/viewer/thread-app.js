import { CURSOR_MARKER, Editor, HStack, Markdown, truncateToWidth, visibleWidth, VStack } from "@earendil-works/pi-tui";
import { BaseApp, hintLine, Lines } from "./base-app.js";
import { formatSelectionComment, selectionLines } from "./comment.js";
import { accent, added, age, bold, check, chip, clean, clip, cut, dim, duration, editorTheme, EMOJI, error, italic, markdownTheme, muted, oneLine, output, paint, panelBg, peer, removed, roomy, row, rule, scrollbar, size, STATE, styled, success, thinking, warning, wrap } from "./style.js";
export { formatSelectionComment } from "./comment.js";
const SPLIT_WIDTH = 120, CHECKLIST_SHOWN = 4, OUTPUT_SHOWN = 6, STREAM_KEPT = 400;
const LIVE_MIN = 30, MAIN_MIN = 40, STEP = 4;
export class ThreadApp extends BaseApp {
    scope;
    threadId;
    detail;
    detailed = false;
    expanded = false;
    stream = [];
    stats;
    job;
    pendingJob;
    /** Tool-span waterfall over the recorded tool calls, and the span opened from it. */
    waterfall = false;
    spanCursor = 0;
    span;
    /** Markdown is parsed once per item and width, so live updates stay cheap in long threads. */
    cache = new Map();
    lastWidth = 0;
    /** Where comments added with c sit in the reply draft. The draft itself is the only text sent. */
    commentSpans = [];
    spanText = "";
    spanSyncPending = false;
    sending = [];
    constructor(options) {
        super(options);
        this.scope = this.threadId = options.threadId.toUpperCase();
        this.clockMs = 1000;
        const pane = (build) => this.selectablePane(build, { follow: "end", primary: true, scrollbar: "auto", ...scrollbar });
        // One blank column on each side keeps the text off the edges and the divider.
        this.main = pane((width) => { const w = Math.max(8, width - 2); return (this.job ? this.renderJob(w) : this.span ? this.renderSpan(w) : this.waterfall ? this.renderWaterfall(w) : [...this.renderTimeline(w), ...this.renderSteps(w)]).map((line) => ` ${line}`); });
        this.live = pane((width) => { const w = Math.max(8, width - 2); return this.shade([...this.renderStream(w), ...(this.split() ? [] : this.renderSteps(w))], width); });
        this.divider = new Lines(() => Array.from({ length: this.options.terminal.rows }, () => (this.dragging ? accent("┃") : rule("│"))));
        this.divider.handleMouse = (event) => {
            if (event.type === "press" && event.button === "left") {
                this.dragging = true;
                return { capture: true, render: true };
            }
            if (event.type === "drag" && this.dragging) {
                this.resize(this.options.terminal.columns - event.screenX - 1);
                return { handled: true, render: true };
            }
            if (event.type === "release" && this.dragging) {
                this.dragging = false;
                this.saveShare();
                return { handled: true, render: true };
            }
            return undefined;
        };
        this.loadShare();
        this.layout(new VStack([
            // The header is laid out first, so the columns below always match the current width.
            { component: new Lines((width) => { this.arrange(width); return this.renderHeader(width); }), shrink: 0 },
            { component: this.columns, grow: 1, shrink: 1, basis: 0, minSize: 1 },
            { component: new Lines((width) => this.renderCards(width)), shrink: 0 },
            { component: this.footer, shrink: 0 },
        ]));
    }
    restyled() { this.cache.clear(); }
    // Columns -------------------------------------------------------------------------------------------------------------------------------
    columns = new HStack();
    main;
    live;
    divider;
    arranged = "";
    share = 0.4;
    dragging = false;
    loadShare() {
        const { liveShare } = this.settings();
        if (liveShare > 0 && liveShare < 1)
            this.share = liveShare;
    }
    saveShare() { this.remember({ liveShare: this.share }); }
    split() { return this.detailed && this.options.terminal.columns >= SPLIT_WIDTH; }
    liveWidth(total) { return Math.max(LIVE_MIN, Math.min(total - MAIN_MIN - 1, Math.round(total * this.share))); }
    resize(liveWidth) {
        const total = this.options.terminal.columns;
        this.share = Math.max(LIVE_MIN, Math.min(total - MAIN_MIN - 1, liveWidth)) / total;
        this.clearSelection();
    }
    arrange(total) {
        const live = this.split() ? this.liveWidth(total) : this.detailed && !this.job ? total : 0;
        const key = `${total}:${live}`;
        if (key === this.arranged)
            return;
        this.arranged = key;
        this.columns.clear();
        // Fixed sizes: the layout engine does not divide leftover space evenly between growing columns.
        const add = (component, size) => this.columns.addChild(component, { basis: size, shrink: 0 });
        if (live < total)
            add(this.main, live ? total - live - 1 : total);
        if (live && live < total)
            add(this.divider, 1);
        if (live)
            add(this.live, live);
    }
    /** Pads every row to the full width and height, so the background is one solid block. */
    shade(lines, width) {
        if (!this.split())
            return lines.map((line) => ` ${line}`);
        const height = this.live.viewportHeight, missing = Math.max(0, height - lines.length), background = panelBg();
        // The height is that of the last frame. If this one changes it, draw once more to fill the column.
        setImmediate(() => { if (this.live.viewportHeight !== height)
            this.render(); });
        return [...lines, ...Array(missing).fill("")].map((line) => (background ? paint(` ${line}`, width, background) : ` ${line}`));
    }
    get thread() { return this.detail?.thread; }
    async load(client) {
        this.detail = await client.request("get_thread", { threadId: this.threadId });
        // The timeline holds only the newest items, so forget the text of those that dropped out.
        const shown = new Set(this.detail.timeline.map((item) => `${item.kind}:${item.id}`));
        for (const key of this.cache.keys())
            if (!shown.has(key))
                this.cache.delete(key);
        this.options.terminal.setTitle(`${this.threadId} · ${oneLine(this.thread.title)}`);
        if (this.detailed && !this.streaming.has(client))
            await this.follow(client);
    }
    pendingDecisions() { return this.detail?.decisions ?? []; }
    /** Connections that already receive live detail; a new connection has to ask again. */
    streaming = new WeakSet();
    async follow(client) {
        this.streaming.add(client);
        this.stream = (await client.request("set_stream_detail", { threadId: this.threadId, detailed: true })).items;
    }
    ephemeral(frame) {
        if (frame.type === "stream_stats") {
            this.stats = frame.stats;
            return;
        }
        if (!frame.item)
            return;
        const item = frame.item;
        const known = this.stream.find((i) => i.id === item.id);
        if (!known)
            this.stream.push({ ...item });
        else if (frame.append)
            known.text += item.text;
        else
            Object.assign(known, item);
        if (this.stream.length > STREAM_KEPT)
            this.stream.splice(0, this.stream.length - STREAM_KEPT);
    }
    // Header, cards and footer --------------------------------------------------------------------------------------------------------------
    renderHeader(full) {
        const t = this.thread, width = Math.max(8, full - 2), short = !roomy(this.options.terminal.rows || 40);
        if (!t)
            return [bold(this.threadId), rule("─".repeat(width))].map((line) => ` ${line}`);
        const state = STATE[t.state];
        if (this.cramped())
            return [row(`${muted(t.id)}  ${bold(oneLine(t.title))}`, state.color(`${state.mark} ${state.label}`), width), rule("─".repeat(width))].map((line) => ` ${line}`);
        const projectDefault = this.snapshot?.project.defaultModel;
        const name = t.model ?? projectDefault ?? "Pi's default model";
        const source = !t.model && projectDefault ? " (project default)" : "";
        const model = `${name}${source} · ${t.thinkingLevel}`;
        const place = t.worktree ? `⎇ ${t.worktree.branch}` : t.cwd.replace(process.env.HOME ?? "\0", "~");
        const spent = `$${Math.max(t.costUsd, this.stats?.cost ?? 0).toFixed(2)}${t.runStartedAt ? ` · ${duration(Date.now() - t.runStartedAt)}` : ""}`;
        const lines = [row(`${muted(t.id)}  ${bold(oneLine(t.title))}`, state.color(`${state.mark} ${state.label}`), width)];
        // The model and effort always show in full; the rest gives way to them.
        const together = `${model} · ${place}`;
        if (together.length + spent.length < width)
            lines.push(row(muted(together), dim(spent), width));
        else if (short)
            lines.push(...wrap(muted(model.length > width ? `${name} · ${t.thinkingLevel}` : model), width));
        else
            lines.push(...wrap(muted(model), width), row(muted(place), dim(spent), width));
        if (t.modelReason)
            lines.push(...clip(muted(oneLine(t.modelReason)), width, "", short ? 1 : 2));
        if (t.outsideAgent)
            lines.push(...clip(muted(`${t.outsideAgent} can't use project tools · live progress is not available`), width, "", short ? 1 : 2));
        if (this.detailed && this.stats) {
            const { tokens, context } = this.stats;
            const parts = [context?.percent != null ? `context ${Math.round(context.percent)}%` : "", tokens ? `in ${tokens.input ?? 0} · out ${tokens.output ?? 0} · cache ${tokens.cacheRead ?? 0}` : ""].filter(Boolean);
            if (parts.length)
                lines.push(cut(dim(parts.join(" · ")), width));
        }
        return [...lines, rule("─".repeat(width))].map((line) => ` ${line}`);
    }
    /** What needs attention first, then what is running, the steps and the files. A short pane shows the top of this list. */
    renderCards(full) {
        const d = this.detail, width = Math.max(8, full - 2);
        if (!d || this.job || this.cramped())
            return [];
        const blocks = [];
        if (d.notice)
            blocks.push(wrap(styled(clean(d.notice), warning), width, "", 3));
        if (d.thread.lastError && ["failed", "interrupted"].includes(d.thread.state)) {
            const { mark, color } = STATE[d.thread.state];
            blocks.push(wrap(styled(clean(d.thread.lastError), error), width - 2, "", 4).map((line, i) => `${i ? "  " : `${color(mark)} `}${line}`));
        }
        if (!this.prompt)
            for (const q of d.decisions)
                blocks.push([
                    row(chip(q.kind === "permission" ? "! Permission" : "! Needs you"), `${bold("a")} ${muted("answer")}`, width), ...wrap(clean(q.question), width, "  ", 6),
                    ...(q.options ? wrap(q.options.map((o, i) => `${bold(String(i + 1))} ${oneLine(o.label)}`).join("   "), width, "  ") : []),
                ]);
        const jobs = d.jobs.filter((x) => x.status === "running");
        if (jobs.length)
            blocks.push(jobs.map((j) => row(`${accent("⚙")} ${oneLine(j.description)}`, muted(duration(Date.now() - j.startedAt)), width)));
        const list = d.thread.checklist;
        if (list) {
            const done = list.items.filter((i) => i.status === "done").length;
            // Collapsed, the list centers on the current step.
            const at = Math.max(0, list.items.findIndex((i) => i.status !== "done"));
            const start = Math.max(0, Math.min(at - 1, list.items.length - CHECKLIST_SHOWN));
            const shown = list.items.slice(start, start + CHECKLIST_SHOWN);
            // Expanded, the steps are at the end of what scrolls; this line says so when the user is reading further up.
            if (this.expanded)
                blocks.push([row(muted(oneLine(list.heading)), muted(`${done} of ${list.items.length} · steps at the end ↓`), width)]);
            else
                blocks.push([row(muted(oneLine(list.heading)), muted(`${done} of ${list.items.length}`), width),
                    ...shown.map((i) => cut(`  ${check(i.status)} ${i.status === "done" ? muted(oneLine(i.text)) : oneLine(i.text)}`, width)),
                    ...(shown.length < list.items.length ? [`  ${bold("e")} ${muted(`show ${list.items.length - shown.length} more`)}`] : [])]);
        }
        if (d.artifacts.length)
            blocks.push([cut(`${muted("Files")}  ${d.artifacts.slice(0, 5).map((a) => `${oneLine(a.title)}${a.version > 1 ? muted(` v${a.version}`) : ""}`).join(muted(" · "))}`, width)]);
        if (!blocks.length)
            return [];
        const rows = this.options.terminal.rows || 40;
        const lines = blocks.flatMap((block, i) => (i && roomy(rows) ? ["", ...block] : block));
        // The conversation keeps a few lines even in a short pane, but there a question or an error matters more.
        const urgent = !roomy(rows) && (d.decisions.length > 0 || !!d.thread.lastError);
        const room = Math.max(0, rows - this.renderHeader(full).length - this.footer.render(full).length - 1 - (urgent ? 1 : 3));
        if (!room)
            return [];
        const kept = lines.length > room ? [...lines.slice(0, Math.max(0, room - 1)), muted(`… ${lines.length - Math.max(0, room - 1)} more lines`)] : lines;
        return [rule("─".repeat(width)), ...kept].map((line) => ` ${line}`);
    }
    /** Expanded, every step in full at the end of what scrolls, however many there are. */
    renderSteps(width) {
        const list = this.expanded ? this.thread?.checklist : undefined;
        if (!list)
            return [];
        const done = list.items.filter((i) => i.status === "done").length;
        return [row(muted(oneLine(list.heading)), muted(`${done} of ${list.items.length}`), width),
            ...list.items.flatMap((i) => wrap(i.status === "done" ? muted(oneLine(i.text)) : oneLine(i.text), width - 4).map((line, n) => `${n ? "    " : `  ${check(i.status)} `}${line}`))];
    }
    hints() {
        const comment = this.hasCommentSelection() ? [["c", "comment"]] : [];
        const reply = this.waitingComments() ? [] : [["r", "reply"]];
        if (this.job)
            return [...comment, ["Esc", "back"], ...(this.job.status === "running" ? [["x", "stop job"]] : []), ["J", "jobs"], ["q", "close"]];
        if (this.span)
            return [["Esc", "back"], ["q", "close"]];
        if (this.waterfall)
            return [["j k", "move"], ["Enter", "open span"], ["w", "timeline"], ["Esc", "back"], ["q", "close"]];
        const keys = [...comment, ...(this.pendingDecisions().length ? [["a", "answer"], ...reply] : reply)];
        keys.push(...this.stateKeys(this.thread, "s"), ["v", this.detailed ? "summary" : "live detail"]);
        if (this.thread?.toolCalls)
            keys.push(["w", "waterfall"]);
        if (this.detail?.artifacts.length)
            keys.push(["o", "open file"]);
        if (this.detail?.jobs.length)
            keys.push(["J", "jobs"]);
        return [...keys, ["e", this.expanded ? "collapse" : "expand"], ["l", "log"], ["q", "close"]];
    }
    footerLast(width) {
        const n = this.waitingComments();
        if (!n)
            return undefined;
        const full = `review ${n} comment${n === 1 ? "" : "s"}`, short = `review ${n}`;
        // Reserve room for both key prefixes ("q r ") even when the sentence is too wide.
        return ["r", width >= full.length + 4 ? full : width >= short.length + 4 ? short : `${n}`];
    }
    helpGroups() {
        const t = this.thread;
        return [
            { title: "This thread", keys: [["r", "reply to it, or review the waiting comments"], ["c", "comment on selected text; Enter adds it to the reply draft"], ["a", "answer its question"], ["s", "stop it"], ["D", "resolve it"], ["R", "reopen or run again"], ["o", "open a file it made"], ["J", "its background jobs"], ["l", "open its log"], ["q", "close this pane"]] },
            { title: "View", keys: [["v", "live detail or summary"], ["w", "tool-span waterfall; j k move, Enter opens a span and its run"], ["e", "expand or collapse"], ["< >", "width of live detail, also , . or drag"], ["PgUp", "scroll, also PgDn and the wheel"], ["x", "stop the open job"], ["Esc", "back from a job, span or waterfall"]] },
            { title: "Project", keys: [["L", "open all logs"], ["E", "choose the log editor"], ["q", "close this pane, also Ctrl+C"]] },
            this.marks(),
            { title: "Model", text: [...(t ? [`${t.model ?? this.snapshot?.project.defaultModel ?? "Pi's default model"} · ${t.thinkingLevel}`] : []), ...(t?.modelReason ? [oneLine(t.modelReason)] : []), "Change it by typing /model in the reply box"] },
        ];
    }
    // Timeline ----------------------------------------------------------------------------------------------------------------------------------
    cached(key, signature, build) {
        const known = this.cache.get(key);
        if (known?.signature === signature)
            return known.lines;
        const lines = build();
        this.cache.set(key, { signature, lines });
        return lines;
    }
    renderTimeline(width) {
        if (!this.detail)
            return [];
        if (width !== this.lastWidth) {
            this.cache.clear();
            this.lastWidth = width;
        }
        return this.detail.timeline.flatMap((item) => [...this.cached(`${item.kind}:${item.id}`, JSON.stringify(item) + this.expanded, () => this.renderItem(item, width)), ""]);
    }
    renderItem(item, width) {
        const i = item;
        const messages = () => i.messages.flatMap((m) => {
            const extras = [m.images ? dim(`${m.images} image(s)`) : "", m.reactions.map((e) => EMOJI[e] ?? e).join("")].filter(Boolean).join(" ");
            return [...wrap(clean(m.text), width, m.author === "user" ? `${accent("│")} ` : `${dim("│")} `, this.expanded ? Infinity : 30), ...(extras ? [`${dim("│")} ${extras}`] : [])];
        });
        const status = i.status && i.status !== "applied" ? ` · ${i.status === "accepted" ? "queued" : i.status}` : "";
        const note = i.note ? wrap(styled(`Coordinator: ${clean(i.note)}`, italic), width, `${dim("│")} `) : [];
        const ids = () => i.messages.map((m) => m.id).join(", ");
        switch (item.kind) {
            case "task": return [
                row(muted(`New thread from project chat · ${ids()}${status}`), dim(age(item.at)), width), ...messages(),
                ...(this.thread?.brief && !i.messages.some((m) => m.text.trim() === this.thread.brief.trim()) ? wrap(styled(`Brief: ${clean(this.thread.brief)}`, (l) => italic(muted(l))), width, `${dim("│")} `, this.expanded ? Infinity : 6) : []),
            ];
            case "project_relay": return [row(muted(`${i.messages.length} message${i.messages.length === 1 ? "" : "s"} forwarded from project chat ↗ · ${ids()}${status}`), dim(age(item.at)), width), ...messages(), ...note];
            case "direct_thread": return [row(muted(`You · ${ids()}${status}`), dim(age(item.at)), width), ...messages()];
            case "decision_answer": return i.messages.length ? [row(muted(`Answer from project chat · ${ids()}${status}`), dim(age(item.at)), width), ...messages()] : [muted(`Answer sent${status}`)];
            case "peer_in": return [row(peer(`↔ From ${i.peer} · ${oneLine(i.summary)}`), dim(age(item.at)), width), ...(this.expanded ? wrap(clean(i.text), width, "  ") : [])];
            case "peer_out": return [row(peer(`↔ Sent to ${i.peer} · ${oneLine(i.summary)}`), dim(age(item.at)), width), ...(this.expanded ? wrap(clean(i.text), width, "  ") : [])];
            case "job": return [row(muted(`⚙ ${oneLine(String(i.text ?? "Background job finished"))}`), dim(age(item.at)), width)];
            case "tool": {
                const ms = typeof i.durationMs === "number" ? i.durationMs : 0;
                return [row(`${i.ok === false ? error("✗") : success("✓")} ${muted(oneLine(String(i.tool ?? "tool")))} · ${this.fmtSpan(ms)}${i.bytes ? ` · ${size(i.bytes)}` : ""}`, dim(age(item.at)), width)];
            }
            case "decision": return [
                row(warning(`? ${i.id}${i.status === "pending" ? "" : ` · ${i.outcome ?? i.status}`}`), dim(age(item.at)), width), ...wrap(clean(i.question), width, "  "),
                ...(i.answer ? wrap(styled(`→ ${clean(i.answer)}`, success), width, "  ") : []),
            ];
            case "update": return [
                ...new Markdown(clean(i.text), 0, 0, markdownTheme).render(width).map((line) => line.trimEnd()),
                ...(i.artifactIds?.length ? [dim(`Files: ${i.artifactIds.join(", ")}`)] : []), row("", dim(age(item.at)), width),
            ];
            default: return [];
        }
    }
    renderStream(width) {
        if (!this.stream.length) {
            if (this.thread?.outsideAgent)
                return [muted(`Live progress is not available for ${this.thread.outsideAgent} threads.`)];
            return [muted(this.thread?.state === "running" ? "Waiting for the next output…" : "Live output appears here while the thread runs.")];
        }
        const max = this.expanded ? Infinity : OUTPUT_SHOWN;
        return this.stream.flatMap((s) => {
            if (s.kind === "tool") {
                const color = s.error ? error : s.done ? success : accent;
                const text = clean(s.text).trimEnd();
                return [...wrap(`${color(s.done ? (s.error ? "✗" : "✓") : "▶")} ${bold(clean(s.tool ?? ""))} ${styled(clean(s.args ?? ""), muted)}`, width, "", this.expanded ? Infinity : 3), ...(text ? wrap(paintDiff(text), width, "  ", max) : []), ""];
            }
            const text = clean(s.text).trim();
            if (!text)
                return [];
            return [...(s.kind === "thinking" ? wrap(styled(text, (l) => thinking(italic(l))), width, "", max) : s.kind === "status" ? wrap(styled(text, warning), width) : wrap(text, width)), ""];
        });
    }
    renderJob(width) {
        const j = this.job;
        return [row(`${muted(j.id)}  ${bold(oneLine(j.description))}`, muted(`${j.status}${j.exitCode === null ? "" : ` · exit ${j.exitCode}`}`), width), ...wrap(styled(`$ ${clean(j.command)}`, muted), width), "", ...wrap(clean(j.output) || muted("(no output yet)"), width)];
    }
    /** Sub-second calls read better in milliseconds than as "0s". */
    fmtSpan(ms) { return ms < 1000 ? `${Math.round(ms)}ms` : duration(ms); }
    /** The recorded tool calls, oldest first, for the waterfall and its cursor. */
    toolSpans() {
        return (this.detail?.timeline ?? []).filter((i) => i.kind === "tool");
    }
    renderWaterfall(width) {
        const calls = this.toolSpans();
        if (!calls.length)
            return [muted("No tool calls recorded for this thread yet. Records appear for runs on this version or later.")];
        const bars = Math.max(8, Math.min(48, width - 36));
        const lines = [];
        const groups = new Map();
        for (const c of calls) {
            const key = String(c.runId ?? "—");
            const list = groups.get(key) ?? [];
            list.push(c);
            groups.set(key, list);
        }
        let index = 0;
        this.spanCursor = Math.max(0, Math.min(this.spanCursor, calls.length - 1));
        for (const [runId, group] of groups) {
            const first = group[0];
            const runStart = Math.min(...group.map((c) => c.at - (Number(c.durationMs) || 0)), Number(first.runStartedAt) || Infinity);
            const runEnd = Math.max(...group.map((c) => c.at));
            const span = Math.max(1, runEnd - runStart);
            const failed = group.filter((c) => c.ok === false).length;
            lines.push("");
            lines.push(row(bold(runId) + muted(` · ${oneLine(String(first.runModel ?? "model not recorded"))} · ${group.length} call${group.length === 1 ? "" : "s"}${failed ? ` · ${error(`${failed} failed`)}` : ""} · ${this.fmtSpan(runEnd - runStart)}`), "", width));
            for (const c of group) {
                const i = c;
                const ms = Number(i.durationMs) || 0;
                const offset = Math.max(0, Math.min(bars - 1, Math.round(((c.at - ms - runStart) / span) * (bars - 1))));
                const len = Math.max(1, Math.min(bars - offset, Math.round((ms / span) * bars)));
                const cursor = index === this.spanCursor;
                const bar = (i.ok === false ? error : success)("█".repeat(len));
                const label = `${i.ok === false ? error("✗") : success("✓")} ${oneLine(String(i.tool ?? "tool"))} ${this.fmtSpan(ms)}`;
                lines.push(`${cursor ? accent("›") : " "}${" ".repeat(offset)}${bar}${" ".repeat(bars - offset - len)} ${cursor ? bold(label) : muted(label)}`);
                index++;
            }
        }
        lines.push("", muted("j k move · Enter opens the span and its run · w back to the timeline"));
        return lines;
    }
    /** Drill-down from a waterfall span to its call and its run. */
    renderSpan(width) {
        const i = this.span, t = this.thread;
        const lines = [
            row(bold(`${i.ok === false ? error("✗ failed") : success("✓ ok")} ${oneLine(String(i.tool ?? "tool"))}`), dim(age(i.at)), width),
            ...wrap(`Duration ${this.fmtSpan(Number(i.durationMs) || 0)}${i.bytes ? ` · result ${size(Number(i.bytes))}` : ""}${i.errorKind ? ` · ${String(i.errorKind).replaceAll("_", " ")}` : ""}`, width, "  "),
        ];
        if (i.cmdHash)
            lines.push(...wrap(`Command fingerprint \`${String(i.cmdHash).slice(0, 8)}\` (the command itself is never stored; see the thread log with l)`, width, "  "));
        if (i.runId) {
            lines.push("");
            lines.push(...wrap(`${bold(String(i.runId))} · ${oneLine(String(i.runModel ?? "model not recorded"))} · ${String(i.runStatus ?? "")}`, width, "  "));
            lines.push(...wrap(`Started ${new Date(Number(i.runStartedAt) || i.at).toISOString().slice(0, 16).replace("T", " ")}${i.runTokensIn != null ? ` · ${i.runTokensIn} in / ${i.runTokensOut} out tokens` : ""}${i.runCostUsd != null ? ` · $${Number(i.runCostUsd).toFixed(2)}` : ""}`, width, "  "));
        }
        if (t)
            lines.push("", ...wrap(`Thread ${t.id} · ${oneLine(t.title)}`, width, "  "));
        lines.push("", muted("Esc back to the waterfall"));
        return lines;
    }
    // Keys ------------------------------------------------------------------------------------------------------------------------------------------
    selectionView() {
        if (this.job)
            return `job:${this.job.id}`;
        if (this.span)
            return `span:${this.span.id}`;
        if (this.waterfall)
            return "waterfall";
        return this.detailed ? "live" : "timeline";
    }
    setJob(job) {
        this.pendingJob = undefined;
        if (this.job?.id !== job?.id)
            this.clearSelection();
        this.job = job;
    }
    back() {
        if (this.span) {
            this.span = undefined;
            return;
        }
        if (this.waterfall) {
            this.waterfall = false;
            return;
        }
        this.setJob();
    }
    event(event) {
        // During a switch the old job is still on screen. Refresh the requested job instead.
        const id = this.pendingJob?.id ?? this.job?.id;
        if (id && event.type.startsWith("job_"))
            this.showJob(id);
    }
    showJob(id) {
        const pending = this.pendingJob = { id };
        this.act(async () => {
            try {
                const job = await this.request("job_output", { jobId: id, tailLines: 500 });
                if (this.pendingJob !== pending)
                    return;
                this.setJob(job);
                this.render();
            }
            finally {
                if (this.pendingJob === pending)
                    this.pendingJob = undefined;
            }
        });
    }
    stopJob(job) {
        this.confirm(`Stop ${job.id} · ${job.description}?`, async () => { await this.request("stop_job", { jobId: job.id }); this.say(`Stopping ${job.id}`); });
    }
    replyKey() { return `reply:${this.threadId}`; }
    setDraft(key, text) {
        super.setDraft(key, text);
        if (key !== this.replyKey())
            return;
        if (!text) {
            this.deferSpanSync();
            return;
        }
        if (this.spanSyncPending) {
            // The draft was emptied, then new text arrived in the same burst: the old
            // comments were deleted, not edited into this text.
            this.spanSyncPending = false;
            this.commentSpans = [];
            this.spanText = "";
        }
        this.syncSpans();
    }
    /** An empty draft may be the editor clearing itself for submit, so let that snapshot happen first. */
    deferSpanSync() {
        if (this.spanSyncPending)
            return;
        this.spanSyncPending = true;
        setImmediate(() => { this.spanSyncPending = false; this.syncSpans(); });
    }
    /** Moves the comment spans through an edit to the draft, dropping those that were deleted or replaced. */
    syncSpans(to = this.draft(this.replyKey())) {
        const draft = to;
        if (draft === this.spanText)
            return;
        const old = this.spanText;
        // Text before the old draft keeps every comment after it, wherever a shared
        // prefix would otherwise make the diff land inside a comment.
        if (old && draft.length > old.length && draft.endsWith(old) && !draft.startsWith(old)) {
            const shift = draft.length - old.length;
            this.commentSpans = this.commentSpans.map((span) => ({ start: span.start + shift, end: span.end + shift }));
            this.spanText = draft;
            return;
        }
        let prefix = 0;
        const shared = Math.min(old.length, draft.length);
        while (prefix < shared && old.charCodeAt(prefix) === draft.charCodeAt(prefix))
            prefix++;
        let suffix = 0;
        const rest = Math.min(old.length - prefix, draft.length - prefix);
        while (suffix < rest && old.charCodeAt(old.length - 1 - suffix) === draft.charCodeAt(draft.length - 1 - suffix))
            suffix++;
        const oldEnd = old.length - suffix, newEnd = draft.length - suffix, delta = draft.length - old.length;
        const replacing = oldEnd > prefix;
        const moveStart = (at) => at < prefix ? at : at >= oldEnd ? at + delta : at === prefix ? prefix : newEnd;
        const moveEnd = (at) => at <= prefix ? at : at > oldEnd ? at + delta : at === oldEnd ? newEnd : prefix;
        this.commentSpans = this.commentSpans.flatMap((span) => {
            // Replacing a region that holds the whole comment deletes it, not edits it.
            if (replacing && span.start >= prefix && span.end <= oldEnd)
                return [];
            const start = moveStart(span.start), end = moveEnd(span.end);
            return end > start ? [{ start, end }] : [];
        });
        this.spanText = draft;
    }
    waitingComments() {
        this.syncSpans();
        return this.commentSpans.length;
    }
    /** The editor clears itself before onSubmit, so snapshot from the submitted text, not the empty draft. */
    draftSending(key, text) {
        if (key !== this.replyKey())
            return;
        this.syncSpans(text);
        this.sending.push({ spans: this.commentSpans, text });
        this.commentSpans = [];
        this.spanText = "";
    }
    draftSent(key, ok, sentText, later) {
        if (key !== this.replyKey())
            return;
        const at = this.sending.findIndex((send) => send.text === sentText);
        if (at < 0)
            return;
        const [sent] = this.sending.splice(at, 1);
        this.spanSyncPending = false;
        if (ok) {
            // Comments added while the send was in flight stay; a deleted draft does not.
            if (!later.trim()) {
                this.commentSpans = [];
                this.spanText = "";
                return;
            }
            this.spanText = later;
            this.syncSpans();
            return;
        }
        // BaseApp is about to restore the sent text, then any newer draft after a
        // blank line. Map the newer spans by that insertion: a diff against the
        // restored text would confuse the shared "> " prefix with an edit.
        const hasLater = later.trim().length > 0;
        const restored = hasLater ? `${sentText}\n\n${later}` : sentText;
        const shift = hasLater ? sentText.length + 2 : 0;
        const newer = hasLater ? this.commentSpans.map((span) => ({ start: span.start + shift, end: span.end + shift })) : [];
        this.commentSpans = [...sent.spans, ...newer];
        this.spanText = restored;
    }
    commentOnSelection() {
        const selection = this.selectedText();
        if (!selection) {
            this.say("Select text first");
            return;
        }
        const commentEditor = new Editor(this.tui, editorTheme, { paddingX: 0 });
        commentEditor.onSubmit = (value) => {
            this.closeModal();
            const block = formatSelectionComment(selection, value);
            if (!block)
                return;
            const key = this.replyKey();
            const next = formatSelectionComment(selection, value, this.draft(key));
            this.setDraft(key, next);
            this.commentSpans.push({ start: next.length - block.length, end: next.length });
            this.clearSelection();
            this.setJob();
            this.render();
        };
        const previewText = selectionLines(selection).join("\n");
        const bubble = {
            get focused() { return commentEditor.focused; },
            set focused(value) { commentEditor.focused = value; },
            handleInput: (data) => commentEditor.handleInput(data),
            handleMouse: (event) => (event.type === "press" || event.type === "click" ? { handled: true, focus: true, render: false } : undefined),
            invalidate: () => commentEditor.invalidate(),
            render: (width) => {
                const bg = panelBg();
                if (width < 6)
                    return [paint(truncateToWidth(bold("Comment"), width), width, bg)];
                const inner = width - 4, rows = this.options.terminal.rows || 40;
                const budget = Math.max(4, Math.min(rows >= 10 ? rows - 3 : rows, 12)), interior = Math.max(1, budget - 3);
                const frame = (line) => {
                    const clipped = truncateToWidth(line, inner);
                    return paint(`${rule("│")} ${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))} ${rule("│")}`, width, bg);
                };
                const previewMax = interior >= 6 ? 2 : interior >= 4 ? 1 : 0;
                const preview = previewMax ? clip(previewText, Math.max(1, inner - 2), "", previewMax).map((line) => `${accent("▎")} ${muted(line)}`) : [];
                const editorBudget = Math.max(1, interior - preview.length);
                const rawBox = commentEditor.render(inner);
                let shownBox = rawBox;
                if (rawBox.length > editorBudget) {
                    const middle = rawBox.slice(1, -1);
                    const cursor = Math.max(0, middle.findIndex((line) => line.includes(CURSOR_MARKER) || line.includes("\u001b_pi:fc\u0007") || line.includes("\u001b[7m")));
                    if (editorBudget >= 3) {
                        const keep = editorBudget - 2, from = Math.max(0, Math.min(cursor - Math.floor(keep / 2), middle.length - keep));
                        shownBox = [rawBox[0], ...middle.slice(from, from + keep), rawBox.at(-1)];
                    }
                    else {
                        const from = Math.max(0, Math.min(cursor - Math.floor(editorBudget / 2), middle.length - editorBudget));
                        shownBox = middle.slice(from, from + editorBudget);
                    }
                }
                const label = inner >= 22 ? " Comment on selection " : inner >= 10 ? " Comment " : "";
                const dashes = Math.max(0, width - 2 - (label ? visibleWidth(label) + 1 : 0));
                const top = paint(`${rule(`┌${label ? "─" : ""}`)}${label ? bold(accent(label)) : ""}${rule(`${"─".repeat(dashes)}┐`)}`, width, bg);
                const keys = inner < 22 ? [["Enter", "add"], ["Esc", "no"]]
                    : [["Enter", inner < 31 ? "add" : "add to draft"], ["Esc", "cancel"], ["Shift+Enter", "new line"]];
                const bottom = paint(rule(`└${"─".repeat(width - 2)}┘`), width, bg);
                return [top, ...preview.map(frame), ...shownBox.map(frame), frame(hintLine(keys, inner)), bottom];
            },
        };
        this.showModal(bubble, { anchor: "bottom-center", width: 64, maxHeight: "100%", offsetY: -2, margin: { left: 1, right: 1 } }, [["Enter", "add to draft"], ["Esc", "cancel"], ["Shift+Enter", "new line"]]);
    }
    key(key) {
        const t = this.thread, d = this.detail;
        if (!t || !d)
            return;
        if (this.job && key === "x") {
            if (this.job.status === "running")
                this.stopJob(this.job);
            else
                this.say("This job already ended");
            return;
        }
        if (this.waterfall && !this.span && !this.job) {
            const calls = this.toolSpans();
            if (key === "j" || key === "down") {
                this.spanCursor = Math.min(this.spanCursor + 1, Math.max(0, calls.length - 1));
                return;
            }
            if (key === "k" || key === "up") {
                this.spanCursor = Math.max(0, this.spanCursor - 1);
                return;
            }
            if (key === "enter" && calls.length) {
                this.span = calls[this.spanCursor];
                this.clearSelection();
                return;
            }
        }
        switch (key) {
            case "w": {
                if (!this.waterfall && !this.toolSpans().length)
                    return this.say("No tool calls recorded for this thread yet");
                this.waterfall = !this.waterfall;
                this.span = undefined;
                this.spanCursor = Math.max(0, this.toolSpans().length - 1);
                this.clearSelection();
                return;
            }
            case "c": return this.commentOnSelection();
            case "r":
                this.setJob();
                return this.reply(t.id, t.title);
            case "v":
                this.detailed = !this.detailed;
                this.clearSelection();
                this.act(async () => {
                    if (!this.client)
                        return;
                    if (this.detailed)
                        await this.follow(this.client);
                    else {
                        this.streaming.delete(this.client);
                        await this.request("set_stream_detail", { threadId: t.id, detailed: false });
                    }
                    this.render();
                });
                return;
            case "<":
            case ",":
            case ">":
            case ".":
                if (!this.split())
                    return;
                this.resize(this.liveWidth(this.options.terminal.columns) + (key === "<" || key === "," ? STEP : -STEP));
                return this.saveShare();
            case "e":
                this.expanded = !this.expanded;
                this.clearSelection();
                return;
            case "a": {
                if (!d.decisions.length)
                    return this.say("No open question");
                if (d.decisions.length === 1)
                    return this.answer(d.decisions[0]);
                return this.pick("Which question?", d.decisions.map((q) => ({ label: q.question, run: () => this.answer(q) })));
            }
            case "o": {
                if (!d.artifacts.length)
                    return this.say("This thread has no files yet");
                if (d.artifacts.length === 1)
                    return this.openFile(d.artifacts[0].path);
                return this.pick("Open which file?", d.artifacts.map((a) => ({ label: a.title, run: () => this.openFile(a.path) })));
            }
            case "l": return this.openLogs(t.id);
            case "L": return this.openLogs();
            case "E": return this.chooseEditor();
            case "s": return this.stopThread(t.id);
            case "D": return this.resolveThread(t);
            case "R": return this.reopenOrRetry(t);
            case "J": {
                if (!d.jobs.length)
                    return this.say("This thread has no background jobs");
                const choices = d.jobs.map((j) => ({ label: `${j.description}`, description: `${j.id} · ${j.status}`, run: () => this.showJob(j.id) }));
                return this.pick("Background jobs", choices);
            }
        }
    }
}
/** Colors added and removed lines when the output looks like a diff. */
function paintDiff(text) {
    if (!/^[+-]\s*\d+ |^@@ /m.test(text))
        return styled(text, output);
    return styled(text, (l) => (l.startsWith("+") ? added(l) : l.startsWith("-") ? removed(l) : output(l)));
}
