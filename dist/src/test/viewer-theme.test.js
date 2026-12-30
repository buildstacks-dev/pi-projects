import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { projectPaths } from "../config/paths.js";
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
    clipboard = [];
    stop() { }
    async drainInput() { }
    moveBy() { }
    hideCursor() { }
    showCursor() { }
    write(data) {
        const copy = /^\u001b\]52;c;([^\u0007]*)\u0007$/.exec(data);
        if (copy)
            this.clipboard.push(Buffer.from(copy[1], "base64").toString());
    }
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
            // Both threads finished with a report, which wakes the coordinator a moment later. That turn must not fall into the part measured here.
            await until("the wake turn to be over", async () => w.asks.some((a) => a.thread === "coordinator") && !(await w.snapshot()).pendingWakes.length
                && !(await host.pi.send({ type: "get_state" })).isStreaming);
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
    test("colors that arrive together with the hello reply are not missed", async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "pi-pal-"));
        const paths = projectPaths(dir, "P-test1234"), socketPath = path.join(dir, "s.sock");
        mkdirSync(path.dirname(paths.lock), { recursive: true });
        writeFileSync(paths.lock, JSON.stringify({ socketPath, pid: process.pid }));
        const snapshot = { project: { name: "Notes", workspaceRoot: "/work", allowedRoots: [], defaultThinking: "low" }, threads: [thread(1)], decisions: [], artifacts: [], memory: [], jobs: [], progress: { items: [], updatedAt: null } };
        const line = (record) => `${JSON.stringify(record)}\n`;
        // Per connection: the palette in the reply, and the one sent in the same write.
        const script = [[null, palette(22)], [palette(11), palette(33)], [palette(44), null]];
        let connections = 0, current;
        const server = createServer((socket) => {
            const [inReply, after] = script[connections++] ?? [null, null];
            current = socket;
            socket.on("error", () => { });
            socket.on("data", (data) => {
                for (const raw of data.toString().trim().split("\n")) {
                    const { op, reqId } = JSON.parse(raw);
                    const reply = line({ type: "response", reqId, ok: true, data: op === "hello" ? { snapshot, palette: inReply } : snapshot });
                    socket.write(op === "hello" ? reply + line({ ephemeral: true, type: "palette", palette: after }) : reply);
                }
            });
        });
        await new Promise((resolve) => server.listen(socketPath, resolve));
        const terminal = new FakeTerminal(60, 24);
        const v = view(new OverviewApp({ projectId: "P-test1234", projectsRoot: dir, terminal, onExit: () => { } }), terminal);
        try {
            v.app.start();
            await v.wait("the newer colors", () => v.raw().join("").includes(";2;22;"));
            current.destroy();
            await v.wait("the newer colors after reconnecting", () => v.raw().join("").includes(";2;33;"));
            current.destroy();
            await until("the third connection", () => connections === 3);
            await v.wait("the withdrawal to win over the reply", () => !v.raw().join("").includes("38;2;"));
            assert.match(v.screen(), /T01/);
        }
        finally {
            v.app.quit();
            current?.destroy();
            server.close();
            rmSync(dir, { recursive: true, force: true });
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
                    assert.match(lines.at(-1), columns >= 40 ? /q close/ : / q /, at);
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
                        assert.match(v.screen().split("\n").at(-1), columns >= 40 ? /q close/ : / q /, shown);
                        assert.ok(v.inner.helpGroups().find((g) => g.title === "This thread").keys.some(([key]) => key === "q"));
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
    test("in a short pane the chosen answer, the draft and the keys always show", async () => {
        const question = "Allow running this command?\nIt will change several files in the working directory. Review the affected files listed below before you allow it.\nAffected files: README, LICENSE and eleven others.";
        const options = Array.from({ length: 12 }, (_, i) => ({ id: `o${i}`, label: `Choice ${i + 1} ${i % 3 ? "" : long}` }));
        const detail = (asked) => ({ thread: { ...busy[0], modelReason: long, lastError: long }, decisions: [asked], artifacts: [], notice: long, timeline: [], jobs: [{ id: "J1", description: long, status: "running", startedAt: Date.now() }] });
        const items = Array.from({ length: 9 }, () => ({ status: "pending", text: long, threadId: null }));
        for (const [columns, rows] of [[40, 12], [80, 12], [40, 20], [80, 24]])
            for (const tab of [true, false])
                for (const permission of [true, false]) {
                    const asked = permission ? { ...decision, kind: "permission", source: "rpc_ui", method: "confirm", question } : { ...decision, question, options };
                    const v = offline(columns, rows, { threads: busy, decisions: [asked], progress: { items, updatedAt: 1 } }, tab ? "T01" : undefined, tab ? detail(asked) : undefined);
                    const where = () => `${columns}x${rows} tab=${tab} permission=${permission}\n${v.screen()}`;
                    try {
                        v.inner.say(long, true);
                        await v.shows(/a answer/);
                        v.terminal.type("a");
                        for (let i = 0; i < (permission ? 3 : 13); i++) {
                            await sleep(90);
                            const lines = v.screen().split("\n");
                            assert.equal(lines.filter((l) => l.startsWith(" ›")).length, 1, where());
                            assert.match(v.screen(), permission ? [/› 1 Yes/, /› 2 No/, /› 3 Answer/][i] : i < 12 ? new RegExp(`›\\s+\\d?\\s*Choice ${i + 1}\\b`) : /›\s+Answer in your own words/, where());
                            assert.match(v.screen(), /Allow running this/, where());
                            assert.match(lines.at(-1), /Enter choose {3}Esc cancel/, where());
                            v.terminal.type("j");
                        }
                        v.terminal.type(ESC, "r", ..."word ".repeat(80), ..."THE END");
                        await sleep(150);
                        assert.match(v.screen(), /THE END/, where());
                        assert.match(v.screen().split("\n").at(-1), /Enter send {3}Esc save draft/, where());
                    }
                    finally {
                        v.app.quit();
                    }
                }
    });
    test("thread tab: every step can be reached when expanded, and the keys stay", async () => {
        const items = Array.from({ length: 30 }, (_, i) => ({ status: i < 3 ? "done" : "pending", text: `Step number ${i + 1}. ${i === 20 ? long : ""}` }));
        const t = thread(1, { state: "running", checklist: { heading: "Plan", items }, modelReason: long });
        for (const [columns, rows, detailed] of [[80, 24, false], [40, 12, false], [80, 24, true], [140, 40, true]]) {
            const v = offline(columns, rows, { threads: [t] }, "T01", { thread: t, decisions: [], jobs: [], artifacts: [], notice: null, timeline: [{ kind: "direct_thread", id: "D1", at: Date.now(), messages: [{ id: "M1", text: "First message", author: "user", reactions: [], images: 0 }] }] });
            try {
                v.inner.detailed = detailed;
                await sleep(150);
                v.terminal.type("e");
                await v.shows(/Step number 30/);
                assert.match(v.screen(), /3 of 30 · steps at the end ↓/);
                const seen = new Set();
                for (let i = 0; i < 60; i++) {
                    for (const m of v.screen().matchAll(/Step number (\d+)/g))
                        seen.add(m[1]);
                    assert.match(v.screen().split("\n").at(-1), /r reply {3}s stop.*\? help/);
                    v.terminal.type("\u001b[<64;5;7M", "\u001b[<64;5;7M");
                    await sleep(70);
                    if (seen.size === items.length && /Plan/.test(v.screen()))
                        break;
                }
                assert.equal(seen.size, items.length, `${columns}x${rows} detailed=${detailed}: ${[...seen].join()}\n${v.screen()}`);
                v.terminal.type("e");
                await v.shows(/e show 26 more|… \d+ more lines/);
            }
            finally {
                v.app.quit();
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
    test("thread tab: comment overlay stays within bounds and keeps cursor and keys visible across narrow and short panes", async () => {
        const at = Date.now();
        const t = thread(1, { state: "idle" });
        const detail = {
            thread: t, decisions: [], artifacts: [], notice: null, jobs: [],
            timeline: [{ kind: "update", id: "U1", at, text: "First selectable row in the thread\nSecond selectable row in the thread\nThird selectable row" }],
        };
        for (const [columns, rows] of SIZES) {
            setPalette(palette(8));
            const v = offline(columns, rows, { threads: [t] }, "T01", detail);
            try {
                await sleep(150);
                const y = v.screen().split("\n").findIndex((l) => l.includes("selectable")) + 1;
                assert.ok(y > 0, `${columns}x${rows}\n${v.screen()}`);
                const endY = Math.max(y, Math.min(rows - 3, y + 1));
                v.terminal.type(`\u001b[<0;2;${y}M`, `\u001b[<32;${Math.min(columns - 2, 20)};${endY}M`, `\u001b[<0;${Math.min(columns - 2, 20)};${endY}m`);
                await v.shows(/c comment/);
                v.terminal.type("c", ..."word ".repeat(30), ..."CURSOR_END");
                await sleep(150);
                const where = `${columns}x${rows}\n${v.screen()}`;
                assert.equal(v.raw().length, rows, where);
                for (const line of v.raw())
                    assert.ok(visibleWidth(line) <= columns, where);
                assert.match(v.screen(), /CURSOR_END/, where);
                assert.match(v.screen(), /Enter (?:add to draft|add) {3}Esc (?:cancel|no)/, where);
                v.terminal.type(ESC);
                await sleep(80);
                assert.equal(v.raw().length, rows, where);
            }
            finally {
                v.app.quit();
                setPalette(undefined);
            }
        }
        // Divider drag resizing and wheel scrolling still work alongside selection and commenting.
        const split = offline(130, 30, { threads: [t] }, "T01", {
            ...detail, timeline: Array.from({ length: 14 }, (_, i) => ({ kind: "update", id: `U${i}`, at, text: `Timeline row ${i + 1}` })),
        });
        try {
            split.inner.detailed = true;
            split.inner.stream = [{ kind: "text", id: "s1", text: "Live stream line" }];
            split.inner.render();
            await sleep(180);
            assert.doesNotMatch(split.screen(), /Timeline row 1\b/);
            const y = split.screen().split("\n").findIndex((l) => l.includes("Timeline row")) + 1;
            split.terminal.type(`\u001b[<0;2;${y}M`, `\u001b[<32;16;${y}M`, `\u001b[<0;16;${y}m`, "c", ..."Looks good", ENTER, ESC);
            await sleep(120);
            const dividerAt = () => split.screen().split("\n").find((l) => l.includes("Live stream"))?.lastIndexOf("│");
            const before = dividerAt();
            assert.ok(before && before > 60);
            const row = split.screen().split("\n").findIndex((l) => l.includes("Timeline row")) + 1;
            split.terminal.type(`\u001b[<0;2;${row}M`, `\u001b[<32;16;${row}M`, `\u001b[<0;16;${row}m`);
            await split.shows(/c comment/);
            split.terminal.type(`\u001b[<0;${before + 1};8M`, "\u001b[<32;61;8M", "\u001b[<0;61;8m");
            await until("divider drag after commenting", () => dividerAt() === 60);
            assert.equal(split.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(split.screen(), /c comment/);
            split.terminal.type(...Array(24).fill("\u001b[<64;10;10M"));
            await until("wheel scroll after commenting", () => /Timeline row 1\b/.test(split.screen()));
        }
        finally {
            split.app.quit();
        }
    });
    test("thread tab: inactive screen selections stay forgotten, and timeline quotes follow their document", async () => {
        const at = Date.now();
        const t = thread(1, { state: "idle", title: "Alpha heading" });
        const item = (id, text) => ({ kind: "update", id, at, text });
        const original = item("U1", "Original timeline row");
        const detail = { thread: t, decisions: [], artifacts: [], notice: null, jobs: [], timeline: [original] };
        const v = offline(70, 40, { threads: [t] }, "T01", detail);
        const draw = (next) => { v.inner.detail = next; v.app.tui.renderNow(); };
        const drag = (row, from, to) => v.terminal.type(`\u001b[<0;${from};${row}M`, `\u001b[<32;${to};${row}M`, `\u001b[<0;${to};${row}m`);
        try {
            await v.shows(/Original timeline row/);
            const title = v.screen().split("\n")[0].indexOf("Alpha heading") + 1;
            assert.ok(title > 0);
            drag(1, title, title + 4);
            await v.shows(/c comment/);
            draw({ ...detail, thread: { ...t, title: "" } });
            assert.equal(v.app.tui.hasActiveSelection(), false);
            draw({ ...detail, thread: { ...t, title: "Omega heading" } });
            v.terminal.type("c", "c");
            await v.shows(/Select text first/);
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
            const row = v.screen().split("\n").findIndex((line) => line.includes("Original timeline row")) + 1;
            assert.ok(row > 0);
            drag(row, 2, 9);
            await v.shows(/c comment/);
            const appended = item("U2", "Appended timeline row");
            draw({ ...detail, timeline: [original, appended] });
            assert.match(v.screen(), /c comment/, "an append does not change selected document coordinates");
            v.terminal.type("c");
            await v.shows(/Comment on selection[\s\S]*▎ Original/);
            v.terminal.type(ESC);
            draw({ ...detail, timeline: [item("U1", "Replaced timeline row"), appended] });
            v.terminal.type("c", "c");
            v.app.tui.renderNow();
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
        }
        finally {
            v.app.quit();
        }
    });
    for (const action of ["back", "reply", "switch"])
        test(`late job output cannot undo ${action}`, async () => {
            const t = thread(1);
            const jobs = ["first", "second"].map((name, i) => ({ id: `J${i + 1}`, description: name, command: `echo ${name}`, status: "running", exitCode: null, output: name }));
            const v = offline(70, 40, { threads: [t] }, "T01", { thread: t, decisions: [], artifacts: [], jobs, timeline: [] });
            const pending = [];
            v.inner.request = (op, { jobId }) => {
                assert.equal(op, "job_output");
                return new Promise((resolve) => pending.push(() => resolve(jobs.find((j) => j.id === jobId))));
            };
            try {
                await v.shows(/r reply/);
                v.terminal.type("J", "1");
                pending.shift()();
                await v.shows(/\$ echo first/);
                v.inner.event({ type: "job_finished" });
                const late = pending.shift();
                if (action === "switch") {
                    v.terminal.type("J", "2");
                    const opening = pending.shift();
                    v.inner.event({ type: "job_finished" });
                    pending.shift()();
                    await v.shows(/\$ echo second/);
                    opening();
                    const row = v.screen().split("\n").findIndex((line) => line.includes("$ echo second")) + 1;
                    v.terminal.type(`\u001b[<0;4;${row}M`, `\u001b[<32;14;${row}M`, `\u001b[<0;14;${row}m`);
                    await v.shows(/c comment/);
                }
                else {
                    v.terminal.type(action === "reply" ? "r" : ESC);
                    await v.shows(action === "reply" ? /Reply directly to T01/ : /r reply/);
                }
                late();
                await new Promise((resolve) => setImmediate(resolve));
                if (action === "reply")
                    v.terminal.type(ESC);
                v.app.tui.renderNow();
                assert.doesNotMatch(v.screen(), /\$ echo first/);
                assert.match(v.screen(), action === "switch" ? /\$ echo second[\s\S]*c comment/ : /r reply/);
            }
            finally {
                v.app.quit();
            }
        });
    function streamingSelection() {
        const t = thread(1, { state: "running" });
        const v = offline(60, 40, { threads: [t] }, "T01", { thread: t, decisions: [], artifacts: [], jobs: [], timeline: [] });
        v.inner.detailed = true;
        const item = (id, text, append = false) => {
            v.inner.ephemeral({ item: { id, kind: "text", text }, append });
            v.app.tui.renderNow();
        };
        item("first", "Stable first line");
        item("second", "Streaming");
        const row = v.screen().split("\n").findIndex((line) => line.includes("Stable first line")) + 1;
        assert.ok(row > 0);
        const drag = () => v.terminal.type(`\u001b[<0;2;${row}M`, `\u001b[<32;18;${row}M`);
        const release = () => v.terminal.type(`\u001b[<0;18;${row}m`);
        return { v, item, drag, release };
    }
    test("thread tab: a token below an active live drag does not interrupt copy-on-release", () => {
        const { v, item, drag, release } = streamingSelection();
        try {
            drag();
            assert.equal(v.app.tui.hasActiveSelection(), true);
            item("second", " more", true);
            assert.match(v.screen(), /Streaming more/);
            assert.deepEqual(v.terminal.clipboard, [], "copy waits for release");
            release();
            assert.deepEqual(v.terminal.clipboard, ["Stable first line"]);
            assert.equal(v.app.tui.hasActiveSelection(), true);
        }
        finally {
            v.app.quit();
        }
    });
    test("thread tab: streaming below a completed live selection keeps the quote available", async () => {
        const { v, item, drag, release } = streamingSelection();
        try {
            drag();
            release();
            await v.shows(/c comment/);
            item("second", " more", true);
            v.terminal.type("c");
            await v.shows(/Comment on selection[\s\S]*▎ Stable first line/);
            assert.deepEqual(v.terminal.clipboard, ["Stable first line"]);
        }
        finally {
            v.app.quit();
        }
    });
    test("thread tab: replacing selected live text invalidates its quote without resetting pi-tui", async () => {
        const { v, item, drag, release } = streamingSelection();
        try {
            drag();
            release();
            await v.shows(/c comment/);
            item("first", "Replaced first line");
            assert.equal(v.app.tui.hasActiveSelection(), true, "only the remembered quote is invalidated on render");
            item("first", "Stable first line");
            v.terminal.type("c", "c");
            await v.shows(/Select text first/);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
            assert.deepEqual(v.terminal.clipboard, ["Stable first line"]);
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
