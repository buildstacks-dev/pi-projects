import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findEditors } from "./editors.js";
import { openFile } from "./open-file.js";
import { CURSOR_MARKER, decodePrintableKey, Editor, isKeyRelease, matchesKey, ScrollView, sliceByColumn, stripTerminalSequences, TuiAltScreen, truncateToWidth, visibleWidth, VStack, } from "@earendil-works/pi-tui";
import { WireClient } from "../protocol/client.js";
import { readLock } from "../protocol/launch.js";
import { parsePalette } from "../protocol/palette.js";
import { restartText, VERSION } from "../protocol/wire.js";
import { accent, bold, clean, clip, editorTheme, error as failure, muted, oneLine, paint, roomy, row, rule, scrollbar, setPalette, setTint, STATE, styled, warning, wrap } from "./style.js";
import { throttle } from "./render-throttle.js";
/** How long a pane keeps Pi's last colors while no coordinator is connected, so a reload does not flash. */
const PALETTE_GRACE_MS = 5000;
/** Lines that are rebuilt on every render. */
export class Lines {
    build;
    handleMouse;
    constructor(build) {
        this.build = build;
    }
    render(width) { return this.build(width).map((line) => paint(truncateToWidth(line, width))); }
    invalidate() { }
}
/**
 * One line of keys. The least useful are left out when they do not fit; `last` always stays.
 * `keepQuestionKeys` keeps a selected question's open and answer keys, shortening their labels rather than dropping either.
 */
