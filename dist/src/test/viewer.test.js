import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { readLock } from "../protocol/launch.js";
import { OverviewApp } from "../viewer/overview-app.js";
import { throttle } from "../viewer/render-throttle.js";
import { formatSelectionComment, ThreadApp } from "../viewer/thread-app.js";
import { installOutsideProvider, sleep, until, updatePlugin, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const ENTER = "\r", ESC = "\u001b", DOWN = "\u001b[B", TAB = "\t";
class FakeTerminal {
    columns;
    rows;
    status;
    writes = [];
    onInput;
    onResize;
    kittyProtocolActive = false;
    constructor(columns = 60, rows = 40) {
        this.columns = columns;
        this.rows = rows;
    }
    start(onInput, onResize) { this.onInput = onInput; this.onResize = onResize; }
    stop() { }
    async drainInput() { }
    write(data) { this.writes.push(data); }
    moveBy() { }
    hideCursor() { }
    showCursor() { }
    clearLine() { }
    clearFromCursor() { }
    clearScreen() { }
    setTitle() { }
    setProgress() { }
    setProgramStatus(status) { this.status = status; }
    type(...keys) { for (const key of keys)
        this.onInput(key); }
    resize(columns, rows = this.rows) { this.columns = columns; this.rows = rows; this.onResize(); }
}
function drag(terminal, row, start, end) {
    terminal.type(`\u001b[<0;${start};${row}M`, `\u001b[<32;${end};${row}M`, `\u001b[<0;${end};${row}m`);
}
function copiedText(terminal) {
    return terminal.writes.flatMap((line) => {
        const copy = /^\u001b\]52;c;([^\u0007]*)\u0007$/.exec(line);
        return copy ? [Buffer.from(copy[1], "base64").toString()] : [];
    });
}
function open(w, threadId, columns = 60) {
    const terminal = new FakeTerminal(columns);
    let exited;
    const options = { projectId: w.projectId, projectsRoot: w.projectsRoot, threadId, terminal, onExit: (code) => { exited = code; } };
    const app = threadId ? new ThreadApp(options) : new OverviewApp(options);
    app.start();
    const screen = () => app.tui.getScreenLines().map((l) => stripVTControlCharacters(l)).join("\n");
    return { app, terminal, screen, exited: () => exited, shows: async (pattern) => { try {
            await until(String(pattern), () => pattern.test(screen()), 20_000);
        }
        catch (e) {
            throw new Error(`${e.message}\n${screen()}`);
        } } };
}
describe("viewer", { concurrency: 4 }, () => {
    test("closing viewers quits the pane and a reopened viewer connects again", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "Done" })));
        const v = open(w);
        let again;
        try {
            await v.shows(/No threads yet/);
            await w.client.request("close_viewers");
            await until("the viewer to quit", () => v.exited() === 0);
            assert.ok(readLock(w.projectsRoot, w.projectId), "the supervisor stays running");
            assert.equal((await w.snapshot()).project.name, "Test");
            again = open(w);
            await again.shows(/No threads yet/);
        }
        finally {
            v.app.quit();
            again?.app.quit();
            await w.close();
        }
    });
    test("overview: empty views show close, and a narrow question keeps open, answer and close", async () => {
        const w = await world((ask) => {
            if (ask.lastRole === "tool")
                return done;
            if (ask.thread !== "coordinator")
                return call("request_decision", { question: "Run the data migration?", options: [{ id: "a", label: "Run it" }, { id: "b", label: "Skip" }] });
            return done;
        });
        const v = open(w, undefined, 60);
        try {
            await v.shows(/No threads yet/);
            await v.shows(/\+ new thread[\s\S]*q close/);
            v.terminal.type("c");
            await v.shows(/All files/);
            await v.shows(/q close/);
            v.terminal.type(TAB);
            await v.shows(/Notes/);
            await v.shows(/q close/);
            const id = await w.start("Design workflow");
            await w.state(id, "waiting_user");
            v.terminal.type("1");
            await v.shows(/Needs you/);
            for (const columns of [30, 24, 21]) {
                v.terminal.resize(columns);
                await until(`open, answer, close and help at ${columns} columns`, () => {
                    const footer = v.screen().split("\n").at(-1);
                    const open = columns >= 24 ? /Enter open/ : /\bEnter\b/;
                    const answer = columns >= 30 ? /a answer/ : /\ba\b/;
                    return footer.length <= columns && open.test(footer) && answer.test(footer) && /\bq\b/.test(footer) && /\? help/.test(footer);
                });
            }
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("both panes say that a restart is pending and which turn it waits for", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("bash", { command: "while [ ! -f go ]; do sleep 0.05; done" })), { plugin: true });
        const id = await w.start("Long"), panes = [open(w), open(w, id)];
        try {
            await Promise.all(panes.map((v) => v.shows(/Long/)));
            await until("the turn", () => w.asks.length === 1);
            updatePlugin(w);
            for (const v of panes)
                await v.shows(/Pi Projects was updated\.[\s\S]*restarts\s+when these[\s\S]*T01/);
            writeFileSync(path.join(w.workspace, "go"), "");
            await until("the restart", () => panes.every((v) => !/was updated|Reconnecting/.test(v.screen())));
            await panes[0].shows(/Idle {2}1/);
        }
        finally {
            for (const v of panes)
                v.app.quit();
            writeFileSync(path.join(w.workspace, "go"), "");
            await w.close();
        }
    });
    test("outside agent: viewer /model and Overview + ask, cancel changes nothing, and the tab says live progress is not available", async () => {
        const w = await world((ask) => (ask.thread === "coordinator" ? done : done), { setup: ({ agentDir }) => installOutsideProvider(agentDir, { name: "Outside", delayMs: 900 }) });
        const views = [];
        try {
            await w.client.request("set_model_catalog", { models: [{ model: "outside/agent", api: "outside-acp", provider: "Outside" }] });
            const id = await w.start("Ordinary");
            await w.state(id, "idle");
            const v = open(w, id);
            views.push(v.app);
            await v.shows(/Ordinary/);
            // /model in the reply box asks; Cancel keeps the thread's model and restores the draft.
            v.terminal.type("r");
            await v.shows(/Reply directly to T01/);
            v.terminal.type(..."/model outside/agent", ENTER);
            await v.shows(/Outside can't use project tools[\s\S]*1 Cancel[\s\S]*2 Continue/);
            v.terminal.type(ENTER);
            await v.shows(/Cancelled\. Nothing was changed/);
            assert.equal((await w.thread(id)).thread.model, null, "cancel keeps the model");
            v.terminal.type("r", ENTER);
            await v.shows(/Outside can't use project tools/);
            v.terminal.type("2");
            await until("the model change", async () => (await w.thread(id)).thread.model === "outside/agent");
            await v.shows(/T01 now uses outside\/agent/);
            await v.shows(/live progress is not\s+available/);
            v.terminal.type("v");
            await v.shows(/live progress is not\s+available/);
            assert.doesNotMatch(v.screen(), /Live output appears here while the thread runs\./, "the tab does not look idle");
            // The same thread is not asked again.
            v.terminal.type("r");
            v.terminal.type(..."/model outside/agent high", ENTER);
            await until("the second model change", async () => (await w.thread(id)).thread.thinkingLevel === "high");
            await v.shows(/T01 now uses outside\/agent \(high\)/);
            // An inherited outside project default makes + in Overview ask too; Cancel starts no thread.
            await w.client.request("set_project", { defaultModel: "outside/agent", outsideConfirmed: true });
            const o = open(w);
            views.push(o.app);
            await o.shows(/Ordinary/);
            const threads = (await w.snapshot()).threads.length;
            o.terminal.type("+", ..."New outside", ENTER);
            await o.shows(/Outside can't use project tools[\s\S]*1 Cancel[\s\S]*2 Continue/);
            o.terminal.type(ENTER);
            await o.shows(/Cancelled\. Nothing was changed/);
            assert.equal((await w.snapshot()).threads.length, threads, "cancelling + starts no thread");
            o.terminal.type("+", ..." two", ENTER);
            await o.shows(/Outside can't use project tools/);
            o.terminal.type("2");
            await until("the new thread", async () => (await w.snapshot()).threads.length > threads);
            const created = (await w.snapshot()).threads.at(-1);
            await w.state(created.id, "idle");
            assert.equal(created.outsideAgent, "Outside");
        }
        finally {
            for (const app of views)
                app.quit();
            await w.close();
        }
    });
    test("overview: a retired note leaves an open memory view", async () => {
        const w = await world(() => done);
        const v = open(w);
        try {
            await w.client.request("update_memory", { slug: "old", title: "Old decision", content: "x" });
            await v.shows(/No threads yet/);
            v.terminal.type(TAB, TAB);
            await v.shows(/Notes {2}1[\s\S]*Old decision/);
            await w.client.request("retire_memory", { slug: "old" });
            await v.shows(/Notes {2}0/);
            assert.doesNotMatch(v.screen(), /Old decision/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("overview: resolve, reopen and retry the selected thread", async () => {
        const w = await world((ask) => ask.lastRole === "tool" ? done : call("post_update", { text: "Reported" }));
        const v = open(w);
        try {
            const id = await w.start("Review");
            await v.shows(/D resolve/);
            v.terminal.type("D", "n");
            await v.shows(/D resolve/);
            v.terminal.type("D", "y");
            await v.shows(/R reopen/);
            v.terminal.type("R");
            await v.shows(/D resolve/);
            assert.deepEqual(w.events.filter((e) => ["thread_resolved", "thread_reopened"].includes(e.type)).map((e) => e.payload.by), ["user", "user"]);
            await w.client.request("stop_task", { threadId: id });
            await v.shows(/R run again/);
            v.terminal.type("R");
            await until("retry", () => w.asks.some((a) => a.last.includes('kind="retry"')));
            await w.state(id, "idle");
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("overview: groups, answering, replying, stopping, filtering and context", async () => {
        const w = await world((ask) => {
            if (ask.last.includes("<decision-answer"))
                return call("post_update", { text: "Migrated" });
            if (ask.last.includes("<direct-message"))
                return call("react_to_message", { messageId: /id="(M\d+)"/.exec(ask.last)[1], emoji: "+1" });
            if (ask.lastRole === "tool" && !ask.last.includes("Checklist"))
                return done;
            if (ask.thread === "T01")
                return call("request_decision", { question: "Run the data migration?", options: [{ id: "a", label: "Run it" }, { id: "b", label: "Skip" }] });
            if (ask.last.includes("Checklist"))
                return call("bash", { command: "sleep 20" });
            if (ask.thread === "T02")
                return call("update_checklist", { heading: "Work", liveSubtitle: "Testing the \u001b[31msandbox", items: [{ status: "done", text: "a" }, { status: "in_progress", text: "b" }] });
            return call("post_update", { text: "Done" });
        });
        const v = open(w);
        try {
            await v.shows(/No threads yet/);
            // The default model is in the help, not in the header.
            assert.doesNotMatch(v.screen(), /fake\/script/);
            v.terminal.type("?");
            await v.shows(/Help +Overview[\s\S]*Move/);
            v.terminal.type(...Array(20).fill(DOWN));
            await v.shows(/New threads use\n +fake\/script · low/);
            v.terminal.type(ESC);
            await v.shows(/No threads yet/);
            await w.start("Design workflow");
            await w.start("Add harnesses");
            await v.shows(/! Needs you {3}1\n▌ {2}! T01 {2}Design workflow +(⚒ \d+ +)?now\n▌ +Run the data migration\?/);
            await v.shows(/Working {2}1\n {3}● T02 {2}Add harnesses +(⚒ \d+ +)?1\/2 {2}now\n +(▶ \w+ · )?Testing the sandbox/);
            assert.deepEqual([v.terminal.status.state, v.terminal.status.kind], ["blocked", "question"]);
            await assert.rejects(w.client.request("resolve_task", { threadId: "T01", userInitiated: true }), /open questions/);
            await assert.rejects(w.client.request("resolve_task", { threadId: "T02", userInitiated: true }), /stop it first/);
            v.terminal.type("a");
            await v.shows(/1 Run it\n.*2 Skip\n.*3 Answer in your own words/);
            v.terminal.type("1");
            await w.state("T01", "idle");
            await v.shows(/Idle {2}1\n▌ {2}○ T01/);
            assert.equal(v.terminal.status.state, "clear");
            // The selection stays on T01 although it moved below T02. Drafts survive Escape.
            v.terminal.type("r", "h", "e", "y", ESC, "r");
            await v.shows(/Reply directly to T01 · Design workflow[\s\S]*hey/);
            v.terminal.type("!", ENTER);
            await until("the reply", () => w.asks.some((a) => a.thread === "T01" && a.last.includes("hey!")));
            // While T01 answers, it is above T02 again. Wait until it is back below.
            await w.state("T01", "idle");
            await sleep(150);
            await v.shows(/Idle {2}1\n▌ {2}○ T01/);
            v.terminal.type("k", "x");
            await v.shows(/Stop T02 · Add harnesses\?\n y yes {3}any other key no/);
            v.terminal.type("n");
            await sleep(150);
            assert.equal((await w.thread("T02")).thread.state, "running");
            v.terminal.type("x", "y");
            await w.state("T02", "stopped");
            v.terminal.type("/", "h", "a", "r", "n");
            await v.shows(/1 match\n▌ {2}■ T02/);
            v.terminal.type(ESC, "+", ..."Fix the login page", ENTER);
            await v.shows(/T03 {2}Fix the login page/);
            writeFileSync(path.join(w.workspace, "notes.md"), "# Notes for you");
            v.terminal.type("c");
            await v.shows(/project-instructions\.md[\s\S]*Folders[\s\S]*work/);
            v.terminal.type("+", ..."notes.md", ENTER);
            await v.shows(/notes\.md +You · 15 B · now\n +Notes for you/);
            v.terminal.type(DOWN, DOWN, "p");
            await v.shows(/Pinned {2}1\n▌ {2}★ notes\.md/);
            v.terminal.type(TAB);
            await v.shows(/Notes {2}0/);
            v.terminal.type("q");
            assert.equal(v.exited(), 0);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("overview: the project progress block sits above threads, wraps when narrow, fits short panes and hides when empty", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "Reported" })));
        const v = open(w);
        try {
            await v.shows(/No threads yet/);
            assert.doesNotMatch(v.screen(), /Progress/, "nothing is shown without progress items");
            const id = await w.start("Build progress");
            await w.state(id, "idle");
            await v.shows(/Idle {2}1/);
            await w.client.request("update_progress", { items: [
                    { status: "done", text: "Plan the work" },
                    { status: "in_progress", text: "Build the progress block with a longer label", threadId: id },
                    { status: "pending", text: "Verify in a narrow pane" },
                ] });
            await v.shows(/Progress +1 of 3\n.*✓ Plan the work\n.*✱ Build the progress block[\s\S]*○ Verify in a narrow pane/);
            await v.shows(/Build the progress block[\s\S]*T01/);
            const screen = v.screen();
            assert.ok(screen.indexOf("Progress") < screen.indexOf("Idle  1"), "the block is above the thread list");
            // Narrow: item text wraps instead of disappearing, and control codes stay out.
            await w.client.request("update_progress", { items: [
                    { status: "done", text: "Plan the work" },
                    { status: "in_progress", text: "Build a narrow \u001b[31mprogress label that wraps", threadId: id },
                    { status: "pending", text: "Verify in a narrow pane" },
                ] });
            v.terminal.resize(32);
            await v.shows(/Progress +1 of 3/);
            await v.shows(/Build a narrow[\s\S]*T01\n +progress label that\n +wraps/);
            assert.ok(!v.screen().includes("\u001b[31m"), "escape codes from item text are stripped");
            // Short: the block gives up lines so the thread list stays visible.
            v.terminal.resize(60, 12);
            await v.shows(/Progress +1 of 3/);
            await v.shows(/Idle {2}1/);
            await v.shows(/… \d+ more/);
            // Clearing hides the block again.
            v.terminal.resize(60, 40);
            await w.client.request("update_progress", { items: [] });
            await until("the progress block to disappear", () => !/Progress/.test(v.screen()));
            await v.shows(/Idle {2}1/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("overview: progress overflow keeps the active item and breakdown instead of only an overflow count", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "Reported" })));
        const v = open(w);
        try {
            const id = await w.start("Work");
            await w.state(id, "idle");
            await v.shows(/Idle {2}1/);
            const long = "Long first item ".repeat(11).trim();
            await w.client.request("update_progress", { items: [
                    { status: "done", text: long },
                    ...Array.from({ length: 9 }, (_, i) => ({ status: "done", text: `Done ${i + 2}` })),
                    { status: "in_progress", text: "Current active task", threadId: id },
                    { status: "pending", text: "Next pending task" },
                ] });
            // Reviewer's case: 24 columns x 30 rows, a 180-character first item and 10/12 done.
            v.terminal.resize(24, 30);
            await v.shows(/Progress +10 of 12/);
            await v.shows(/Current +T01\n +active task/);
            await v.shows(/Next pending task/);
            await v.shows(/… 3 more/);
            await v.shows(/Done 10/);
            const block = v.screen().split("Progress")[1].split("─")[0];
            assert.ok(block.split("\n").length >= 11, `the block uses the available lines instead of wasting them:\n${v.screen()}`);
            // A two-line block still shows the current item and an accurate hidden count.
            await w.client.request("update_progress", { items: [
                    { status: "done", text: "Earlier done" },
                    { status: "in_progress", text: "Now working" },
                    { status: "pending", text: "Later work" },
                ] });
            v.terminal.resize(60, 11);
            await v.shows(/Progress +1 of 3\n[^\n]*Now working[^\n]*\+2 more/);
            await v.shows(/Idle {2}1/);
            // The active item stays visible even when it is late in a long list at full height.
            await w.client.request("update_progress", { items: [
                    ...Array.from({ length: 10 }, (_, i) => ({ status: "done", text: `Task ${i + 1}` })),
                    { status: "in_progress", text: "Late active item" },
                    { status: "pending", text: "After active" },
                ] });
            v.terminal.resize(60, 40);
            await v.shows(/Progress +10 of 12/);
            await v.shows(/Late active item/);
            await v.shows(/After active/);
            await v.shows(/… 2 more/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("overview: the selected thread stays visible when the progress block grows in a short pane", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "Reported" })));
        const v = open(w);
        try {
            await w.client.request("set_project", { maxConcurrentWorkers: 6 });
            const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => w.start(`Task ${i + 1}`)));
            for (const id of ids)
                await w.state(id, "idle");
            v.terminal.resize(60, 16);
            await v.shows(/Idle {2}6/);
            for (let i = 0; i < 4; i++)
                v.terminal.type("j");
            await sleep(100);
            const chosen = v.screen().split("\n").find((line) => line.includes("▌"));
            const selectedId = /T\d+/.exec(chosen ?? "")?.[0];
            assert.ok(selectedId, `a thread is selected:\n${v.screen()}`);
            await w.client.request("update_progress", { items: Array.from({ length: 12 }, (_, i) => ({ status: "done", text: `Item ${i + 1}` })) });
            await v.shows(/Progress +12 of 12/);
            await until("the selected thread to stay visible", () => v.screen().split("\n").some((line) => line.includes("▌") && line.includes(selectedId)));
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread header shows why the coordinator chose the model", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "Done" })));
        const id = await w.start("Reason shown", { model: "fake/other", thinkingLevel: "high", modelReason: "Needs the stronger model" });
        const v = open(w, id);
        try {
            await v.shows(/fake\/other · high/);
            await v.shows(/Needs the stronger model/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: /model in the reply box overrides the model without messaging the worker", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "Done" })));
        const id = await w.start("Switch model");
        await w.state(id, "idle");
        const v = open(w, id);
        try {
            await v.shows(/fake\/script \(project default\) · low/);
            v.terminal.type("r");
            await v.shows(/Reply directly to T01/);
            v.terminal.type(..."/model fake/other high", ENTER);
            await v.shows(/fake\/other · high/);
            const thread = (await w.thread(id)).thread;
            assert.deepEqual([thread.model, thread.thinkingLevel, thread.modelReason], ["fake/other", "high", null]);
            assert.ok(!w.asks.some((a) => a.thread === id && a.last.includes("/model")), "the command is not forwarded to the worker");
            const messages = await w.client.request("list_messages", { threadId: id });
            assert.ok(!messages.some((m) => m.text.includes("/model")), "the command is not recorded as a message");
            const before = w.asks.filter((a) => a.thread === id).length;
            await sleep(200);
            assert.equal(w.asks.filter((a) => a.thread === id).length, before, "no run was started by the model command");
            await assert.rejects(w.client.request("set_thread_model", { threadId: id, model: "fake/script" }), /userMessageId is required/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("overview: files in the Threads view can be selected and opened", async () => {
        const w = await world((ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "Done" })));
        const v = open(w);
        const opened = [];
        v.app.openFile = (file) => opened.push(file);
        try {
            for (const name of ["one", "two"]) {
                writeFileSync(path.join(w.workspace, `${name}.md`), name);
                await w.client.request("attach_context", { path: path.join(w.workspace, `${name}.md`), userInitiated: true });
                await sleep(5);
            }
            // With no threads, the newest file is selected.
            await v.shows(/Recent files {2}2 +c all files\n▌ {2}two\.md[\s\S]*No threads yet[\s\S]*Enter open {3}p pin {3}c all files/);
            const id = await w.start("Say hi");
            await w.state(id, "idle");
            await v.shows(/Idle {2}1\n▌ {2}○ T01[\s\S]*Enter open {3}r reply {3}D resolve/);
            v.terminal.type("j", "j");
            await v.shows(/two\.md.*\n▌ {2}one\.md[\s\S]*Enter open/);
            // Thread keys do nothing on a file.
            v.terminal.type("a", "x", "r", ENTER);
            await until("the file to open", () => opened.length === 1);
            assert.equal(readFileSync(opened[0], "utf8"), "one");
            const y = v.screen().split("\n").findIndex((l) => l.includes("two.md")) + 1;
            v.terminal.type(`\u001b[<0;8;${y}M`, `\u001b[<0;8;${y}m`);
            await v.shows(/▌ {2}two\.md/);
            v.terminal.type(ENTER);
            await until("the clicked file to open", () => opened.length === 2);
            assert.equal(readFileSync(opened[1], "utf8"), "two");
            assert.equal((await w.thread(id)).thread.state, "idle");
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("worker tab: timeline, dialogs in any wording, live detail, jobs and reconnecting", async () => {
        const w = await world((ask) => {
            if (ask.lastRole !== "tool")
                return ask.last.includes("<task") ? call("start_job", { command: "echo serving; sleep 60", description: "Dev server" }) : call("bash", { command: "echo live-$((40+2)); sleep 1" });
            if (ask.last.includes("Started J"))
                return call("post_update", { text: "## Result\n\n**Bold** move" });
            return ask.last.includes("live-42") ? call("no_reply_needed", { reason: "x" }) : done;
        });
        const id = await w.start("Serve it");
        const v = open(w, id);
        try {
            await v.shows(/T01 {2}Serve it +○ idle\n.*fake\/script \(project default\) · low/);
            await v.shows(/New thread from project chat · M001[\s\S]*│ Please do: Serve it[\s\S]*Brief for Serve it[\s\S]*Result[\s\S]*Bold move/);
            await v.shows(/⚙ Dev server/);
            v.terminal.type("J", "1");
            await v.shows(/\$ echo serving[\s\S]*serving/);
            v.terminal.type("x", "y");
            await v.shows(/killed|stopped|exited/);
            v.terminal.type(ESC, "v", "r", ..."go", ENTER);
            await v.shows(/▶ bash|✓ bash/);
            await v.shows(/live-42/);
            v.terminal.resize(130);
            await v.shows(/Serve it[\s\S]*live-42/);
            // Rex answers the dark/light query even when it has no exact background to report.
            v.terminal.type("\u001b[?997;1n");
            await until("the shaded column", () => v.app.tui.getScreenLines().some((l) => l.includes("48;5;235") && l.includes("live-42")));
            // 40% of 130 columns, then one step wider, then dragged to column 60.
            const divider = () => v.screen().split("\n").find((l) => l.includes("live-42"))?.lastIndexOf("│");
            await until("the divider", () => divider() === 77);
            v.terminal.type("<");
            await until("the wider column", () => divider() === 73);
            v.terminal.type("\u001b[<0;74;8M", "\u001b[<32;61;8M", "\u001b[<0;61;8m");
            await until("the dragged divider", () => divider() === 60);
            assert.ok(Math.abs(JSON.parse(readFileSync(path.join(w.projectsRoot, "viewer.json"), "utf8")).liveShare - 69 / 130) < 0.001);
            await w.state(id, "idle");
            v.terminal.type("v");
            process.kill(w.supervisorPid(), "SIGKILL");
            await v.shows(/not running|Reconnecting|Cannot reach/);
            await w.reconnect();
            await v.shows(/You · M002/);
            await until("reconnection", () => !/not running|Reconnecting|Cannot reach/.test(v.screen()));
            await v.shows(/D resolve/);
            v.terminal.type("D", "y");
            await v.shows(/✓ resolved[\s\S]*R reopen/);
            v.terminal.type("R");
            await w.state(id, "idle");
            await w.client.request("shutdown", { stopJobs: true });
            await until("the tab to close with the project", () => v.exited() === 0);
        }
        finally {
            v.app.quit();
            await w.reconnect().catch(() => { });
            await w.close();
        }
    });
    test("a records a typed answer; Ignore dismisses only its question and Esc leaves both alone", async () => {
        const w = await world((ask) => {
            if (ask.lastRole === "tool")
                return done;
            if (ask.last.includes("<decision-answer"))
                return call("no_reply_needed", { reason: "seen" });
            return call("request_decision", { question: ask.last.includes("<direct-message") ? "Second question?" : "First question?" });
        });
        const id = await w.start("Review");
        const overview = open(w), tab = open(w, id);
        try {
            await tab.shows(/! Needs you +a answer/);
            tab.terminal.type("r", ..."Ask another", ENTER);
            await overview.shows(/! Needs you +2/);
            await w.state(id, "waiting_user");
            overview.terminal.type("a");
            await overview.shows(/2 Ignore/);
            overview.terminal.type(ESC);
            assert.equal((await w.snapshot()).decisions.length, 2);
            await assert.rejects(w.client.request("answer_decision", { decisionId: "DEC001", outcome: "ignored", answer: "yes" }), { code: "BAD_REQUEST" });
            overview.terminal.type("a", "2");
            await until("ignored delivery", () => w.asks.some((a) => a.last.includes('outcome="ignored"') && a.last.includes("No permission was granted")));
            await overview.shows(/! Needs you +1/);
            await until("one remaining question", () => tab.screen().match(/! Needs you +a answer/g)?.length === 1);
            assert.equal(tab.terminal.status.state, "blocked");
            tab.terminal.type("a", "1", ..."Later", ENTER);
            await until("typed decision answer", () => w.asks.some((a) => a.last.includes('outcome="answered"') && a.last.includes("Later")));
            await w.state(id, "idle");
            await until("both panes clear", () => [overview, tab].every((v) => v.terminal.status.state === "clear" && !/needs you/i.test(v.screen())));
            assert.equal((await w.snapshot()).decisions.length, 0);
        }
        finally {
            overview.app.quit();
            tab.app.quit();
            await w.close();
        }
    });
    test("a yes/no dialog can be answered with a key or left to the coordinator", async () => {
        const w = await world((ask) => (ask.last.includes("Posted") ? done : ask.lastRole === "tool" ? call("post_update", { text: ask.last }) : ask.turn === 0 ? call("bash", { command: ask.thread === "T02" ? "touch forbidden" : "echo hi" }) : done), {
            trusted: true,
            setup: ({ workspace }) => {
                mkdirSync(path.join(workspace, ".pi", "extensions"), { recursive: true });
                writeFileSync(path.join(workspace, ".pi", "extensions", "gate.js"), `export default (pi) => pi.on("tool_call", async (e, ctx) => e.toolName === "bash" && !(await ctx.ui.confirm("Allow bash?", "echo hi")) ? { block: true, reason: "no" } : undefined);`);
            },
        });
        const id = await w.start("Gate");
        const v = open(w, id);
        try {
            await v.shows(/! Permission +a answer\n +Allow bash\?/);
            assert.equal(v.terminal.status.kind, "permission");
            v.terminal.type("a");
            await v.shows(/1 Yes\n.*2 No\n.*3 Answer in your own words/);
            v.terminal.type("3", ..."sure why not", ENTER);
            await until("the event for the coordinator", () => w.events.some((e) => e.type === "decision_text_reply" && e.payload.text === "sure why not"));
            assert.equal((await w.snapshot()).decisions.length, 1, "words are never read as approval by the program itself");
            v.terminal.type("a", "1");
            await w.state(id, "idle");
            const other = await w.start("Ignore permission");
            const tab = open(w, other);
            try {
                await tab.shows(/! Permission +a answer/);
                tab.terminal.type("a", "4");
                await until("ignored permission", () => w.asks.some((a) => a.thread === other && a.last.includes('outcome="ignored"')));
                await until("permission cleared", () => tab.terminal.status.state === "clear");
                await w.state(other, "idle");
                assert.equal(existsSync(path.join(w.workspace, "forbidden")), false);
            }
            finally {
                tab.app.quit();
            }
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: select text with the mouse, press c to comment, and build or cancel a quoted reply draft", async () => {
        assert.equal(formatSelectionComment("\u001b[31mfirst  \u001b[0m\n  second   ", "  Look here  "), "> first\n>   second\n\nLook here");
        assert.equal(formatSelectionComment("line 1\n\nline 3", "Note", "Earlier draft  \n"), "Earlier draft\n\n> line 1\n> \n> line 3\n\nNote");
        assert.equal(formatSelectionComment("quoted", "   "), undefined);
        assert.equal(formatSelectionComment("  \n  ", "comment"), undefined);
        const w = await world((ask) => {
            if (ask.last.includes("<direct-message"))
                return call("post_update", { text: "Got reply" });
            return ask.lastRole === "tool" ? done : call("post_update", { text: "Alpha heading\n\nFirst **styled** line\nSecond plain line" });
        });
        const id = await w.start("Quote test");
        await w.state(id, "idle");
        const v = open(w, id, 70);
        const rowOf = (needle) => v.screen().split("\n").findIndex((l) => l.includes(needle)) + 1;
        const copied = () => v.terminal.writes.flatMap((chunk) => [...chunk.matchAll(/\u001b]52;c;([A-Za-z0-9+/=]+)\u0007/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8")));
        try {
            await v.shows(/Alpha heading[\s\S]*First styled line[\s\S]*Second plain line/);
            assert.doesNotMatch(v.screen().split("\n").at(-1), /\bc comment\b/);
            // Pressing c with no selection does not open an overlay or modify drafts.
            v.terminal.type("c");
            await v.shows(/Select text first/);
            assert.doesNotMatch(v.screen(), /Comment on selection|Reply directly to/);
            // Help documents the comment key.
            v.terminal.type("?");
            await v.shows(/comment on selected text/);
            v.terminal.type(ESC);
            await v.shows(/Alpha heading/);
            // SGR drag selection still copies via OSC 52 and offers c comment without opening a prompt by itself.
            const alphaRow = rowOf("Alpha heading");
            assert.ok(alphaRow > 0);
            v.terminal.type(`\u001b[<0;2;${alphaRow}M`, `\u001b[<32;14;${alphaRow}M`, `\u001b[<0;14;${alphaRow}m`);
            await v.shows(/c comment {3}r reply/);
            assert.equal(copied().at(-1), "Alpha heading");
            assert.doesNotMatch(v.screen(), /Comment on selection/);
            // Typing q or ? inside the comment overlay enters text instead of quitting or opening Help;
            // footer does not advertise c/r while typing; clicking inside the box + Escape keeps the selection.
            v.terminal.type("c");
            await v.shows(/Comment on selection[\s\S]*▎ Alpha heading/);
            assert.doesNotMatch(v.screen().split("\n").at(-1), /\bc comment\b|\br reply\b/);
            const bounds = v.app.modal.overlay.getBounds();
            assert.ok(bounds);
            v.terminal.type(`\u001b[<0;${bounds.col + 2};${bounds.row + 1}M`, `\u001b[<0;${bounds.col + 2};${bounds.row + 1}m`);
            v.terminal.type(..."quick question?", ESC);
            await until("the comment overlay to close", () => !/Comment on selection/.test(v.screen()));
            assert.equal(v.exited(), undefined);
            assert.equal(v.app.tui.hasActiveSelection(), true, "clicking inside the box and pressing Escape preserves the active selection");
            await v.shows(/c comment {3}r reply/);
            assert.doesNotMatch(v.screen(), /Reply directly to|quick question/);
            // Empty submit closes the overlay without modifying the draft.
            v.terminal.type("c");
            await v.shows(/Comment on selection/);
            v.terminal.type(..."   ", ENTER);
            await until("empty comment to close without opening reply", () => !/Comment on selection/.test(v.screen()));
            assert.doesNotMatch(v.screen(), /Reply directly to/);
            // Enter adds the quote + comment to the reply draft and goes back to reading; it never opens the reply box or sends.
            v.terminal.type("c");
            await v.shows(/Comment on selection/);
            v.terminal.type(..."Check this heading", ENTER);
            await v.shows(/r review 1 comment/);
            assert.doesNotMatch(v.screen(), /Comment on selection|Reply directly to/);
            const asksBefore = w.asks.filter((a) => a.thread === id).length;
            await sleep(150);
            assert.equal(w.asks.filter((a) => a.thread === id).length, asksBefore, "submitting a comment never sends automatically");
            // Clearing a live selection by single click transitions active -> inactive and prevents quoting stale text.
            v.terminal.type(`\u001b[<0;2;${alphaRow}M`, `\u001b[<32;14;${alphaRow}M`, `\u001b[<0;14;${alphaRow}m`);
            await v.shows(/c comment {3}.*r review 1 comment/);
            assert.equal(v.app.tui.hasActiveSelection(), true);
            v.terminal.type(`\u001b[<0;2;${alphaRow}M`, `\u001b[<0;2;${alphaRow}m`);
            await until("selection cleared by click", () => !v.app.tui.hasActiveSelection() && !/\bc comment\b/.test(v.screen()));
            v.terminal.type("c");
            await v.shows(/Select text first/);
            // resetTextSelection() also clears remembered text.
            v.terminal.type(`\u001b[<0;2;${alphaRow}M`, `\u001b[<32;6;${alphaRow}M`, `\u001b[<0;6;${alphaRow}m`);
            await v.shows(/c comment/);
            v.app.tui.resetTextSelection();
            await until("selection cleared by resetTextSelection", () => !v.app.tui.hasActiveSelection() && !/\bc comment\b/.test(v.screen()));
            v.terminal.type("c");
            await v.shows(/Select text first/);
            assert.doesNotMatch(v.screen(), /Comment on selection/);
            // Multi-line selection with styled Markdown appends to the existing reply draft, preserving its text.
            const line1 = rowOf("First styled line"), line2 = rowOf("Second plain line");
            assert.ok(line1 > 0 && line2 > line1);
            v.terminal.type(`\u001b[<0;2;${line1}M`, `\u001b[<32;40;${line2}M`, `\u001b[<0;40;${line2}m`);
            await v.shows(/c comment/);
            v.terminal.type("c");
            await v.shows(/Comment on selection[\s\S]*First styled line/);
            v.terminal.type(..."Update both lines", ENTER);
            await v.shows(/r review 2 comments/);
            // r opens the reply box with the existing draft and both comments in the order they were added.
            v.terminal.type("r");
            await v.shows(/Reply directly to T01[\s\S]*> Alpha heading[\s\S]*Check this heading[\s\S]*> First styled line[\s\S]*Update both lines[\s\S]*Enter send {3}Esc save draft/);
            // Cursor is at the end of the reply editor, so typing appends before sending with Enter.
            v.terminal.type(..." please", ENTER);
            await until("the combined quoted reply to reach the worker", () => w.asks.some((a) => a.thread === id && a.last.includes("Update both lines please")));
            const messages = await w.client.request("list_messages", { threadId: id });
            assert.equal(messages.at(-1)?.text, "> Alpha heading\n\nCheck this heading\n\n> First styled line\n>  Second plain line\n\nUpdate both lines please");
            const sent = w.asks.find((a) => a.thread === id && a.last.includes("Update both lines please")).last;
            assert.ok(!sent.includes("\u001b["), "ANSI sequences are stripped from quoted text");
            await w.state(id, "idle");
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    async function selectionThread(columns = 70) {
        const w = await world((ask) => ask.lastRole === "tool" || ask.last.includes("<direct-message") ? done : call("post_update", {
            text: "Alpha wrapped display sentence on top\n\nBeta target line below",
        }));
        const id = await w.start("Selection regressions");
        await w.state(id, "idle");
        const v = open(w, id, columns);
        const rowOf = (needle) => {
            const row = v.screen().split("\n").findIndex((line) => line.includes(needle)) + 1;
            assert.ok(row > 0, `${needle} is visible`);
            return row;
        };
        const release = (row, end) => v.terminal.type(`\u001b[<0;${end};${row}m`);
        const select = (row, end, complete = true) => {
            v.terminal.type(`\u001b[<0;2;${row}M`, `\u001b[<32;${end};${row}M`);
            if (complete)
                release(row, end);
        };
        return { w, id, v, rowOf, select, release };
    }
    test("thread tab: an unreleased replacement drag cannot quote the previous selection", async () => {
        const { w, v, rowOf, select, release } = await selectionThread();
        const clipboardWrites = () => v.terminal.writes.filter((line) => line.startsWith("\u001b]52;c;"));
        try {
            await v.shows(/Alpha wrapped[\s\S]*Beta target/);
            select(rowOf("Alpha wrapped"), 14);
            await v.shows(/c comment/);
            const before = clipboardWrites().length;
            const beta = rowOf("Beta target");
            select(beta, 12, false);
            assert.equal(v.app.tui.hasActiveSelection(), true);
            v.terminal.type("c");
            await v.shows(/Select text first/);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
            assert.equal(clipboardWrites().length, before);
            release(beta, 12);
            await v.shows(/c comment/);
            assert.deepEqual(clipboardWrites().slice(before), [`\u001b]52;c;${Buffer.from("Beta target").toString("base64")}\u0007`]);
            v.terminal.type("c");
            await v.shows(/Comment on selection[\s\S]*▎ Beta target/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: Help preserves a selection and its comment action", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("?");
            await v.shows(/comment on selected text/);
            v.terminal.type(ESC, "c");
            await v.shows(/Comment on selection[\s\S]*▎ Beta target/);
            assert.equal(v.app.tui.hasActiveSelection(), true);
            v.terminal.type(ESC, "?");
            await v.shows(/comment on selected text/);
            const line = v.screen().split("\n")[rowOf("comment on selected text") - 1];
            const col = line.indexOf("comment on selected text") + 1;
            drag(v.terminal, rowOf("comment on selected text"), col, col + 6);
            assert.equal(copiedText(v.terminal).at(-1), "comment", "Help still copies, but replaces the original selection");
            v.terminal.type(ESC, "c");
            await v.shows(/Select text first/);
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: resize and expand invalidate a reflowed selection", async () => {
        const { w, v, rowOf, select } = await selectionThread(38);
        try {
            await v.shows(/Alpha wrapped[\s\S]*Beta target/);
            select(rowOf("Alpha wrapped") + 1, 10);
            await v.shows(/c comment/);
            v.terminal.resize(26);
            await v.shows(/─{24}/);
            v.terminal.type("c");
            await v.shows(/Select text first/);
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
            v.terminal.resize(70);
            await v.shows(/─{68}/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("e");
            await until("expand clears selection", () => !v.app.tui.hasActiveSelection() && !/\bc comment\b/.test(v.screen()));
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("v");
            await v.shows(/v summary/);
            assert.equal(v.app.tui.hasActiveSelection(), false);
            v.terminal.type("v");
            await v.shows(/Beta target/);
            v.terminal.type("c", "c");
            await v.shows(/Select text first/);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: leaving reply and confirm prompts cannot resurrect their copied text", async () => {
        const { w, v, rowOf, select } = await selectionThread(60);
        try {
            await v.shows(/Beta target/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("r", ..."Draft data");
            await v.shows(/Draft data/);
            select(rowOf("Draft data"), 11);
            assert.equal(copiedText(v.terminal).at(-1), "Draft data");
            await until("the editor text is selected", () => v.app.tui.hasActiveSelection());
            v.terminal.type(ESC);
            await v.shows(/r reply/);
            v.terminal.type("c");
            await v.shows(/Select text first/); // the notice used to put the divider under the old selection
            const before = copiedText(v.terminal).length;
            v.terminal.type("c");
            v.app.tui.renderNow();
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
            assert.equal(copiedText(v.terminal).length, before);
            v.terminal.type("D");
            await v.shows(/Resolve T01/);
            select(rowOf("Resolve T01"), 12);
            assert.equal(copiedText(v.terminal).at(-1), "Resolve T01");
            v.terminal.type(ESC, "c", "c");
            await v.shows(/r reply/);
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
            v.terminal.type("r");
            await v.shows(/Draft data/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: job and picker selections cannot leak back onto the timeline", async () => {
        const w = await world((ask) => ask.lastRole === "tool" ? done : call("start_job", { command: "echo serving; sleep 30", description: "Dev server" }));
        const id = await w.start("Serve it");
        const v = open(w, id);
        const rowOf = (text) => v.screen().split("\n").findIndex((line) => line.includes(text)) + 1;
        try {
            await v.shows(/⚙ Dev server/);
            v.terminal.type("J");
            await v.shows(/Background jobs/);
            assert.ok(rowOf("Background jobs") > 0);
            drag(v.terminal, rowOf("Background jobs"), 2, 16);
            assert.equal(copiedText(v.terminal).at(-1), "Background jobs");
            v.terminal.type("1");
            await v.shows(/\$ echo serving; sleep 30/);
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.ok(rowOf("$ echo serving") > 0);
            drag(v.terminal, rowOf("$ echo serving"), 4, 15);
            await v.shows(/c comment/);
            v.terminal.type("c");
            await v.shows(/Comment on selection[\s\S]*▎ echo serving/);
            v.terminal.type(ESC, "r");
            await v.shows(/Reply directly to T01/);
            v.terminal.type(ESC);
            await v.shows(/r reply/);
            v.terminal.type("c", "c");
            v.app.tui.renderNow();
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
            v.terminal.type("J", "1");
            await v.shows(/\$ echo serving; sleep 30/);
            drag(v.terminal, rowOf("$ echo serving"), 4, 15);
            await v.shows(/c comment/);
            v.terminal.type(ESC, "c", "c");
            await v.shows(/r reply/);
            assert.equal(v.app.tui.hasActiveSelection(), false);
            assert.doesNotMatch(v.screen(), /Comment on selection|c comment/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: sends the full bracket-pasted draft after Esc and appending a comment", async () => {
        const { w, id, v, rowOf, select } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            const largePaste = "Pasted segment ".repeat(239) + "TAIL";
            assert.equal(largePaste.length, 3589);
            v.terminal.type("r");
            await v.shows(/Reply directly to T01/);
            v.terminal.type(`\u001b[200~${largePaste}\u001b[201~`);
            await v.shows(/\[paste #1/);
            v.terminal.type(ESC);
            await until("large paste draft saved", () => !/Enter send/.test(v.screen()));
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Appended after paste", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/Enter send {3}Esc save draft/);
            v.terminal.type(ENTER);
            await v.shows(/Sent to T01/);
            const messages = await w.client.request("list_messages", { threadId: id });
            assert.equal(messages.at(-1)?.text, `${largePaste}\n\n> Beta target\n\nAppended after paste`);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: a reply in flight does not wipe a newer comment draft", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        const original = v.app.request.bind(v.app);
        let releaseSend;
        const gate = new Promise((resolve) => { releaseSend = resolve; });
        v.app.request = async (op, body) => {
            if (op === "reply_thread")
                await gate;
            return original(op, body);
        };
        try {
            await v.shows(/Beta target/);
            v.terminal.type("r", ..."First reply", ENTER);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Saved during send", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type(ESC);
            releaseSend();
            await v.shows(/Sent to T01/);
            await v.shows(/r review 1 comment/); // a comment added during the send is still waiting
            v.terminal.type("r");
            await v.shows(/Reply directly to T01[\s\S]*> Beta target[\s\S]*Saved during send/);
            assert.doesNotMatch(v.screen(), /Reply directly to T01[\s\S]*First reply[\s\S]*Saved during send/);
        }
        finally {
            releaseSend();
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: failed send restores its text into an open newer reply draft", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        const original = v.app.request.bind(v.app);
        let unblock;
        const gate = new Promise((resolve) => { unblock = resolve; });
        v.app.request = async (op, body) => {
            if (op !== "reply_thread")
                return original(op, body);
            await gate;
            throw new Error("Reply failed for test");
        };
        try {
            await v.shows(/Beta target/);
            v.terminal.type("r", ..."First reply", ENTER);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Newer comment", ENTER);
            await v.shows(/r review 1 comment/);
            unblock();
            await v.shows(/Reply failed for test/);
            await v.shows(/r review 1 comment/); // a failed send leaves the waiting comment in the draft
            v.terminal.type(ESC, "r");
            await v.shows(/Reply directly to T01[\s\S]*First reply[\s\S]*> Beta target[\s\S]*Newer comment/);
            // Deleting the newer comment leaves only the plain sent text, with no count.
            v.terminal.type("\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", ESC);
            await v.shows(/r reply/);
            assert.doesNotMatch(v.screen(), /review \d+ comments?/);
        }
        finally {
            unblock();
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: several comments wait in the reply draft, can be edited, and send as one message", async () => {
        const { w, id, v, rowOf, select } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            // An existing draft stays first.
            v.terminal.type("r", ..."Intro", ESC);
            await v.shows(/r reply/);
            select(rowOf("Alpha wrapped"), 14);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."First note", ENTER);
            await v.shows(/r review 1 comment/);
            assert.doesNotMatch(v.screen(), /Reply directly to|Comment on selection/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Second note", ENTER);
            await v.shows(/r review 2 comments/);
            // Editing in the reply box keeps the count truthful.
            v.terminal.type("r");
            await v.shows(/Reply directly to T01[\s\S]*Intro[\s\S]*> Alpha wrapped[\s\S]*First note[\s\S]*> Beta target[\s\S]*Second note/);
            v.terminal.type(..." please", ESC);
            await v.shows(/r review 2 comments/);
            // Help and resizing do not lose the waiting comments.
            v.terminal.type("?");
            await v.shows(/comment on selected text/);
            v.terminal.type(ESC);
            await v.shows(/r review 2 comments/);
            for (const columns of [30, 24, 21, 18, 16]) {
                v.terminal.resize(columns);
                await until(`close and review at ${columns} columns`, () => {
                    const footer = v.screen().split("\n").at(-1);
                    return footer.length <= columns && /\bq\b/.test(footer) && (columns >= 24 ? /r review 2 comments/ : /r review 2/).test(footer);
                });
            }
            v.terminal.resize(70);
            await v.shows(/r review 2 comments/);
            // One Enter sends one message in the order the comments were added.
            v.terminal.type("r");
            await v.shows(/Reply directly to T01[\s\S]*Intro[\s\S]*First note[\s\S]*Second note please/);
            v.terminal.type(ENTER);
            await v.shows(/Sent to T01/);
            const messages = await w.client.request("list_messages", { threadId: id });
            assert.equal(messages.at(-1)?.text, "Intro\n\n> Alpha wrapped\n\nFirst note\n\n> Beta target\n\nSecond note please");
            await until("the count to go", () => !/review \d+ comments?/.test(v.screen()));
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: a comment deleted in the reply box stops counting and is not sent", async () => {
        const { w, id, v, rowOf, select } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            select(rowOf("Alpha wrapped"), 14);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."First note", ENTER);
            await v.shows(/r review 1 comment/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Second note", ENTER);
            await v.shows(/r review 2 comments/);
            v.terminal.type("r");
            await v.shows(/Second note/);
            // Ctrl+U at the end deletes the last note, its blank line, the quote and its blank line.
            v.terminal.type("\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", ESC);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/Reply directly to T01[\s\S]*First note/);
            assert.doesNotMatch(v.screen(), /Second note/);
            v.terminal.type(ENTER);
            await v.shows(/Sent to T01/);
            const messages = await w.client.request("list_messages", { threadId: id });
            assert.equal(messages.at(-1)?.text, "> Alpha wrapped\n\nFirst note");
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: a failed send restores the count of a drafted comment", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        const original = v.app.request.bind(v.app);
        let unblock;
        const gate = new Promise((resolve) => { unblock = resolve; });
        v.app.request = async (op, body) => {
            if (op !== "reply_thread")
                return original(op, body);
            await gate;
            throw new Error("Reply failed for test");
        };
        try {
            await v.shows(/Beta target/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Sent note", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r", ENTER);
            unblock();
            await v.shows(/Reply failed for test/);
            await v.shows(/r review 1 comment/);
            // Reopening the restored draft and saving it again keeps the count.
            v.terminal.type("r");
            await v.shows(/Sent note/);
            v.terminal.type(ESC);
            await v.shows(/r review 1 comment/);
        }
        finally {
            unblock();
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: a failed send keeps a sent comment and a newer comment apart", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        const original = v.app.request.bind(v.app);
        let unblock;
        const gate = new Promise((resolve) => { unblock = resolve; });
        v.app.request = async (op, body) => {
            if (op !== "reply_thread")
                return original(op, body);
            await gate;
            throw new Error("Reply failed for test");
        };
        try {
            await v.shows(/Beta target/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Sent note", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r", ENTER);
            // Add a newer comment while the send is in flight.
            select(rowOf("Alpha wrapped"), 14);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Newer note", ENTER);
            await v.shows(/r review 1 comment/);
            unblock();
            await v.shows(/Reply failed for test/);
            await v.shows(/r review 2 comments/);
            // Delete only the newer block; the sent comment keeps its own count.
            v.terminal.type("r");
            await v.shows(/Newer note/);
            v.terminal.type("\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", ESC);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/Sent note/);
            assert.doesNotMatch(v.screen(), /Newer note/);
        }
        finally {
            unblock();
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: clearing a fresh comment and retyping a quote in one burst leaves no count", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."note", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/note/);
            v.terminal.type("\u0015", "\u0015", "\u0015", "\u0015", ..."> Beta target", ESC);
            await v.shows(/r reply/);
            assert.doesNotMatch(v.screen(), /review \d+ comments?/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: replacing or retyping the draft does not keep old comment spans", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."First note", ENTER);
            await v.shows(/r review 1 comment/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Second note", ENTER);
            await v.shows(/r review 2 comments/);
            // Replace everything in one reply session.
            v.terminal.type("r");
            await v.shows(/Second note/);
            v.terminal.type("\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", ..."hello", ESC);
            await v.shows(/r reply/);
            assert.doesNotMatch(v.screen(), /review \d+ comments?/);
            // Emptying and retyping in one reply session leaves manual text uncounted.
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."note", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/note/);
            v.terminal.type("\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", ..."> Beta target", ESC);
            await v.shows(/r reply/);
            assert.doesNotMatch(v.screen(), /review \d+ comments?/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: waiting counts do not return for manual drafts after send or empty", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."note", ENTER);
            await v.shows(/r review 1 comment/);
            // Sent comments leave no count behind, even for the same quote typed by hand.
            v.terminal.type("r", ENTER);
            await v.shows(/Sent to T01/);
            await until("count cleared after send", () => !/review \d+ comments?/.test(v.screen()));
            v.terminal.type("r", ..."> Beta target", ESC);
            await v.shows(/r reply/);
            assert.doesNotMatch(v.screen(), /review \d+ comments?/);
            // An existing draft with the same quote is not a comment; deleting the appended comment leaves the count at zero.
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."note", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/note/);
            v.terminal.type("\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", ESC);
            await v.shows(/r reply/);
            assert.doesNotMatch(v.screen(), /review \d+ comments?/);
            v.terminal.type("r");
            await v.shows(/Reply directly to T01[\s\S]*> Beta target/);
            v.terminal.type(ESC);
            await v.shows(/r reply/);
            // Emptying the draft also retires the count; typing the same quote again stays manual.
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."note", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/note/);
            v.terminal.type("\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", "\u0015", ESC);
            await v.shows(/r reply/);
            assert.doesNotMatch(v.screen(), /review \d+ comments?/);
            v.terminal.type("r", ..."> Beta target", ESC);
            await v.shows(/r reply/);
            assert.doesNotMatch(v.screen(), /review \d+ comments?/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: editing a quoted line keeps the comment count", async () => {
        const { w, id, v, rowOf } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            const top = rowOf("Alpha wrapped"), bottom = rowOf("Beta target");
            v.terminal.type(`\u001b[<0;2;${top}M`, `\u001b[<32;23;${bottom}M`, `\u001b[<0;23;${bottom}m`);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."multi", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/multi/);
            // Move to the first quoted line and append to it.
            v.terminal.type("\u001b[A", "\u001b[A", "\u001b[A", "\u001b[A", "\u0005", ..." edited", ESC);
            await v.shows(/r review 1 comment/);
            v.terminal.type("r");
            await v.shows(/> Alpha wrapped display sentence on top edited/);
            v.terminal.type(ENTER);
            await v.shows(/Sent to T01/);
            const messages = await w.client.request("list_messages", { threadId: id });
            assert.equal(messages.at(-1)?.text, "> Alpha wrapped display sentence on top edited\n> \n>  Beta target line below\n\nmulti");
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: comments waiting in one thread do not appear in another", async () => {
        const w = await world((ask) => ask.lastRole === "tool" || ask.last.includes("<direct-message") ? done : call("post_update", { text: "Alpha heading\n\nBeta target line" }));
        const first = await w.start("First"), second = await w.start("Second");
        await w.state(first, "idle");
        await w.state(second, "idle");
        const a = open(w, first), b = open(w, second);
        const rowOf = (v) => v.screen().split("\n").findIndex((line) => line.includes("Alpha heading")) + 1;
        const select = (v) => {
            const row = rowOf(v);
            assert.ok(row > 0);
            v.terminal.type(`\u001b[<0;2;${row}M`, `\u001b[<32;14;${row}m`);
        };
        try {
            await a.shows(/Alpha heading/);
            await b.shows(/Alpha heading/);
            select(a);
            await a.shows(/c comment/);
            a.terminal.type("c", ..."For first", ENTER);
            await a.shows(/r review 1 comment/);
            assert.doesNotMatch(b.screen(), /review \d+ comments?/);
            select(b);
            await b.shows(/c comment/);
            b.terminal.type("c", ..."For second", ENTER);
            await b.shows(/r review 1 comment/);
            await a.shows(/r review 1 comment/);
            a.terminal.type("r");
            await a.shows(/For first/);
            assert.doesNotMatch(a.screen(), /For second/);
        }
        finally {
            a.app.quit();
            b.app.quit();
            await w.close();
        }
    });
    test("thread tab: waiting comments survive Esc, scrolling, jobs, the log picker and Help", async () => {
        const { w, v, rowOf, select } = await selectionThread();
        try {
            await v.shows(/Beta target/);
            select(rowOf("Beta target"), 12);
            await v.shows(/c comment/);
            v.terminal.type("c", ..."Keep me", ENTER);
            await v.shows(/r review 1 comment/);
            v.terminal.type(ESC, "\u001b[5~", "\u001b[6~", "J");
            await v.shows(/This thread has no background jobs/);
            await v.shows(/r review 1 comment/);
            v.terminal.type("l");
            await v.shows(/Open logs in which editor/);
            v.terminal.type(ESC);
            await v.shows(/r review 1 comment/);
            v.terminal.type("?");
            await v.shows(/comment on selected text/);
            v.terminal.type(ESC);
            await v.shows(/r review 1 comment/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("overview: an active delivery has one compact row with the user's phase names, readable when narrow, and mouse selection works", async () => {
        const w = await world(async (ask) => {
            const r = /You are the (implementer|reviewer) for delivery/.exec(ask.system)?.[1];
            if (!r)
                return done;
            if (r === "implementer") {
                if (ask.lastRole === "tool")
                    return call("submit_work", { summary: "done" });
                if (ask.last.includes("<phase-task")) {
                    const dir = /Put the result here: ([^\n]+)/.exec(ask.last)[1].trim();
                    return call("bash", { command: `mkdir -p ${JSON.stringify(dir)} && echo x > ${JSON.stringify(path.join(dir, "out.txt"))}` });
                }
                return done;
            }
            if (ask.last.includes("<review-request")) {
                await sleep(3000);
                return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
            }
            return done;
        }, { setup: (x) => {
                const folder = path.join(x.projectDir, "deliver", "workflows", "report");
                mkdirSync(folder, { recursive: true });
                writeFileSync(path.join(folder, "workflow.json"), JSON.stringify({ description: "data report", phases: [
                        { name: "Process data", type: "work", description: "clean", output: "files" },
                        { name: "Review data", type: "review", description: "check" },
                    ] }));
            } });
        const v = open(w, undefined, 60);
        try {
            const cited = await w.ask("Make the report");
            await w.client.request("deliver", { workflow: "report", title: "Quarterly report", brief: "Do the report", citedMessageIds: [cited] });
            await until("delivery active", async () => ["checking", "reviewing"].includes((await w.snapshot()).workOrders?.[0]?.status ?? ""), 15_000);
            await v.shows(/Deliveries +1/);
            await v.shows(/D01 {2}Process data → Review data/);
            // Above the threads: the Deliveries heading comes before thread headings.
            const screen = v.screen();
            assert.ok(screen.indexOf("Deliveries") >= 0 && screen.indexOf("Deliveries") < screen.indexOf("Working"), "the delivery row sits above its threads");
            // Narrow panes keep the row readable inside the pane width.
            for (const columns of [32, 24, 21]) {
                v.terminal.resize(columns);
                await until(`narrow delivery row at ${columns}`, () => {
                    const lines = v.screen().split("\n");
                    return lines.some((line) => line.includes("D01")) && lines.every((line) => stripVTControlCharacters(line).length <= columns);
                });
                assert.match(stripVTControlCharacters(v.screen()), /D01/);
            }
            v.terminal.resize(60);
            await v.shows(/D01 {2}Process data → Review data/);
            const y = v.screen().split("\n").findIndex((line) => line.includes("D01")) + 1;
            v.terminal.type(`\u001b[<0;4;${y}M`, `\u001b[<0;4;${y}m`);
            await until("delivery row selected by mouse", () => v.screen().split("\n").some((line) => line.includes("▌") && line.includes("D01")));
            // Selecting a thread row with the mouse still works afterwards.
            const threadLine = v.screen().split("\n").findIndex((line) => /T01/.test(line)) + 1;
            v.terminal.type(`\u001b[<0;4;${threadLine}M`, `\u001b[<0;4;${threadLine}m`);
            await until("thread selected by mouse", () => v.screen().split("\n").some((line) => line.includes("▌") && line.includes("T01")));
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("rendering is limited to 15 frames a second", async () => {
        let frames = 0;
        const t = throttle(() => { frames++; });
        const start = Date.now();
        while (Date.now() < start + 500) {
            t.request();
            await sleep(2);
        }
        await sleep(80);
        // A busy machine can take longer than asked, so compare with the time that really passed.
        const elapsed = Date.now() - start;
        assert.ok(frames >= 5 && frames <= elapsed * 15 / 1000 + 1, `${frames} frames in ${elapsed} ms`);
        t.dispose();
    });
    test("thread tab: tool calls stay visible in the timeline after the run", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("bash", { command: "echo hello" });
            if (ask.turn === 1)
                return call("bash", { command: "exit 3" });
            if (ask.turn === 2)
                return call("post_update", { text: "Done" });
            return done;
        });
        const id = await w.start("Traced");
        const v = open(w, id);
        try {
            await w.state(id, "idle");
            await v.shows(/✓ bash · /);
            await v.shows(/✗ bash · /);
            await v.shows(/✓ post_update · /);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("thread tab: the tool-span waterfall and its drill-down to the run", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("bash", { command: "echo hello" });
            if (ask.turn === 1)
                return call("bash", { command: "exit 3" });
            if (ask.turn === 2)
                return call("post_update", { text: "Done" });
            return done;
        });
        const id = await w.start("Traced");
        const v = open(w, id);
        try {
            await w.state(id, "idle");
            // The waterfall cursor starts on the last span the viewer has received when w is pressed;
            // wait for the final tool record to arrive, or a lagging snapshot leaves the cursor on an older row.
            await v.shows(/✓ post_update ·/);
            v.terminal.type("w");
            await v.shows(/R0001 · fake\/script · 3 calls · 1 failed/);
            await v.shows(/› .*post_update/);
            v.terminal.type("k");
            await v.shows(/› .*bash/);
            v.terminal.type(ENTER);
            await v.shows(/✗ failed bash/);
            await v.shows(/Duration \d+ms · result \d+ B · command error/);
            await v.shows(/R0001 · fake\/script · settled/);
            await v.shows(/Thread T01 · Traced/);
            v.terminal.type(ESC);
            await v.shows(/j k move · Enter opens the span/);
            v.terminal.type("w");
            await v.shows(/✓ bash · /);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
    test("overview: threads show tool activity at a glance", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("bash", { command: "echo hello" });
            if (ask.turn === 1)
                return call("bash", { command: "exit 3" });
            if (ask.turn === 2)
                return call("post_update", { text: "Done" });
            return done;
        });
        const id = await w.start("Traced");
        const v = open(w);
        try {
            await w.state(id, "idle");
            await v.shows(/⚒ 3·1✗/);
        }
        finally {
            v.app.quit();
            await w.close();
        }
    });
});
