import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FG_ROLES, parsePalette, readPalette } from "../protocol/palette.js";
import { OverviewApp } from "../viewer/overview-app.js";
import { paint, setPalette, setTint, wrap } from "../viewer/style.js";
import { ThreadApp } from "../viewer/thread-app.js";
import { coordinator, register, sleep, until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const ENTER = "\r", ESC = "\u001b", DOWN = "\u001b[B";
class FakeTerminal {
    columns;
    rows;
    onInput;
    onResize;
    kittyProtocolActive = false;
    constructor(columns, rows) {
        this.columns = columns;
        this.rows = rows;
    }
    start(onInput, onResize) { this.onInput = onInput; this.onResize = onResize; }
    stop() { }
    async drainInput() { }
    write() { }
    moveBy() { }
    hideCursor() { }
    showCursor() { }
    clearLine() { }
    clearFromCursor() { }
    clearScreen() { }
    setTitle() { }
    setProgress() { }
    setProgramStatus() { }
    type(...keys) { for (const key of keys)
        this.onInput(key); }
    resize(columns, rows) { this.columns = columns; this.rows = rows; this.onResize(); }
}
function view(app, terminal) {
    const raw = () => app.tui.getScreenLines();
    const screen = () => raw().map((l) => stripVTControlCharacters(l)).join("\n");
    const wait = async (what, check) => { try {
        await until(what, check, 15_000);
    }
    catch (e) {
        throw new Error(`${e.message}\n${screen()}`);
    } };
    return { app, terminal, raw, screen, wait, shows: (pattern) => wait(String(pattern), () => pattern.test(screen())) };
}
function open(w, threadId, columns = 80, rows = 40) {
    const terminal = new FakeTerminal(columns, rows);
    const options = { projectId: w.projectId, projectsRoot: w.projectsRoot, threadId, terminal, onExit: () => { } };
    const v = view(threadId ? new ThreadApp(options) : new OverviewApp(options), terminal);
    v.app.start();
    return v;
}
/** Every role in its own shade, so a test can tell which palette and which role drew something. */
const palette = (red) => ({
    fg: Object.fromEntries(FG_ROLES.map((role, i) => [role, `38;2;${red};${i};0`])), bg: { selectedBg: `48;2;${red};0;1`, toolPendingBg: `48;2;${red};0;2` },
});
const fg = (red, role) => `\u001b[38;2;${red};${FG_ROLES.indexOf(role)};0m`;
const selected = (red) => `\u001b[48;2;${red};0;1m`;
/** An Overview without a supervisor, for layouts that would be slow to reach with real threads. */
function offline(columns, rows, change = {}, threadId, detail) {
    const terminal = new FakeTerminal(columns, rows);
    const options = { projectId: "P-x", projectsRoot: "/nonexistent", threadId, terminal, onExit: () => { } };
    const app = threadId ? new ThreadApp(options) : new OverviewApp(options);
    app.connect = async () => { };
    app.client = { request: async () => ({}), close() { } };
    app.snapshot = {
        project: { name: "Notes", workspaceRoot: "/work", allowedRoots: [], defaultModel: null, defaultThinking: "medium" },
        threads: [], decisions: [], artifacts: [], memory: [], jobs: [], progress: { items: [], updatedAt: null }, ...change,
    };
    if (detail)
        app.detail = detail;
    app.start();
    app.render();
    return { ...view(app, terminal), inner: app };
}
const thread = (n, change = {}) => ({
    id: `T${String(n).padStart(2, "0")}`, title: `Task ${n}`, brief: "", state: "idle", checklist: null, liveSubtitle: null, lastError: null, lastActivityAt: Date.now() - n * 1000,
    dependsOn: [], runningJobs: 0, worktree: null, resolvedAt: null, runStartedAt: null, model: null, modelReason: null, thinkingLevel: "medium", costUsd: 0, cwd: "/work", ...change,
});
describe("viewer theme and layout", () => {
    test("a palette can only hold color codes", () => {
        const good = palette(9);
        assert.deepEqual(parsePalette(JSON.parse(JSON.stringify(good))), good);
        for (const bad of [null, undefined, 1, "x", [], {}, { fg: {} }, { fg: { ...good.fg, text: undefined } }, { fg: { ...good.fg, error: "31m\u001b]0;x\u0007" } }, { fg: { ...good.fg, muted: "38;2;256;0;0" } }, { fg: { ...good.fg, dim: "7" } }])
            assert.equal(parsePalette(bad), undefined, JSON.stringify(bad));
        const odd = parsePalette({ fg: { ...good.fg, mdCode: "5", other: "31" }, bg: { selectedBg: "38;5;1", toolPendingBg: "49" } });
        assert.deepEqual([odd.fg.mdCode, odd.fg.other, odd.bg], [undefined, undefined, { toolPendingBg: "49" }], "optional roles that are not valid are left out");
        // A theme may use the terminal's default color, a faint color, and lack a role this version knows.
        const read = readPalette({ getFgAnsi: (role) => { if (role === "mdHr")
                throw new Error("Unknown theme color"); return role === "text" ? "\u001b[39m" : role === "dim" ? "\u001b[38;5;8m\u001b[2m" : "\u001b[38;2;1;2;3m"; }, getBgAnsi: () => "\u001b[48;5;236m" });
        assert.deepEqual([read.fg.text, read.fg.dim, read.fg.mdHr, read.fg.accent, read.bg.selectedBg], ["39", "38;5;8;2", undefined, "38;2;1;2;3", "48;5;236"]);
        assert.equal(readPalette({ getFgAnsi: () => { throw new Error("Theme not initialized"); }, getBgAnsi: () => "" }), undefined);
    });
    test("open panes follow the coordinator's theme without a turn or an event, and keep what the user was doing", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "## Result\n\n`code`" })));
        // Pi has no theme in RPC mode, so an extension stands in for a theme that changes in place under one name.
        const ext = path.join(w.dir, "theme.mjs");
        writeFileSync(ext, `const roles = ${JSON.stringify(FG_ROLES)}; let red = 10;
const ansi = (kind, n) => "\\u001b[" + kind + ";2;" + red + ";" + n + "m";
const theme = { name: "same", getFgAnsi: (r) => ansi(38, roles.indexOf(r) + ";0"), getBgAnsi: (r) => ansi(48, r === "selectedBg" ? "0;1" : "0;2"), fg: (_, t) => t, bg: (_, t) => t, bold: (t) => t };
export default (pi) => pi.registerCommand("recolor", { handler: async (args) => { red = Number(args); globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = theme; } });`);
        register(w);
        const host = await coordinator(w, { extensions: [ext] });
        let overview, tab, late;
        try {
            await host.say("/project open Test");
            await host.say("/recolor 10");
            await w.reconnect();
            const id = await w.start("Colors");
            await w.state(id, "idle");
            const other = await w.start("Second");
            await w.state(other, "idle");
            overview = open(w);
            tab = open(w, id);
            await overview.wait("the first palette", () => overview.raw().some((l) => l.includes(selected(10)) && l.includes("T0")));
            await tab.wait("themed Markdown", () => tab.raw().some((l) => l.includes(fg(10, "mdHeading")) && l.includes("Result")));
            overview.terminal.type(DOWN);
            await overview.shows(/▌ {2}○ T01/);
            tab.terminal.type("r", ..."half a thought");
            await tab.shows(/half a thought/);
            await sleep(300);
            const events = w.events.length, asks = w.asks.length;
            await host.say("/recolor 20");
            await overview.wait("the new selection color", () => overview.raw().some((l) => l.includes(selected(20)) && l.includes("T01")));
            await tab.wait("the restyled Markdown", () => tab.raw().some((l) => l.includes(fg(20, "mdHeading")) && l.includes("Result")));
            for (const v of [overview, tab])
                assert.ok(!v.raw().join("").includes(";2;10;"), "nothing keeps the old colors");
            assert.match(tab.screen(), /half a thought/);
            assert.ok(tab.raw().some((l) => l.includes(fg(20, "borderMuted"))));
            late = open(w);
            await late.wait("a new pane to start with the current colors", () => late.raw().some((l) => l.includes(selected(20))));
            assert.deepEqual([w.events.length, w.asks.length], [events, asks], "no event and no model request");
            assert.ok(!w.asks.some((a) => a.all.includes("38;2;")), "models never see colors");
            assert.ok(!JSON.stringify(await w.snapshot()).includes("38;2;"), "colors are not project state");
            // A coordinator that dies, instead of quitting and closing the panes, takes its colors away after a moment.
            process.kill(host.pi.pid, "SIGKILL");
            await sleep(500);
            assert.ok(overview.raw().some((l) => l.includes(selected(20))), "a short gap does not flash");
            await overview.wait("the terminal's own colors", () => !overview.raw().join("").includes(";2;20;"));
            assert.match(overview.screen(), /▌ {2}○ T01/);
            // Unusable colors change nothing; good ones bring the theme back.
            await w.client.request("set_palette", { palette: { fg: { text: "\u001b[2J" } } });
            await sleep(200);
            assert.match(overview.screen(), /▌ {2}○ T01/);
            await w.client.request("set_palette", { palette: palette(30) });
            await overview.wait("recovery", () => overview.raw().some((l) => l.includes(selected(30))));
        }
        finally {
            for (const v of [overview, tab, late])
                v?.app.quit();
            await host.close();
            await w.close();
            setPalette(undefined);
        }
    });
    test("only the coordinator shares colors, and the newest one wins", async () => {
        const w = await world(() => done);
        const v = open(w);
        try {
            await v.shows(/No threads yet/);
            await assert.rejects(v.app.client.request("set_palette", { palette: palette(1) }), /Only the coordinator/);
            await w.client.request("set_palette", { palette: palette(40) });
            await v.wait("the first coordinator", () => v.raw().join("").includes(";2;40;"));
            const old = w.client;
            w.client = undefined; // reconnect() closes the client it knows; keep the old one connected, as after a takeover.
            await w.reconnect();
            await w.client.request("set_palette", { palette: palette(50) });
            await v.wait("the second coordinator", () => v.raw().join("").includes(";2;50;"));
            await old.request("set_palette", { palette: palette(60) });
            await sleep(300);
            assert.ok(v.raw().join("").includes(";2;50;") && !v.raw().join("").includes(";2;60;"));
            old.close();
        }
        finally {
            v.app.quit();
            await w.close();
            setPalette(undefined);
        }
    });
    test("a color or background ends with its line", () => {
        try {
            for (const p of [undefined, palette(7)]) {
                setPalette(p);
                const line = paint("a \u001b[1mb\u001b[39m c\u001b[0m d", 20, "\u001b[48;5;4m");
                assert.ok(line.endsWith("\u001b[0m"));
                assert.equal(visibleWidth(line), 20);
                assert.match(line, /\u001b\[0m(?:\u001b\[38;2;7;0;0m)?\u001b\[48;5;4m d/, "a reset inside the line does not end its background");
            }
            assert.ok(wrap("宽".repeat(30), 21).every((l) => visibleWidth(l) <= 21));
        }
        finally {
            setPalette(undefined);
        }
    });
    const long = "Rework 同步引擎 so that edits made offline on two devices both survive 🚀 without a very long title breaking the columns";
    const decision = { id: "D1", threadId: "T01", source: "tool", kind: "question", question: `${long}?\nSecond line`, options: [{ id: "a", label: "Keep" }, { id: "b", label: "Remove" }], allowFreeform: true, createdAt: Date.now() };
    const checklist = { heading: long, items: ["done", "done", "in_progress", "pending", "pending", "pending"].map((status) => ({ status, text: long })) };
    const busy = [thread(1, { state: "waiting_user", title: long, checklist }), thread(2, { state: "failed", title: long, lastError: `${long}\n${long}` }),
        thread(3, { state: "running", title: long, liveSubtitle: long, runningJobs: 12, checklist, runStartedAt: Date.now(), worktree: { status: "ready", branch: long } }), thread(104, { state: "resolved" })];
    const SIZES = [[40, 12], [80, 24], [140, 40], [119, 30], [120, 30], [24, 10]];
    test("overview: every size keeps its lines in bounds, its question, its selection and one line of keys", async () => {
        const items = Array.from({ length: 9 }, (_, i) => ({ status: i ? "pending" : "in_progress", text: long, threadId: "T03" }));
        for (const [columns, rows] of SIZES)
            for (const progress of [[], items]) {
                setPalette(palette(5));
                const v = offline(columns, rows, { threads: busy, decisions: [decision], progress: { items: progress, updatedAt: 1 } });
                try {
                    await sleep(180);
                    const at = `${columns}x${rows}, ${progress.length} items\n${v.screen()}`;
                    assert.equal(v.raw().length, rows, at);
                    for (const line of v.raw())
                        assert.ok(visibleWidth(line) <= columns, at);
                    const lines = v.screen().split("\n");
                    assert.ok(lines.some((l) => l.startsWith("▌  ! T01")) || rows < 12, at);
                    assert.match(lines.at(-1), /^ Enter open.*\? help/, at);
                    assert.match(lines.at(-2), /^ ─+$/, at);
                    // The selection covers every line of the item, edge to edge.
                    const block = v.raw().filter((l) => stripVTControlCharacters(l).startsWith("▌"));
                    assert.ok(block.length > 0 && block.every((l) => l.includes(selected(5))), at);
                    if (columns >= 40)
                        assert.match(lines[0], /Notes.*1 needs you/, at);
                }
                finally {
                    v.app.quit();
                    setPalette(undefined);
                }
            }
    });
    test("thread tab: every size keeps its lines in bounds, the model and effort, the question and the keys", async () => {
        const at = Date.now();
        const detail = (t, decisions) => ({
            thread: { ...t, model: "provider/a-model-with-a-long-name", thinkingLevel: "xhigh", modelReason: long }, decisions, artifacts: [], notice: null,
            jobs: [{ id: "J1", description: long, status: "running", startedAt: at }],
            timeline: [{ kind: "update", id: "U1", at, text: `# ${long}\n\n${long}` }, { kind: "direct_thread", id: "M1", at, messages: [{ id: "M1", text: `${long}\nsecond`, author: "user", reactions: [], images: 0 }] }],
        });
        for (const [columns, rows] of SIZES)
            for (const asks of [true, false])
                for (const detailed of [true, false]) {
                    setPalette(palette(6));
                    const v = offline(columns, rows, { threads: busy }, asks ? "T01" : "T03", detail(busy[asks ? 0 : 2], asks ? [decision] : []));
                    try {
                        v.inner.detailed = detailed;
                        v.inner.stream = [{ kind: "thinking", id: "1", text: `${long}\n${long}` }, { kind: "tool", id: "2", tool: "bash", args: "a\nb", text: long, done: true }];
                        v.inner.render();
                        await sleep(250);
                        const shown = `${columns}x${rows} detailed=${detailed}\n${v.screen()}`;
                        assert.equal(v.raw().length, rows, shown);
                        for (const line of v.raw())
                            assert.ok(visibleWidth(line) <= columns, shown);
                        if (columns < 40)
                            continue;
                        const lines = v.screen().split("\n");
                        assert.match(lines.slice(0, 5).join(" ").replace(/\s+/g, " "), /provider\/a-model-with-a-long-name.*· xhigh/, shown);
                        assert.match(lines.at(-1), asks ? /^ a answer {3}r reply.*\? help/ : /^ r reply {3}s stop.*\? help/, shown);
                        if (asks)
                            assert.match(v.screen(), /! Needs you +a answer *\n {3}Rework/, shown);
                        // Only a wide pane shows the live column next to the conversation, on its own background.
                        assert.equal(v.raw().some((l) => l.includes("│") && l.includes("\u001b[48;2;6;0;2m")), detailed && columns >= 120, shown);
                    }
                    finally {
                        v.app.quit();
                        setPalette(undefined);
                    }
                }
    });
    test("? shows help that scrolls, Escape returns to the same place, and ? is still typed as text", async () => {
        const threads = Array.from({ length: 20 }, (_, i) => thread(i + 1));
        const v = offline(40, 12, { threads });
        try {
            await v.shows(/▌ {2}○ T01/);
            v.terminal.type(...Array(12).fill(DOWN));
            await v.shows(/▌ {2}○ T13/);
            const before = v.screen();
            v.terminal.type("?");
            await v.shows(/Help +Overview[\s\S]*Esc back/);
            v.terminal.type(...Array(60).fill(DOWN));
            await v.shows(/New threads use[\s\S]*Pi's default model · medium/);
            v.terminal.resize(80, 24);
            await sleep(150);
            v.terminal.resize(40, 12);
            v.terminal.type("x", "D", ESC);
            await v.shows(/▌ {2}○ T13/);
            assert.equal(v.screen(), before, "the same rows, and no action was taken from the help");
            v.terminal.type("/", "?");
            await v.shows(/\/ \?▏/);
            v.terminal.type(ESC, "r", "?");
            await v.shows(/Reply directly to T13[\s\S]*\?[\s\S]*Enter send/);
        }
        finally {
            v.app.quit();
        }
    });
    test("clicking a row selects the item shown there, after scrolling, resizing, filtering and progress changes", async () => {
        const threads = Array.from({ length: 16 }, (_, i) => thread(i + 1, i % 2 ? {} : { state: "running", liveSubtitle: `Second line ${i + 1}`, runStartedAt: Date.now() }));
        const v = offline(60, 24, { threads });
        const visited = [];
        v.inner.visit = (id) => visited.push(id);
        let clicks = 0;
        const sweep = async (step) => {
            await sleep(180);
            for (let y = 0; y < v.terminal.rows; y++) {
                const line = v.screen().split("\n")[y];
                const second = /^.\s+Second line (\d+)/.exec(line)?.[1];
                const id = /^. {2}\S (T\d\d)/.exec(line)?.[1] ?? (second && `T${second.padStart(2, "0")}`);
                if (!id)
                    continue;
                v.terminal.type(`\u001b[<0;12;${y + 1}M`, `\u001b[<0;12;${y + 1}m`, ENTER);
                assert.equal(visited.at(-1), id, `${step}, row ${y}\n${v.screen()}`);
                clicks++;
                await sleep(75);
            }
        };
        const wheel = (button, times) => v.terminal.type(...Array(times).fill(`\u001b[<${button};10;18M`));
        const progress = (n) => { v.inner.snapshot.progress.items = Array.from({ length: n }, (_, i) => ({ status: "pending", text: `Step ${i}`, threadId: null })); v.inner.render(); };
        try {
            await sweep("at the top");
            wheel(65, 7);
            await sweep("scrolled");
            v.terminal.resize(44, 16);
            await sweep("resized");
            progress(5);
            await sweep("with progress");
            wheel(65, 4);
            await sweep("scrolled with progress");
            progress(0);
            await sweep("without progress");
            v.terminal.type("/", "1", ENTER);
            await sweep("filtered");
            assert.ok(clicks > 40, `${clicks} clicks`);
        }
        finally {
            v.app.quit();
        }
    });
    test("without a palette the terminal's own colors mark the selection", async () => {
        const v = offline(60, 24, { threads: [thread(1)] });
        try {
            await v.shows(/▌ {2}○ T01/);
            v.terminal.type("\u001b[?997;1n");
            await v.wait("the gray for a dark terminal", () => v.raw().some((l) => l.includes("\u001b[48;5;235m") && l.includes("T01")));
        }
        finally {
            v.app.quit();
            setTint("");
        }
    });
});