export function hintLine(hints, width, last, keepQuestionKeys = false) {
    const draw = ([key, label]) => `${bold(key)} ${muted(label)}`;
    const actions = hints.filter(([key]) => key !== "q");
    const shown = actions.map(draw), end = last ? [draw(last)] : [];
    const close = hints.find(([key]) => key === "q");
    const opensAndAnswers = actions.slice(0, 2).some(([key]) => key === "Enter") && actions.slice(0, 2).some(([key]) => key === "a");
    if (close) {
        // Keep the first two actions (often open and answer) alongside close and help.
        for (const count of [2, 1]) {
            const keys = [...shown.slice(0, count), draw(close), ...end];
            if (visibleWidth(keys.join("   ")) <= width)
                break;
            if (visibleWidth(keys.join("  ")) <= width)
                return keys.join("  ");
            if (visibleWidth(keys.join(" ")) <= width)
                return keys.join(" ");
            if (count === 2 && keepQuestionKeys && opensAndAnswers) {
                // Keep open and answer together. q can lose its label; if it is still too wide, answer can too.
                const pair = shown.slice(0, 2);
                const compact = [pair[0], bold(actions[1][0]), bold("q"), ...end];
                const keys = [...actions.slice(0, 2).map(([key]) => bold(key)), bold("q"), ...end];
                for (const together of [[...pair, bold("q"), ...end], compact, keys]) {
                    for (const gap of ["   ", "  ", " "])
                        if (visibleWidth(together.join(gap)) <= width)
                            return together.join(gap);
                }
            }
        }
        if (visibleWidth([shown[0], draw(close), ...end].join("   ")) <= width)
            end.unshift(draw(close));
        else if (visibleWidth([shown[0], bold("q"), ...end].join(" ")) <= width)
            return [shown[0], bold("q"), ...end].join(" ");
        else if (visibleWidth([draw(close), ...end].join(" ")) <= width)
            return [draw(close), ...end].join(" ");
        else if (visibleWidth([bold("q"), ...end].join(" ")) <= width)
            return [bold("q"), ...end].join(" ");
    }
    while (shown.length && visibleWidth([...shown, ...end].join("   ")) > width)
        shown.pop();
    return [...shown, ...end].join("   ");
}
const pad = (text, width) => text + " ".repeat(Math.max(0, width - visibleWidth(text)));
const documentRows = (lines, row, count) => lines.slice(row, row + count).map((line) => stripTerminalSequences(line).trimEnd());
/** Observe completed frames, not the temporary absence of a layout while drawing one. */
class ThreadScreen extends TuiAltScreen {
    rendered;
    reset;
    constructor(terminal, copy, rendered, reset) {
        super(terminal, undefined, undefined, { copySelection: async (text) => copy(text) });
        this.rendered = rendered;
        this.reset = reset;
    }
    doRender() { super.doRender(); this.rendered(); }
    resetTextSelection() { super.resetTextSelection(); this.reset(); }
}
/** Connection, prompts, notices and key handling shared by the Overview pane and the worker tabs. */
export class BaseApp {
    options;
    tui;
    client;
    snapshot;
    prompt;
    footer;
    editor;
    drafts = new Map();
    renders;
    clock;
    notice;
    offline = "Connecting…";
    loading = false;
    loadAgain = false;
    stopped = false;
    returning = false;
    root;
    help = false;
    helpScroll = new ScrollView(new Lines((width) => this.renderHelp(width)), { primary: true, scrollbar: "auto", ...scrollbar });
    helpRoot;
    paletteTimer;
    selection;
    staleDocumentSelection = false;
    gesture;
    renderedSelectionView;
    modal;
    modalMouse = false;
    lastColumns;
    lastRows;
    constructor(options) {
        this.options = options;
        this.lastColumns = options.terminal.columns;
        this.lastRows = options.terminal.rows;
        // pi-tui handles mouse input before application listeners. Observe the terminal's
        // individual SGR events first so a new gesture cannot reuse the previous quote.
        const terminal = options.threadId ? new Proxy(options.terminal, {
            get: (target, prop) => {
                if (prop === "start")
                    return (onInput, onResize) => target.start((data) => this.onRawInput(data, onInput), () => { this.onTerminalResize(); onResize(); });
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        }) : options.terminal;
        this.tui = options.threadId
            ? new ThreadScreen(terminal, (text) => this.onCopySelection(text), () => this.onSelectionFrame(), () => {
                this.gesture = this.selection = undefined;
                this.staleDocumentSelection = false;
                this.render();
            })
            : new TuiAltScreen(terminal);
        this.renders = throttle(() => { if (!this.stopped)
            this.tui.requestRender(); });
        this.editor = new Editor(this.tui, editorTheme);
        this.editor.onSubmit = (text) => this.submit(text);
        this.editor.onChange = () => { if (this.prompt?.kind === "edit")
            this.setDraft(this.prompt.key, this.editor.getExpandedText()); };
        this.footer = { render: (width) => this.renderFooter(width).map((line) => paint(line)), invalidate: () => this.editor.invalidate() };
        this.helpRoot = new VStack([
            { component: new Lines((width) => [` ${row(bold("Help"), muted(this.scope === "overview" ? "Overview" : this.scope), width - 2)}`]), shrink: 0 },
            { component: this.helpScroll, grow: 1, shrink: 1, basis: 0, minSize: 1 }, { component: this.footer, shrink: 0 },
        ]);
        this.tui.addInputListener((data) => this.input(data));
        this.clock = setInterval(() => this.render(), this.clockMs);
    }
    clockMs = 5000;
    /** A footer key that must stay visible in a narrow pane, in place of the usual help hint. */
    footerLast(_width) { return undefined; }
    /** The colors changed: forget anything that was styled before. */
    restyled() { }
    layout(root) { this.root = root; this.tui.setLayoutRoot(root); }
    event(_event) { }
    ephemeral(_frame) { }
    /** Escape with nothing open. */
    back() { }
    start() { this.tui.start(); this.watchTerminal(); void this.connect(); }
    quit(code = 0) {
        if (this.stopped)
            return;
        this.stopped = true;
        clearInterval(this.clock);
        clearTimeout(this.paletteTimer);
        this.closeModal();
        this.renders.dispose();
        this.client?.close();
        this.options.terminal.setProgramStatus({ state: "clear" });
        this.tui.stop();
        this.options.onExit(code);
    }
    render() { this.renders.request(); }
    // Colors ----------------------------------------------------------------------------------------------------------------------------
    /** Applies the palette the project shares. Without a usable one, the last colors stay for a moment and then the terminal's own return. */
    usePalette(value) {
        const palette = parsePalette(value);
        if (palette) {
            clearTimeout(this.paletteTimer);
            this.paletteTimer = undefined;
            setPalette(palette);
            this.repaint();
        }
        else if (!this.stopped)
            this.paletteTimer ??= setTimeout(() => { this.paletteTimer = undefined; setPalette(undefined); this.repaint(); }, PALETTE_GRACE_MS);
    }
    repaint() {
        this.restyled();
        this.editor.invalidate();
        this.modal?.component.invalidate();
        this.render();
    }
    /** Follows the terminal's own background, for panes that have no palette. */
    watchTerminal() {
        let exact = false;
        const use = ({ background, foreground }) => {
            if (!background)
                return;
            exact = true;
            // A small step from the terminal's own background toward its text color suits light and dark themes.
            const to = foreground ?? (background.r + background.g + background.b > 382 ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 });
            const mix = (from, target) => Math.round(from + (target - from) * 0.07);
            setTint(`\u001b[48;2;${mix(background.r, to.r)};${mix(background.g, to.g)};${mix(background.b, to.b)}m`);
            this.render();
        };
        // Rex may report only "dark" or "light", so a plain gray stands in until the exact background is known.
        const scheme = (value) => {
            if (exact)
                return;
            setTint(value === "dark" ? "\u001b[48;5;235m" : "\u001b[48;5;254m");
            this.render();
        };
        const ask = () => void this.tui.queryTerminalColors({ timeoutMs: 1000, onLateReply: use }).then(use, () => { });
        // Fires for the reply to the query below, and again when the terminal switches theme.
        this.tui.onTerminalColorSchemeChange((value) => { exact = false; scheme(value); ask(); });
        this.tui.setTerminalColorSchemeNotifications(true);
        this.options.terminal.write("\u001b[?996n");
        ask();
    }
    // Connection ------------------------------------------------------------------------------------------------------------------------
    async connect() {
        while (!this.stopped) {
            const lock = readLock(this.options.projectsRoot, this.options.projectId);
            if (!lock)
                this.offline = "The project is not running. Open it in Pi with /project open.";
            else
                try {
                    const client = await WireClient.connect(lock.socketPath, 1000);
                    // A palette can arrive together with the reply to hello. It is newer than the one in the reply, also when it is empty.
                    let ready = false, newer;
                    client.onEphemeral = (frame) => {
                        if (frame.type === "project_closed")
                            this.quit();
                        else if (frame.type === "palette") {
                            if (ready)
                                this.usePalette(frame.palette);
                            else
                                newer = frame;
                        }
                        else {
                            this.ephemeral(frame);
                            this.render();
                        }
                    };
                    const hello = await client.hello({ role: "viewer", projectId: this.options.projectId, scope: this.scope, rexBlock: process.env.REX_BLOCK, version: VERSION, returning: this.returning });
                    this.returning = true;
                    if (this.stopped) {
                        client.close();
                        return;
                    }
                    this.client = client;
                    this.snapshot = hello.snapshot;
                    ready = true;
                    this.usePalette((newer ?? hello).palette);
                    client.onEvent = (event) => { this.event(event); void this.refresh(); };
                    client.onClose = () => { this.client = undefined; this.offline = "Reconnecting…"; this.usePalette(undefined); this.render(); if (!this.stopped)
                        setTimeout(() => void this.connect(), 300); };
                    await this.refresh();
                    return;
                }
                catch (error) {
                    this.offline = `Cannot reach the project: ${error.message}`;
                }
            this.render();
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }
    async refresh() {
        if (this.loading) {
            this.loadAgain = true;
            return;
        }
        this.loading = true;
        try {
            do {
                this.loadAgain = false;
                const client = this.client;
                if (!client)
                    return;
                this.snapshot = await client.request("get_snapshot", {}, 10_000);
                await this.load(client);
                this.reportStatus();
            } while (this.loadAgain);
        }
        catch (error) {
            this.say(error.message, true);
        }
        finally {
            this.loading = false;
            this.render();
        }
    }
    pendingDecisions() { return this.snapshot?.decisions ?? []; }
    reportStatus() {
        const decisions = this.pendingDecisions();
        this.options.terminal.setProgramStatus(decisions.length
            ? { state: "blocked", app: "pi-projects", kind: decisions.some((d) => d.kind === "permission") ? "permission" : "question", message: oneLine(`${decisions[0].threadId}: ${decisions[0].question}`) }
            : { state: "clear" });
    }
    async request(op, body = {}) {
        if (!this.client)
            throw new Error(this.offline);
        try {
            return await this.client.request(op, body);
        }
        catch (error) {
            const e = error;
            if (e.code !== "NEEDS_CONFIRM" || !e.data?.outside || body.outsideConfirmed === true)
                throw error;
            const go = await this.askOutside(e.data.outside);
            if (!go)
                throw new Error("Cancelled. Nothing was changed.");
            return this.client.request(op, { ...body, outsideConfirmed: true });
        }
    }
    askOutside(outside) {
        const notice = String(outside.notice ?? "Continue with this outside agent?");
        return new Promise((resolve) => {
            this.pick(notice, [
                { label: "Cancel", run: () => resolve(false) },
                { label: "Continue", run: () => resolve(true) },
            ], () => resolve(false));
        });
    }
    /** Runs an action and shows its error in the footer. */
    act(run) { void (async () => run())().catch((error) => this.say(error.message, true)); }
    // Footer and prompts ------------------------------------------------------------------------------------------------------------------
    say(text, error = false) { this.notice = { text: oneLine(text), error, until: Date.now() + (error ? 8000 : 4000) }; this.render(); }
    setPrompt(prompt) {
        if (this.options.threadId)
            this.clearSelection();
        const wasEditing = this.prompt?.kind === "edit";
        this.prompt = prompt;
        if (!prompt || wasEditing || prompt.kind === "edit")
            this.tui.setFocus(prompt?.kind === "edit" ? this.editor : null);
        this.render();
    }
    confirm(text, run) { this.setPrompt({ kind: "confirm", text, run }); }
    pick(text, choices, dismiss) {
        if (choices.length)
            this.setPrompt({ kind: "pick", text, choices, index: 0, dismiss });
    }
    /** Opens the editor. Drafts are kept by key until sent. */
    edit(key, text, run) {
        this.setPrompt({ kind: "edit", key, text, run });
        this.editor.setText(this.draft(key));
    }
    submit(value) {
        const prompt = this.prompt;
        if (prompt?.kind !== "edit")
            return;
        const text = value.trim();
        // The editor clears itself and fires onChange before onSubmit, so take the
        // draft snapshot before setPrompt or a render can observe the empty draft.
        this.draftSending(prompt.key, text);
        this.setPrompt();
        this.drafts.delete(prompt.key);
        if (!text) {
            this.draftSent(prompt.key, true, text, "");
            return;
        }
        this.act(async () => {
            try {
                await prompt.run(text);
                this.draftSent(prompt.key, true, text, this.draft(prompt.key));
            }
            catch (error) {
                const later = this.draft(prompt.key);
                const restored = later.trim() ? `${text}\n\n${later}` : text;
                // Let the viewer map its comment spans into the restored draft before it is set.
                this.draftSent(prompt.key, false, text, later);
                this.setDraft(prompt.key, restored);
                if (this.prompt?.kind === "edit" && this.prompt.key === prompt.key)
                    this.editor.setText(restored);
                throw error;
            }
        });
    }
    closePrompt() {
        if (this.prompt?.kind === "edit")
            this.setDraft(this.prompt.key, this.editor.getExpandedText());
        this.setPrompt();
    }
    onRawInput(data, forward) {
        const packet = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
        if (!packet) {
            if (data === "\u001b[O") {
                this.modalMouse = false;
                this.gesture = undefined;
            }
            forward(data);
            this.checkSelection();
            return;
        }
        const code = Number(packet[1]), release = packet[4] === "m";
        const wheel = (code & 64) !== 0, press = !release && (code & 32) === 0;
        const x = Number(packet[2]) - 1, y = Number(packet[3]) - 1;
        if (!wheel && this.modal) {
            const b = this.modal.overlay.getBounds();
            const inside = b && x >= b.col && x < b.col + b.width && y >= b.row && y < b.row + b.height;
            // The editor already has focus. Keep its clicks out of the underlying selection gesture.
            if (press)
                this.modalMouse = !!inside;
            if (this.modalMouse) {
                if (release)
                    this.modalMouse = false;
                return;
            }
        }
        if (!wheel && press && (code & 3) === 0) {
            const view = this.selectionContext();
            this.gesture = view !== undefined && view === this.renderedSelectionView ? { view, start: { x, y }, end: { x, y } } : undefined;
            this.selection = undefined;
            this.staleDocumentSelection = false;
            this.render();
        }
        if (release && this.gesture)
            this.gesture.end = { x, y };
        forward(data);
        if (release)
            this.gesture = undefined;
        this.checkSelection();
    }
    onTerminalResize() {
        const { columns, rows } = this.options.terminal;
        if (columns === this.lastColumns && rows === this.lastRows)
            return;
        this.lastColumns = columns;
        this.lastRows = rows;
        this.clearSelection();
    }
    /** The underlying transcript or job, distinct from transient views. */
    selectionView() { return this.scope; }
    selectionContext() {
        if (!this.help && !this.prompt && !this.tui.hasOverlay())
            return this.selectionView();
    }
    /** Tag presses dispatched to scroll content, whose coordinates survive scrolling. */
    selectablePane(build, options) {
        const source = { lines: [] };
        const content = new Lines((width) => {
            const next = build(width);
            const saved = this.selection?.document;
            if (saved?.source === source) {
                const current = documentRows(next, saved.row, saved.lines.length);
                if (saved.lines.some((line, i) => line !== current[i])) {
                    // Forget only our quote. The frame may be in the middle of a drag;
                    // mouse selection and copy-on-release belong entirely to pi-tui.
                    this.selection = undefined;
                    this.staleDocumentSelection = true;
                    this.render();
                }
            }
            source.lines = next;
            return next;
        });
        const pane = new ScrollView(content, options);
        pane.handleMouse = (event) => {
            const g = this.gesture;
            if (g && event.type === "press" && event.button === "left") {
                const row = Math.max(0, Math.min(source.lines.length - 1, pane.scrollTop + event.y));
                g.document = { source, pane, row, top: event.screenY - event.y };
            }
            else if (g?.document?.pane === pane && event.type === "release") {
                g.document.top = event.screenY - event.y;
            }
            return undefined; // pi-tui still selects, scrolls and copies as usual
        };
        return pane;
    }
    captureDocument(anchor, end, text) {
        const { source, pane, row, top } = anchor;
        const quote = text.split("\n");
        // pi-tui keeps the press row in document coordinates even while scrolling.
        // The copied line count gives the span without depending on private bounds
        // (including a reverse drag, a wrapped line, or a multi-click).
        const back = row - quote.length + 1;
        const endRow = pane.scrollTop + Math.max(0, Math.min(pane.viewportHeight - 1, end.y - top));
        for (const start of new Set(endRow < row ? [back, row] : [row, back])) {
            if (start < 0)
                continue;
            const lines = documentRows(source.lines, start, quote.length);
            if (lines.length !== quote.length)
                continue;
            const matches = quote.every((part, i) => quote.length === 1 ? lines[i].includes(part)
                : i === 0 ? lines[i].endsWith(part) : i === quote.length - 1 ? lines[i].startsWith(part) : lines[i] === part);
            if (matches)
                return { source, row: start, lines };
        }
    }
    fixedLines(start, end) {
        // Outside a scroll view pi-tui uses screen coordinates. Compare the selected
        // cells against later frames. A multi-click may select more than the pointer.
        const width = this.options.terminal.columns, wholeRow = start.x === end.x && start.y === end.y;
        return this.tui.getScreenLines().slice(start.y, end.y + 1).map((line, i) => {
            const from = i === 0 && !wholeRow ? start.x : 0;
            const to = start.y + i === end.y && !wholeRow ? end.x + 1 : width;
            return stripTerminalSequences(sliceByColumn(line, from, to - from, true)).trimEnd();
        });
    }
    onCopySelection(text) {
        this.options.terminal.write(`\u001b]52;c;${Buffer.from(text).toString("base64")}\u0007`);
        const g = this.gesture;
        if (g && g.view === this.selectionContext() && text.trim()) {
            const forward = g.start.y < g.end.y || (g.start.y === g.end.y && g.start.x <= g.end.x);
            const [start, end] = forward ? [g.start, g.end] : [g.end, g.start];
            if (g.document) {
                const document = this.captureDocument(g.document, g.end, text);
                if (document)
                    this.selection = { view: g.view, text, document };
            }
            else
                this.selection = { view: g.view, text, fixed: { start, end, lines: this.fixedLines(start, end) } };
            this.render();
        }
        return true;
    }
    onSelectionFrame() {
        this.renderedSelectionView = this.selectionContext();
        this.checkSelection();
    }
    checkSelection() {
        const s = this.selection;
        if (!s)
            return;
        if (s.view !== this.selectionView())
            return this.clearSelection();
        // Help swaps out the layout. The comment box can cover screen-coordinate
        // selections, but leaves document coordinates intact. Recheck obscured
        // selections once their source is visible again.
        if (this.help || (this.modal && s.fixed))
            return;
        if (!this.tui.hasActiveSelection())
            return this.clearSelection();
        if (s.fixed && this.renderedSelectionView === s.view) {
            const { start, end, lines } = s.fixed;
            const current = this.fixedLines(start, end);
            if (lines.length !== current.length || lines.some((line, i) => line !== current[i]))
                this.clearSelection();
        }
    }
    /** Render hints from the last validated capture, rather than querying a half-built layout. */
    hasCommentSelection() { return !!this.selection && this.selection.view === this.selectionContext(); }
    selectedText() {
        this.checkSelection();
        // An explicit comment attempt can dismiss an outdated, completed highlight.
        // Rendering never resets pi-tui on a document edit, and a new press forgets this flag.
        if (this.staleDocumentSelection && !this.gesture)
            this.clearSelection();
        return this.hasCommentSelection() ? this.selection.text : undefined;
    }
    clearSelection() { this.tui.resetTextSelection(); }
    draft(key) { return this.drafts.get(key) ?? ""; }
    setDraft(key, text) { if (text)
        this.drafts.set(key, text);
    else
        this.drafts.delete(key); }
    /** A reply draft is about to be sent; the draft text is still available to the editor. */
    draftSending(_key, _text) { }
    /** The send finished. On failure the draft is about to be restored from sent + later. */
    draftSent(_key, _ok, _sent, _later) { }
    showModal(component, options, hints, cancel) {
        this.closeModal();
        this.modal = { overlay: this.tui.showOverlay(component, options), component, hints, cancel };
        this.render();
    }
    closeModal() {
        const active = this.modal;
        if (!active)
            return;
        this.modal = undefined;
        this.modalMouse = false;
        active.overlay.hide();
        if (this.selection?.fixed && !this.stopped)
            this.tui.renderNow();
        this.render();
    }
    renderFooter(full) {
        const width = Math.max(8, full - 2), rows = this.options.terminal.rows || 40, short = !roomy(rows);
        const prompt = this.prompt, lines = [];
        if (!this.client)
            lines.push(...clip(warning(this.offline), width, "", prompt && short ? 1 : 3));
        const restart = this.client && this.snapshot?.restart;
        if (restart)
            lines.push(...clip((restart.problem ? failure : muted)(`${restartText(this.snapshot)}${restart.holding.length ? " /project restart in Pi interrupts them." : ""}`), width, "", prompt || short ? 1 : 3));
        if (this.notice && this.notice.until > Date.now())
            lines.push(...clip((this.notice.error ? failure : accent)(this.notice.text), width, "", prompt && short ? 1 : 3));
        // Enter acts on what is typed or chosen, so that and the keys always show. The question gives up lines first, then the other choices.
        const room = Math.max(2, rows - (short ? 3 : 9) - 2 - lines.length);
        const question = prompt ? wrap(styled(clean(prompt.text), prompt.kind === "confirm" ? warning : bold), width) : [];
        const ask = (most) => { const n = Math.max(1, Math.min(8, most)); return question.length <= n ? question : n === 1 ? clip(question.join(" "), width) : [...question.slice(0, n - 1), muted(`… ${question.length - n + 1} more lines`)]; };
        if (prompt?.kind === "confirm")
            lines.push(...ask(room), hintLine([["y", "yes"], ["any other key", "no"]], width));
        else if (prompt?.kind === "pick") {
            const { choices, index } = prompt;
            const draw = (i, most) => {
                const c = choices[i], on = i === index;
                return clip(`${on ? accent("›") : " "} ${i < 9 ? bold(String(i + 1)) : " "} ${on ? accent(oneLine(c.label)) : oneLine(c.label)}${c.description ? muted(` · ${oneLine(c.description)}`) : ""}`, width, "", most);
            };
            let shown = choices.map((_, i) => draw(i, 2)), first = 0, head = ask(8);
            const all = head.length + shown.flat().length <= room;
            if (!all) {
                head = ask(room - Math.max(draw(index, 3).length, Math.min(3, choices.length)));
                const left = room - head.length, active = draw(index, Math.min(3, left)), others = Math.min(choices.length - 1, left - active.length);
                first = Math.max(0, Math.min(index - Math.floor(others / 2), choices.length - 1 - others));
                shown = Array.from({ length: others + 1 }, (_, n) => (first + n === index ? active : draw(first + n, 1)));
            }
            lines.push(...head, ...shown.flat(), hintLine([["Enter", "choose"], ["Esc", "cancel"], ...(shown.length < choices.length ? [["↑ ↓", `${choices.length} choices`]] : [])], width));
        }
        else if (prompt?.kind === "edit") {
            let box = this.editor.render(width);
            if (box.length > room - 1) {
                const cursor = Math.max(0, box.findIndex((line) => line.includes(CURSOR_MARKER) || line.includes("\u001b[7m"))), left = Math.max(1, room - 1);
                const from = Math.max(0, Math.min(cursor - Math.floor(left / 2), box.length - left));
                box = box.slice(from, from + left);
            }
            lines.push(...ask(room - box.length), ...box, hintLine([["Enter", "send"], ["Esc", "save draft"], ["Shift+Enter", "new line"]], width));
        }
        else if (this.modal)
            lines.push(hintLine(this.modal.hints ?? [["Esc", "cancel"]], width));
        else if (this.help)
            lines.push(hintLine([["Esc", "back"], ["↑ ↓", "scroll"]], width));
        else {
            const last = this.footerLast(width);
            const hints = this.hints(width < 62);
            if (last)
                hints.push(["?", "help"]);
            lines.push(hintLine(hints, width, last ?? ["?", "help"], !last));
        }
        return [rule("─".repeat(width)), ...lines].map((line) => ` ${line}`);
    }
    renderHelp(full) {
        const width = Math.max(8, full - 2);
        const block = (group, w) => [bold(accent(group.title)),
            ...(group.keys ?? []).flatMap(([key, label]) => wrap(muted(label), Math.max(8, w - 10)).map((line, i) => `${i ? " ".repeat(10) : `  ${pad(bold(key), 8)}`}${line}`)),
            ...(group.text ?? []).flatMap((text) => wrap(muted(text), w, "  ")), ""];
        const groups = this.helpGroups();
        if (width < 76)
            return ["", ...groups.flatMap((group) => block(group, width))].map((line) => ` ${line}`);
        const half = Math.floor(width / 2), columns = [[], []];
        groups.forEach((group, i) => columns[i % 2].push(...block(group, half - 2)));
        return ["", ...Array.from({ length: Math.max(columns[0].length, columns[1].length) }, (_, i) => ` ${pad(columns[0][i] ?? "", half)}${columns[1][i] ?? ""}`)];
    }
    /** A prompt in a short pane: everything else makes room for it. */
    cramped() { return !!this.prompt && !roomy(this.options.terminal.rows || 40); }
    /** What the marks mean, for the help of both panes. */
    marks = () => ({ title: "Marks", keys: [
            ...["waiting_user", "running", "queued", "idle", "stopping", "stopped", "interrupted", "failed", "resolved"].map((s) => [STATE[s].color(STATE[s].mark), STATE[s].label]),
            ["⎇", "has its own worktree"], ["⚙", "background jobs running"]
        ] });
    toggleHelp(open) {
        if (open) {
            this.checkSelection();
            if (this.gesture)
                this.clearSelection();
            this.helpScroll.scrollToStart();
        }
        else if (!this.selection && this.options.threadId)
            this.clearSelection(); // never carry a Help selection back
        this.help = open;
        // The other view keeps its scroll position while it is not laid out.
        this.tui.setLayoutRoot(open ? this.helpRoot : this.root);
        // Rebuild before handling an immediate `c` after Escape.
        if (!open && this.selection)
            this.tui.renderNow();
        this.render();
    }
    // Keys --------------------------------------------------------------------------------------------------------------------------------------
    input(data) {
        if (isKeyRelease(data))
            return { consume: true };
        // The terminal is in raw mode, so Ctrl+C arrives as a key.
        if (matchesKey(data, "ctrl+c")) {
            this.quit();
            return { consume: true };
        }
        const prompt = this.prompt;
        const escape = matchesKey(data, "escape");
        if (this.modal) {
            if (!escape) {
                this.render();
                return undefined;
            }
            const cancel = this.modal.cancel;
            this.closeModal();
            cancel?.();
            return { consume: true };
        }
        if (prompt?.kind === "edit") {
            if (!escape) {
                this.render();
                return undefined;
            }
            this.closePrompt();
            return { consume: true };
        }
        const char = decodePrintableKey(data) ?? (data.length === 1 && data >= " " ? data : "");
        if (prompt?.kind === "confirm") {
            this.closePrompt();
            if (char.toLowerCase() === "y")
                this.act(prompt.run);
            return { consume: true };
        }
        if (prompt?.kind === "pick") {
            const step = matchesKey(data, "up") || char === "k" ? -1 : matchesKey(data, "down") || char === "j" ? 1 : 0;
            const direct = /^[1-9]$/.test(char) ? prompt.choices[Number(char) - 1] : undefined;
            if (escape) {
                this.closePrompt();
                if (prompt.dismiss)
                    this.act(prompt.dismiss);
            }
            else if (step) {
                prompt.index = (prompt.index + step + prompt.choices.length) % prompt.choices.length;
                this.render();
            }
            else if (direct || matchesKey(data, "enter")) {
                this.closePrompt();
                this.act((direct ?? prompt.choices[prompt.index]).run);
            }
            return { consume: true };
        }
        if (this.help) {
            if (escape || char === "?")
                this.toggleHelp(false);
            else if (char === "q")
                this.quit();
            else if (matchesKey(data, "up") || char === "k")
                this.helpScroll.scrollBy(-1);
            else if (matchesKey(data, "down") || char === "j")
                this.helpScroll.scrollBy(1);
            else if (!char)
                return undefined;
            return { consume: true };
        }
        if (char === "?" && !this.capturesText()) {
            this.toggleHelp(true);
            return { consume: true };
        }
        if (escape) {
            this.back();
            this.render();
            return { consume: true };
        }
        const named = ["up", "down", "enter", "tab", "shift+tab", "backspace"].find((k) => matchesKey(data, k));
        if (!named && !char)
            return undefined; // Page keys, search and the mouse belong to the scroll view.
        if (!this.capturesText() && (char === "q")) {
            this.quit();
            return { consume: true };
        }
        this.key(named ?? char, data);
        this.render();
        return { consume: true };
    }
    capturesText() { return false; }
    // Actions both views share --------------------------------------------------------------------------------------------------------------------
    answer(decision) {
        const head = `${decision.threadId} · ${decision.question}`;
        const send = (outcome, answer) => async () => {
            await this.request("answer_decision", { decisionId: decision.id, outcome, answer });
            await this.refresh();
            this.say(outcome === "ignored" ? `Ignored ${decision.id}` : `Answered ${decision.id}: ${answer}`);
        };
        const dialog = decision.source === "rpc_ui";
        const write = () => this.edit(`answer:${decision.id}`, head, async (text) => {
            // Free text about a worktree is a message, never a command to merge or discard it.
            if (decision.source === "worktree")
                await this.request("reply_thread", { threadId: decision.threadId, text });
            else if (!dialog || decision.method === "input" || decision.method === "editor")
                await send("answered", text)();
            else {
                await this.request("decision_text", { decisionId: decision.id, text });
                this.say("Sent to the coordinator to interpret");
                return;
            }
            this.say(`Sent to ${decision.threadId}`);
        });
        const choices = decision.method === "confirm" ? [{ label: "Yes", run: send("approved", "yes") }, { label: "No", run: send("declined", "no") }]
            : (decision.options ?? []).map((o) => ({ label: o.label, description: o.description, run: send("answered", o.label) }));
        if (!choices.length || dialog || decision.allowFreeform)
            choices.push({ label: decision.source === "worktree" ? "Message the thread instead…" : "Answer in your own words…", run: write });
        if (dialog && decision.method !== "confirm")
            choices.push({ label: "Cancel this request", run: send("declined", "declined") });
        choices.push({ label: "Ignore", description: "Dismiss without approving anything", run: send("ignored", "") });
        this.pick(head, choices);
    }
    reply(threadId, title) {
        this.edit(`reply:${threadId}`, `Reply directly to ${threadId} · ${title} (or /model <provider/id>)`, (text) => this.sendReply(threadId, title, text));
    }
    async sendReply(threadId, title, text, reopen = false) {
        const command = /^\/model(?:\s+([\s\S]*))?$/.exec(text.trim());
        if (command) {
            await this.changeModel(threadId, (command[1] ?? "").trim());
            return;
        }
        try {
            await this.request("reply_thread", { threadId, text, reopen });
            this.say(`Sent to ${threadId}`);
        }
        catch (error) {
            if (error.code !== "TARGET_RESOLVED")
                throw error;
            this.confirm(`${threadId} · ${title} is resolved. Reopen it and send?`, () => this.sendReply(threadId, title, text, true));
        }
    }
    /** A viewer pane is the user's own keyboard, so this changes the model directly and never sends the command to the thread. */
    async changeModel(threadId, rest) {
        const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
        const parts = rest.split(/\s+/).filter(Boolean);
        if (!parts.length) {
            const t = this.snapshot?.threads.find((x) => x.id === threadId);
            const name = t?.model ?? this.snapshot?.project.defaultModel ?? "Pi's default model";
            this.say(`${threadId} uses ${name} (${t?.thinkingLevel ?? "medium"}). Type /model <provider/id> [${levels.join("|")}], or /model default.`);
            return;
        }
        const [first, second, ...more] = parts;
        if (more.length || (second && !levels.includes(second)))
            throw new Error(`Usage: /model <provider/id> [${levels.join("|")}], or /model default`);
        let model;
        if (first === "default")
            model = "default";
        else if (/^[^/\s]+\/.+$/.test(first ?? ""))
            model = first;
        else
            throw new Error(`Usage: /model <provider/id> [${levels.join("|")}], or /model default`);
        const result = await this.request("set_thread_model", { threadId, model, ...(second ? { thinkingLevel: second } : {}) });
        this.say(`${result.threadId} now uses ${result.model} (${result.thinkingLevel}) ${result.applies}`);
        await this.refresh();
    }
    stateKeys(t, stop) {
        if (!t || t.state === "stopping")
            return [];
        if (t.state === "resolved")
            return [["R", "reopen"]];
        if (["running", "waiting_user", "queued"].includes(t.state))
            return [[stop, "stop"]];
        return t.state === "idle" ? [["D", "resolve"]] : [["R", "run again"], ["D", "resolve"]];
    }
    resolveThread(t) {
        if (t.state === "resolved")
            return this.say(`${t.id} is already resolved`);
        this.confirm(`Resolve ${t.id} · ${t.title}?`, async () => {
            const result = await this.request("resolve_task", { threadId: t.id, resolved: true });
            this.say(result.decisionId ? "Press a to choose what to do with the worktree." : `Resolved ${t.id}`);
        });
    }
    reopenOrRetry(t) {
        if (t.state === "resolved")
            this.act(async () => { await this.request("resolve_task", { threadId: t.id, resolved: false }); this.say(`Reopened ${t.id}. Press r to reply.`); });
        else if (["failed", "interrupted", "stopped"].includes(t.state))
            this.act(async () => { await this.request("retry_task", { threadId: t.id }); this.say(`Running ${t.id} again`); });
        else
            this.say(`${t.id} does not need a retry`);
    }
    stopThread(threadId) {
        const thread = this.snapshot?.threads.find((t) => t.id === threadId);
        if (!thread || !["running", "waiting_user", "queued"].includes(thread.state)) {
            this.say(`${threadId} is not running`);
            return;
        }
        const jobs = thread.runningJobs ? ` Its ${thread.runningJobs} background job(s) keep running.` : "";
        this.confirm(`Stop ${thread.id} · ${thread.title}?${jobs}`, async () => { await this.request("stop_task", { threadId }); this.say(`Stopping ${threadId}`); });
    }
    // Settings the panes remember, shared by all projects.
    get settingsFile() { return path.join(this.options.projectsRoot, "viewer.json"); }
    settings() { try {
        return JSON.parse(readFileSync(this.settingsFile, "utf8")) ?? {};
    }
    catch {
        return {};
    } }
    remember(change) { try {
        writeFileSync(this.settingsFile, JSON.stringify({ ...this.settings(), ...change }), { mode: 0o600 });
    }
    catch { } }
    /** Writes a thread's log, or all of the project's, as readable files and opens them in the editor the user chose. */
    openLogs(threadId) {
        const { editor } = this.settings();
        if (editor === undefined)
            return this.chooseEditor(() => this.openLogs(threadId));
        this.say(threadId ? `Preparing the log of ${threadId}…` : "Preparing the logs…");
        this.act(async () => {
            const file = (await this.client?.request("write_logs", { threadId }, 120_000))?.path;
            if (!file)
                throw new Error(this.offline);
            const known = findEditors().find((e) => e.name === editor);
            this.say(`${await openFile(file, { editor: known })} · E changes the editor`);
        });
    }
    chooseEditor(then) {
        const pick = (editor) => () => { this.remember({ editor }); if (then)
            then();
        else
            this.say(`Logs open in ${editor || "the system's own app"}`); };
        this.pick("Open logs in which editor?", [...findEditors().map((e) => ({ label: e.name, run: pick(e.name) })),
            { label: "The system's own app", description: "Your default app for Markdown, and the file manager for folders", run: pick("") }]);
    }
    /** Goes to a thread's tab. */
    visit(threadId) {
        this.act(async () => {
            const { problem } = await this.request("open_rex_view", { scope: threadId });
            if (problem)
                this.say(`The tab of ${threadId} is open, but Rex did not switch to it. Check that Remote Control is on in Rex's settings. ${problem}`, true);
        });
    }
    openFile(file, edit = false) {
        if (!file) {
            this.say("This file is no longer available", true);
            return;
        }
        this.say(`Opening ${path.basename(file)}`);
        openFile(file, { edit }).then((message) => this.say(message), (error) => this.say(`Could not open the file: ${error.message}`, true));
    }
}
