import { HStack, Markdown, ScrollView, VStack, visibleWidth } from "@earendil-works/pi-tui";
import { BaseApp, Lines } from "./base-app.js";
import { age, bold, clean, cyan, dim, duration, EMOJI, green, italic, magenta, markdownTheme, oneLine, red, row, STATE, wrap, yellow } from "./style.js";
const SPLIT_WIDTH = 120, CHECKLIST_SHOWN = 4, OUTPUT_SHOWN = 6, STREAM_KEPT = 400;
const LIVE_MIN = 30, MAIN_MIN = 40, STEP = 4;
const CHECK = { done: green("✓"), in_progress: cyan("✱"), pending: dim("○") };
export class ThreadApp extends BaseApp {
    scope;
    threadId;
    detail;
    detailed = false;
    expanded = false;
    stream = [];
    stats;
    job;
    /** Markdown is parsed once per item and width, so live updates stay cheap in long threads. */
    cache = new Map();
    lastWidth = 0;
    constructor(options) {
        super(options);
        this.scope = this.threadId = options.threadId.toUpperCase();
        this.clockMs = 1000;
        const pane = (build) => new ScrollView(new Lines(build), { follow: "end", primary: true, scrollbar: "auto" });
        // One blank column on each side keeps the text off the divider.
        this.main = pane((width) => { const w = this.split() ? width - 1 : width; return this.job ? this.renderJob(w) : this.renderTimeline(w); });
        this.live = pane((width) => this.shade(this.renderStream(Math.max(8, width - 2)), width));
        this.divider = new Lines(() => Array.from({ length: this.options.terminal.rows }, () => (this.dragging ? cyan("┃") : dim("│"))));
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
        this.tui.setLayoutRoot(new VStack([
            // The header is laid out first, so the columns below always match the current width.
            { component: new Lines((width) => { this.arrange(width); return this.renderHeader(width); }), shrink: 0 },
            { component: this.columns, grow: 1, shrink: 1, basis: 0, minSize: 1 },
            { component: new Lines((width) => this.renderCards(width)), shrink: 0 },
            { component: this.footer, shrink: 0 },
        ]));
    }
    start() {
        super.start();
        let exact = false;
        const use = ({ background, foreground }) => {
            if (!background)
                return;
            exact = true;
            // A small step from the terminal's own background toward its text color suits light and dark themes.
            const to = foreground ?? (background.r + background.g + background.b > 382 ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 });
            const mix = (from, target) => Math.round(from + (target - from) * 0.07);
            this.tint = `\u001b[48;2;${mix(background.r, to.r)};${mix(background.g, to.g)};${mix(background.b, to.b)}m`;
            this.render();
        };
        // Rex may report only "dark" or "light", so a plain gray stands in until the exact background is known.
        const scheme = (value) => {
            if (exact)
                return;
            this.tint = value === "dark" ? "\u001b[48;5;235m" : "\u001b[48;5;254m";
            this.render();
        };
        const ask = () => void this.tui.queryTerminalColors({ timeoutMs: 1000, onLateReply: use }).then(use, () => { });
        // Fires for the reply to the query below, and again when the terminal switches theme.
        this.tui.onTerminalColorSchemeChange((value) => { exact = false; scheme(value); ask(); });
        this.tui.setTerminalColorSchemeNotifications(true);
        this.options.terminal.write("\u001b[?996n");
        ask();
    }
    // Columns -------------------------------------------------------------------------------------------------------------------------------
    columns = new HStack();
    main;
    live;
    divider;
    arranged = "";
    share = 0.4;
    dragging = false;
    tint = "";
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
        const missing = Math.max(0, this.live.viewportHeight - lines.length);
        const rows = [...lines, ...Array(missing).fill("")];
        if (!this.tint)
            return rows.map((line) => ` ${line}`);
        return rows.map((line) => `${this.tint} ${line.replaceAll("\u001b[0m", `\u001b[0m${this.tint}`)}${" ".repeat(Math.max(0, width - 1 - visibleWidth(line)))}\u001b[49m`);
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
    renderHeader(width) {
        const t = this.thread;
        if (!t)
            return [bold(this.threadId), dim("─".repeat(width))];
        const state = STATE[t.state];
        const name = t.model ?? this.snapshot?.project.defaultModel ?? "default model";
        // AGY has no separate effort setting and does not report its cost.
        const agy = name.startsWith("agy/");
        const model = agy ? name : `${name} · ${t.thinkingLevel}`;
        const elapsed = t.runStartedAt ? ` · ${duration(Date.now() - t.runStartedAt)}` : "";
        const lines = [
            row(bold(`${t.id} · ${oneLine(t.title)}`), state.color(`${state.mark} ${state.label}`), width),
            row(dim(`${model} · ${t.worktree ? `⎇ ${t.worktree.branch}` : t.cwd.replace(process.env.HOME ?? "\0", "~")}`), dim(agy && !t.costUsd ? elapsed.slice(3) : `$${Math.max(t.costUsd, this.stats?.cost ?? 0).toFixed(2)}${elapsed}`), width),
        ];
        if (this.detailed && this.stats) {
            const { tokens, context } = this.stats;
            const parts = [context?.percent != null ? `context ${Math.round(context.percent)}%` : "", tokens ? `in ${tokens.input ?? 0} · out ${tokens.output ?? 0} · cache ${tokens.cacheRead ?? 0}` : ""].filter(Boolean);
            if (parts.length)
                lines.push(dim(parts.join(" · ")));
        }
        return [...lines, dim("─".repeat(width))];
    }
    renderCards(width) {
        const d = this.detail;
        if (!d || this.job)
            return [];
        const lines = [];
        if (d.notice)
            lines.push(...wrap(yellow(clean(d.notice)), width, "", 3));
        if (d.thread.lastError && ["failed", "interrupted"].includes(d.thread.state))
            lines.push(...wrap(red(clean(d.thread.lastError)), width, "", 4), dim("[R] run again"));
        if (!this.prompt)
            for (const q of d.decisions) {
                lines.push(...wrap(yellow(`? ${q.kind === "permission" ? "Permission" : "Question"} · ${clean(q.question)}`), width, "", 6));
                if (q.options)
                    lines.push(...wrap(q.options.map((o, i) => `${bold(String(i + 1))} ${oneLine(o.label)}`).join("   "), width, "  "));
                lines.push(dim("  [a] answer"));
            }
        for (const j of d.jobs.filter((x) => x.status === "running"))
            lines.push(row(`${magenta("⚙")} ${oneLine(j.description)}`, dim(`${duration(Date.now() - j.startedAt)} · [J]`), width));
        const list = d.thread.checklist;
        if (list) {
            const done = list.items.filter((i) => i.status === "done").length;
            lines.push(row(bold(oneLine(list.heading)), dim(`${done}/${list.items.length}`), width));
            // Collapsed, the list centers on the current step.
            const at = Math.max(0, list.items.findIndex((i) => i.status !== "done"));
            const start = this.expanded ? 0 : Math.max(0, Math.min(at - 1, list.items.length - CHECKLIST_SHOWN));
            const shown = this.expanded ? list.items : list.items.slice(start, start + CHECKLIST_SHOWN);
            for (const i of shown)
                lines.push(row(` ${CHECK[i.status]} ${i.status === "done" ? dim(oneLine(i.text)) : oneLine(i.text)}`, "", width));
            if (shown.length < list.items.length)
                lines.push(dim(` [e] show ${list.items.length - shown.length} more`));
        }
        if (d.artifacts.length)
            lines.push(...wrap(d.artifacts.slice(0, 5).map((a) => cyan(`[${a.mimeType.startsWith("image/") ? "🖼" : "📄"} ${oneLine(a.title)}${a.version > 1 ? ` v${a.version}` : ""}]`)).join(" "), width, "", 2));
        return lines.length ? [dim("─".repeat(width)), ...lines] : [];
    }
    hints(width) {
        if (this.job)
            return ["[Esc] back  [x] stop job  [J] jobs  [q] close"];
        const t = this.thread, keys = ["[r] reply"];
        if (this.pendingDecisions().length)
            keys.push("[a] answer");
        keys.push(this.detailed ? "[v] summary" : "[v] live detail", "[e] expand");
        if (this.split())
            keys.push("[<] [>] or drag: width");
        if (this.detail?.artifacts.length)
            keys.push("[o] open file");
        if (this.detail?.jobs.length)
            keys.push("[J] jobs");
        keys.push("[l] log", "[L] all logs");
        if (t && ["running", "waiting_user", "queued"].includes(t.state))
            keys.push("[s] stop");
        if (t && ["failed", "interrupted", "stopped"].includes(t.state))
            keys.push("[R] run again");
        if (t?.state === "resolved")
            keys.push("[R] reopen");
        return wrap([...keys, "[q] close"].join("  "), width);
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
            return [...wrap(clean(m.text), width, m.author === "user" ? `${cyan("│")} ` : `${dim("│")} `, this.expanded ? Infinity : 30), ...(extras ? [`${dim("│")} ${extras}`] : [])];
        });
        const status = i.status && i.status !== "applied" ? ` · ${i.status === "accepted" ? "queued" : i.status}` : "";
        const note = i.note ? wrap(italic(`Coordinator: ${clean(i.note)}`), width, `${dim("│")} `) : [];
        const ids = () => i.messages.map((m) => m.id).join(", ");
        switch (item.kind) {
            case "task": return [
                row(dim(`New thread from project chat · ${ids()}${status}`), dim(age(item.at)), width), ...messages(),
                ...(this.thread?.brief && !i.messages.some((m) => m.text.trim() === this.thread.brief.trim()) ? wrap(italic(`Brief: ${clean(this.thread.brief)}`), width, `${dim("│")} `, this.expanded ? Infinity : 6) : []),
            ];
            case "project_relay": return [row(dim(`${i.messages.length} message${i.messages.length === 1 ? "" : "s"} forwarded from project chat ↗ · ${ids()}${status}`), dim(age(item.at)), width), ...messages(), ...note];
            case "direct_thread": return [row(dim(`You · ${ids()}${status}`), dim(age(item.at)), width), ...messages()];
            case "decision_answer": return i.messages.length ? [row(dim(`Answer from project chat · ${ids()}${status}`), dim(age(item.at)), width), ...messages()] : [dim(`Answer sent${status}`)];
            case "peer_in": return [row(magenta(`↔ From ${i.peer} · ${oneLine(i.summary)}`), dim(age(item.at)), width), ...(this.expanded ? wrap(clean(i.text), width, "  ") : [])];
            case "peer_out": return [row(magenta(`↔ Sent to ${i.peer} · ${oneLine(i.summary)}`), dim(age(item.at)), width), ...(this.expanded ? wrap(clean(i.text), width, "  ") : [])];
            case "job": return [row(dim(`⚙ ${oneLine(String(i.text ?? "Background job finished"))}`), dim(age(item.at)), width)];
            case "decision": return [
                row(yellow(`? ${i.id}${i.status === "pending" ? "" : ` · ${i.outcome ?? i.status}`}`), dim(age(item.at)), width), ...wrap(clean(i.question), width, "  "),
                ...(i.answer ? wrap(green(`→ ${clean(i.answer)}`), width, "  ") : []),
            ];
            case "update": return [
                ...new Markdown(clean(i.text), 0, 0, markdownTheme).render(width).map((line) => line.trimEnd()),
                ...(i.artifactIds?.length ? [dim(`Files: ${i.artifactIds.join(", ")}`)] : []), row("", dim(age(item.at)), width),
            ];
            default: return [];
        }
    }
    renderStream(width) {
        if (!this.stream.length)
            return [dim(this.thread?.state === "running" ? "Waiting for the next output…" : "Live output appears here while the thread runs.")];
        const max = this.expanded ? Infinity : OUTPUT_SHOWN;
        return this.stream.flatMap((s) => {
            if (s.kind === "tool") {
                const color = s.error ? red : s.done ? green : cyan;
                const output = clean(s.text).trimEnd();
                return [...wrap(`${color(s.done ? (s.error ? "✗" : "✓") : "▶")} ${bold(clean(s.tool ?? ""))} ${dim(clean(s.args ?? ""))}`, width, "", this.expanded ? Infinity : 3), ...(output ? wrap(paintDiff(output), width, "  ", max) : []), ""];
            }
            const text = clean(s.text).trim();
            if (!text)
                return [];
            return [...(s.kind === "thinking" ? wrap(dim(italic(text)), width, "", max) : s.kind === "status" ? wrap(yellow(text), width) : wrap(text, width)), ""];
        });
    }
    renderJob(width) {
        const j = this.job;
        return [row(bold(`${j.id} · ${oneLine(j.description)}`), dim(`${j.status}${j.exitCode === null ? "" : ` · exit ${j.exitCode}`}`), width), ...wrap(dim(`$ ${clean(j.command)}`), width), "", ...wrap(clean(j.output) || dim("(no output yet)"), width)];
    }
    // Keys ------------------------------------------------------------------------------------------------------------------------------------------
    back() { this.job = undefined; }
    event(event) {
        if (this.job && event.type.startsWith("job_"))
            this.showJob(this.job.id);
    }
    showJob(id) { this.act(async () => { this.job = await this.request("job_output", { jobId: id, tailLines: 500 }); this.render(); }); }
    stopJob(job) {
        this.confirm(`Stop ${job.id} · ${job.description}?`, async () => { await this.request("stop_job", { jobId: job.id }); this.say(`Stopping ${job.id}`); });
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
        switch (key) {
            case "r":
                this.job = undefined;
                return this.reply(t.id, t.title);
            case "v":
                this.detailed = !this.detailed;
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
            case "R":
                if (t.state === "resolved")
                    this.act(async () => { await this.request("resolve_task", { threadId: t.id, resolved: false }); this.say(`Reopened ${t.id}. Press r to reply.`); });
                else if (["failed", "interrupted", "stopped"].includes(t.state))
                    this.act(async () => { await this.request("retry_task", { threadId: t.id }); this.say(`Running ${t.id} again`); });
                else
                    this.say(`${t.id} does not need a retry`);
                return;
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
        return text;
    return text.split("\n").map((l) => (l.startsWith("+") ? green(l) : l.startsWith("-") ? red(l) : l)).join("\n");
}
