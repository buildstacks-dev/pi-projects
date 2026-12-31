import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { IndexDb } from "../db/index-db.js";
import { WireClient } from "../protocol/client.js";
import { readLock } from "../protocol/launch.js";
import { coordinator, fakeRex, register, sleep, until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const worker = (ask) => (ask.turn === 0 ? call("post_update", { text: `Report from ${ask.thread}` }) : done);
const tagOf = (text) => /\[(M\d+)[^\]]*\]\s*$/.exec(text)?.[1];
describe("coordinator", { concurrency: 5 }, () => {
    test("init, message tags, two threads, receipts and reports", async () => {
        const w = await world((ask) => {
            if (ask.thread !== "coordinator")
                return worker(ask);
            if (ask.lastRole === "tool")
                return { text: "On it." };
            if (ask.last.includes("both")) {
                const id = tagOf(ask.last);
                return { tools: ["One", "Two"].map((n) => ({ name: "start_task", args: { title: `Task ${n}`, brief: `Do ${n}`, citedMessageIds: [id] } })) };
            }
            return { text: "Hello." };
        });
        const host = await coordinator(w);
        try {
            await host.say("before the project");
            assert.ok(!w.asks.at(-1).tools.includes("start_task"), "tools stay off without a project");
            assert.ok(!w.asks.at(-1).last.includes("[M"));
            await host.say("/project init Demo app");
            assert.match(host.notices.join("\n"), /Project Demo app is open/);
            assert.ok(!host.notices.some((n) => /Pi Projects needs Rex/.test(n)), "the Rex stand-in lets init proceed");
            await host.say("hi there");
            const first = w.asks.at(-1);
            assert.match(first.last, /^hi there\n\[M001\]$/);
            assert.ok(first.tools.includes("start_task"));
            assert.match(first.all, /You coordinate a Pi project/);
            assert.match(first.all, /You own the loop/);
            assert.match(first.all, /Do not resolve a thread while another thread is still reviewing it/);
            await host.say("Please do both");
            assert.match(w.asks.find((a) => a.last.includes("both")).last, /\[M003 · previous coordinator message M002\]$/);
            const turns = () => w.asks.filter((a) => a.thread === "coordinator").length;
            const started = turns();
            await until("both reports", async () => (await host.entries("pi-projects-report")).length === 2);
            assert.deepEqual((await host.entries("pi-projects-report")).map((e) => e.data.threadId).sort(), ["T01", "T02"]);
            assert.equal((await host.entries("pi-projects-receipt")).filter((e) => e.data.kind === "delivery").length, 2);
            await until("the finished-thread wake turn", () => turns() > started);
            await sleep(500);
            assert.equal(turns(), started + 1, "both finished threads share one batched coordinator turn");
            const wake = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.match(wake.all, /\[T01 · Task One\] finished with a report and is idle/);
            assert.match(wake.all, /\[T02 · Task Two\] finished with a report and is idle/);
            assert.match(wake.all, /latest report: Report from T01/, "the wake turn carries the latest report it needs to act on");
            await host.say("status?");
            const last = w.asks.at(-1);
            assert.match(last.all, /T01 · Task One · idle/);
            assert.match(last.all, /Report from T01/);
            assert.ok(!last.all.includes("DLV"), "receipts stay out of the model's context");
            const task = w.asks.find((a) => a.thread === "T01");
            assert.match(task.all, /<cited id="M003" author="user"[^>]*>\nPlease do both\n/);
            await host.say("/project close");
            assert.match(host.notices.join("\n"), /Demo app is closed/);
            await host.say("after closing");
            assert.ok(!w.asks.at(-1).tools.includes("start_task"));
            assert.ok(!/\[M\d+\]$/.test(w.asks.at(-1).last));
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("report cards stay out of the coordinator context while its state carries the latest report and question", async () => {
        const w = await world((ask) => {
            if (ask.thread === "coordinator") {
                if (ask.last.includes("start the long task"))
                    return call("start_task", { title: "Long task", brief: "b", citedMessageIds: [tagOf(ask.last)] });
                return done;
            }
            if (ask.turn === 0)
                return call("post_update", { text: "OLD REPORT: this must not stay in the coordinator context." });
            if (ask.turn === 1)
                return call("post_update", { text: "LATEST REPORT: all checks passed." });
            if (ask.turn === 2)
                return call("request_decision", { question: "Ship the release?", options: [{ id: "y", label: "Yes, ship" }, { id: "n", label: "No, wait" }] });
            return done;
        });
        register(w);
        const host = await coordinator(w);
        try {
            await host.send("/project open Test");
            await host.say("start the long task");
            await until("the question", async () => (await w.snapshot()).decisions.length === 1);
            await until("the three cards", async () => (await host.entries("pi-projects-report")).length === 3);
            const cards = await host.entries("pi-projects-report");
            assert.deepEqual(cards.map((e) => e.data.kind), ["update", "update", "decision"]);
            assert.match(cards[0].data.body, /OLD REPORT/);
            assert.match(cards[1].data.body, /LATEST REPORT/);
            assert.match(cards[2].data.body, /Ship the release\?\n- Yes, ship\n- No, wait/);
            assert.equal((await host.entries("pi-projects-report-trigger")).length, 0, "quiet reports do not trigger turns");
            await host.say("status?");
            const status = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.match(status.all, /latest report: LATEST REPORT: all checks passed\./);
            assert.match(status.all, /Question waiting for the user: 1\. DEC001 \(T01 · Long task\): Ship the release\? \[options: Yes, ship \| No, wait\]/);
            assert.ok(!status.all.includes("OLD REPORT"), "older report cards are not re-sent to the model");
            assert.ok(!status.all.includes("[T01 · Long task]"), "report cards are display-only custom entries");
            // An answer typed at a question in the thread tab still wakes the coordinator with what it needs.
            const { messageId } = await w.client.request("decision_text", { decisionId: "DEC001", text: "Yes, ship it" });
            const reply = await until("the reply wake turn", () => w.asks.filter((a) => a.thread === "coordinator").find((a) => a.all.includes("The user answered DEC001")), 15_000);
            assert.match(reply.all, new RegExp(`The user answered DEC001 in the thread's tab with ${messageId}: "Yes, ship it"`));
            assert.match(reply.all, /Interpret it and call answer_decision with userMessageId M\d+/);
            const replyCard = (await host.entries("pi-projects-report")).find((e) => e.data.kind === "reply");
            assert.match(replyCard.data.body, new RegExp(`The user answered DEC001 in the thread's tab with ${messageId}: "Yes, ship it"`));
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("user resolve and reopen notices reach the coordinator on its next turn without waking it", async () => {
        const w = await world((ask) => {
            if (ask.thread === "coordinator")
                return done;
            if (ask.lastRole === "user")
                return call("no_reply_needed", { reason: "ready" });
            return done;
        });
        register(w);
        const host = await coordinator(w);
        const turns = () => w.asks.filter((a) => a.thread === "coordinator").length;
        try {
            await host.send("/project open");
            await host.send("/project start-task Resting");
            await w.state("T01", "idle");
            const before = turns();
            await host.send("/project resolve-task T01");
            await w.state("T01", "resolved");
            await sleep(500);
            assert.equal(turns(), before, "a user resolve does not wake the coordinator");
            await host.send("/project reopen-task T01");
            await w.state("T01", "idle");
            await sleep(500);
            assert.equal(turns(), before, "a user reopen does not wake the coordinator");
            const cards = await host.entries("pi-projects-report");
            assert.ok(cards.some((e) => e.data.kind === "resolved" && /The user resolved T01/.test(e.data.body)));
            assert.ok(cards.some((e) => e.data.kind === "update" && /The user reopened T01/.test(e.data.body)));
            assert.equal(turns(), before, "the cards themselves do not trigger a turn");
            await host.say("what happened to T01?");
            const next = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.match(next.all, /\[T01 · Resting\] The user resolved T01\./);
            assert.match(next.all, /\[T01 · Resting\] The user reopened T01\./);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("finished and self-resolved threads wake the coordinator once per batch", async () => {
        // Worker startup can outlast the batch window. Release the first three replies together.
        const ready = new Set();
        let release;
        const batch = new Promise((resolve) => { release = resolve; });
        const w = await world(async (ask) => {
            if (ask.thread === "coordinator")
                return done;
            if (ask.turn === 0 && ready.size < 3) {
                ready.add(ask.thread);
                if (ready.size === 3)
                    release();
                await batch;
            }
            if (ask.last.includes("Self resolve") || ask.last.includes("Resolve later"))
                return call("resolve_self", { summary: "Checked and resolved" });
            return worker(ask);
        });
        register(w);
        const host = await coordinator(w);
        const turns = () => w.asks.filter((a) => a.thread === "coordinator").length;
        try {
            await host.send("/project open Test");
            await host.send("/project workers 3");
            const before = turns();
            for (const name of ["Report one", "Report two", "Self resolve"])
                await host.send(`/project start-task ${name}`);
            await until("the three result cards", async () => (await host.entries("pi-projects-report")).length === 3);
            await until("the batched wake turn", () => turns() > before);
            await sleep(1800);
            assert.equal(turns(), before + 1, "all three finished threads share one coordinator turn");
            const wake = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.match(wake.all, /\[T01 · Report one\] finished with a report and is idle/);
            assert.match(wake.all, /\[T02 · Report two\] finished with a report and is idle/);
            assert.match(wake.all, /\[T03 · Self resolve\] resolved itself: Checked and resolved/);
            const cards = await host.entries("pi-projects-report");
            assert.equal(cards.filter((e) => e.data.kind === "resolved").length, 1);
            assert.ok(!cards.some((e) => /finished with a report/.test(e.data.body)), "the wake message stays out of report cards");
            // One self-resolve on its own wakes the coordinator too, without needing a batched pair.
            const afterBatch = turns();
            await host.send("/project start-task Resolve later");
            await until("the single-resolve wake turn", () => turns() > afterBatch, 15_000);
            const single = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.match(single.all, /\[T04 · Resolve later\] resolved itself: Checked and resolved/);
        }
        finally {
            release();
            await host.close();
            await w.close();
        }
    });
    test("a finished wake is dropped if the thread is resolved or starts another run before the timer fires", async () => {
        const w = await world((ask) => {
            if (ask.thread === "coordinator")
                return done;
            if (ask.last.includes("next round"))
                return { ...call("post_update", { text: "Second report" }), delayMs: 2200 };
            if (ask.last.includes("<task"))
                return call("post_update", { text: "First report" });
            return done;
        });
        register(w);
        const host = await coordinator(w);
        const turns = () => w.asks.filter((a) => a.thread === "coordinator").length;
        try {
            await host.send("/project open Test");
            await host.send("/project start-task Resolve me");
            await w.state("T01", "idle");
            await until("the first report", async () => (await host.entries("pi-projects-report")).length === 1);
            await w.client.request("resolve_task", { threadId: "T01", resolved: true });
            await w.state("T01", "resolved");
            await sleep(1900);
            assert.equal(turns(), 0, "resolving before the timer fires cancels the stale wake");
            assert.equal((await w.snapshot()).pendingWakes.length, 0);
            await host.send("/project start-task Run again");
            await w.state("T02", "idle");
            await until("the second thread report", async () => (await host.entries("pi-projects-report")).length === 2);
            await host.send("@T02 next round");
            await sleep(1800);
            assert.equal(turns(), 0, "starting another run supersedes the stale idle wake");
            await until("the wake from the latest run", () => turns() > 0, 15_000);
            const wake = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.equal((wake.all.match(/\[T02 · Run again\] finished with a report and is idle/g) ?? []).length, 1, "the thread is listed once, not once per run");
            assert.match(wake.all, /Second report/);
            await sleep(1700);
            assert.equal(turns(), 1, "only the latest finish wakes the coordinator");
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("a report delivered before a delayed finish still wakes after a reconnect", async () => {
        const w = await world((ask) => {
            if (ask.thread === "coordinator")
                return done;
            if (ask.lastRole === "tool")
                return { ...done, delayMs: 5000 };
            if (ask.last.includes("<task"))
                return call("post_update", { text: "Early report" });
            return done;
        });
        register(w);
        let host = await coordinator(w);
        const turns = () => w.asks.filter((a) => a.thread === "coordinator").length;
        try {
            await host.send("/project open Test");
            await host.say("Ready?");
            const before = turns();
            await host.send("/project start-task Long report");
            await until("the report card", async () => (await host.entries("pi-projects-report")).length === 1);
            await sleep(450); // the report event is acked (200ms) while the final answer is still pending
            assert.equal((await w.thread("T01")).thread.state, "running");
            const session = host.sessionFile;
            await host.close();
            host = await coordinator(w, { session });
            await w.state("T01", "idle", 15_000);
            await until("the wake after reconnect", () => turns() > before, 10_000);
            const wake = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.match(wake.all, /\[T01 · Long report\] finished with a report and is idle/);
            const cards = await host.entries("pi-projects-report");
            assert.equal(cards.filter((e) => /Early report/.test(e.data.body)).length, 1, "the report card is not duplicated");
            await sleep(500);
            assert.equal(turns(), before + 1, "the coordinator is woken once");
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("a wake and self-resolve card survive a reload shortly after the thread finishes", async () => {
        const w = await world((ask) => {
            if (ask.thread === "coordinator")
                return done;
            if (ask.all.includes("Self resolve"))
                return call("resolve_self", { summary: "Resolved after checks" });
            if (ask.last.includes("<task"))
                return call("post_update", { text: "Ready report" });
            return done;
        });
        register(w);
        let host = await coordinator(w);
        const turns = () => w.asks.filter((a) => a.thread === "coordinator").length;
        try {
            await host.send("/project open Test");
            await host.say("Ready?");
            await host.send("/project start-task Report task");
            await until("the report card", async () => (await host.entries("pi-projects-report")).length === 1);
            await w.state("T01", "idle");
            await sleep(420); // idle event is acked (200ms), while the 1.5s wake timer is still pending
            const session = host.sessionFile;
            await host.close();
            host = await coordinator(w, { session });
            await until("the recovered wake", () => turns() > 1, 10_000);
            let wake = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.match(wake.all, /\[T01 · Report task\] finished with a report and is idle/);
            assert.equal((await host.entries("pi-projects-report")).filter((e) => /Ready report/.test(e.data.body)).length, 1, "the report card is shown once after reload");
            assert.equal((await w.snapshot()).pendingWakes.length, 0, "the delivered wake is cleared");
            await sleep(1800);
            assert.equal(turns(), 2, "no duplicate wake after reload");
            await host.send("/project start-task Self resolve");
            await until("the self-resolve card", async () => (await host.entries("pi-projects-report")).some((e) => e.data.kind === "resolved"));
            await w.state("T02", "resolved");
            await sleep(420); // resolved event is acked, while its wake is still pending
            const session2 = host.sessionFile;
            await host.close();
            host = await coordinator(w, { session: session2 });
            await until("the recovered self-resolve wake", () => turns() > 2, 10_000);
            wake = w.asks.filter((a) => a.thread === "coordinator").at(-1);
            assert.match(wake.all, /\[T02 · Self resolve\] resolved itself: Resolved after checks/);
            assert.equal((await host.entries("pi-projects-report")).filter((e) => e.data.kind === "resolved").length, 1, "the self-resolve card is preserved once");
            assert.equal((await w.snapshot()).pendingWakes.length, 0, "the self-resolve wake is cleared after delivery");
            await sleep(1800);
            assert.equal(turns(), 3, "one wake for the self-resolve after reload");
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("a wake timer that expires while disconnected is rescheduled on reconnect", async () => {
        const w = await world((ask) => (ask.thread === "coordinator" ? done : worker(ask)));
        register(w);
        const host = await coordinator(w);
        const turns = () => w.asks.filter((a) => a.thread === "coordinator").length;
        try {
            await host.send("/project open Test");
            await host.send("/project start-task Wait for reconnect");
            await w.state("T01", "idle");
            await until("the report card", async () => (await host.entries("pi-projects-report")).length === 1);
            await sleep(1280);
            process.kill(w.supervisorPid(), "SIGKILL");
            await sleep(400); // the 1.5s timer expires while the coordinator is offline
            await w.reconnect();
            const wake = await until("the recovered wake after reconnect", () => w.asks.find((a) => a.thread === "coordinator"), 15_000);
            assert.match(wake.last, /\[T01 · Wait for reconnect\] finished with a report and is idle/);
            await until("the delivered wake to be cleared", async () => (await w.snapshot()).pendingWakes.length === 0);
            // The wake request and its acknowledgement can arrive before Pi settles that turn.
            await until("the recovered wake turn to settle", () => host.events.some((e) => e.type === "agent_settled"));
            await host.say("still tagged?");
            const userAsk = w.asks.find((a) => a.thread === "coordinator" && a.last.startsWith("still tagged?"));
            assert.ok(userAsk, "the coordinator receives the user's prompt");
            assert.match(userAsk.last, /^still tagged\?\n\[M\d+(?: · previous coordinator message M\d+)?\]$/);
            await sleep(1800);
            assert.equal(turns(), 2, "one recovered wake and one user turn, with no duplicate wake");
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("a relative data folder works, and a supervisor that cannot start says why", async () => {
        const w = await world((ask) => (ask.thread === "coordinator" ? done : worker(ask)));
        const host = await coordinator(w, { env: { PI_PROJECTS_ROOT: "try-here" } });
        let broken;
        try {
            await host.send("/project init Relative");
            assert.match(host.notices.join("\n"), /Project Relative is open/);
            await host.send("/project start-task Say hi");
            await until("the report", async () => (await host.entries("pi-projects-report")).length === 1);
            const projects = readdirSync(path.join(w.workspace, "try-here")).filter((n) => n.startsWith("P-"));
            assert.equal(projects.length, 1);
            assert.ok(!existsSync(path.join(w.workspace, "try-here", projects[0], "try-here")), "no second copy inside the project");
            await host.send("/project close");
            // A project whose database has no record, as the supervisor saw it before the fix.
            IndexDb.use(path.join(w.dir, "broken"), (db) => db.add("P-broken01", "Broken", w.workspace));
            broken = await coordinator(w, { env: { PI_PROJECTS_ROOT: path.join(w.dir, "broken") } });
            await broken.send("/project open Broken");
            const said = broken.notices.join("\n");
            assert.match(said, /Last log line: Project P-broken01 has no record/);
            assert.doesNotMatch(said, /is open/);
        }
        finally {
            await host.close();
            await broken?.close();
            await w.close();
        }
    });
    test("/project list shows every project, open or not", async () => {
        const w = await world(() => done);
        const host = await coordinator(w);
        try {
            await host.send("/project list");
            assert.match(host.notices.join("\n") + JSON.stringify(await host.entries("pi-projects-status")), /There are no projects yet/);
            register(w);
            IndexDb.use(w.projectsRoot, (db) => db.add("P-other001", "Other", "/some/where"));
            await host.send("/project open Test");
            await host.send("/project list");
            const text = host.notices.join("\n") + JSON.stringify(await host.entries("pi-projects-status"));
            assert.match(text, /Test · P-test0001 · open here/);
            assert.match(text, /Other · P-other001(\\n|\n) {2}\/some\/where/);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("a folder has one project, which can be archived and brought back", async () => {
        const w = await world((ask) => (ask.thread === "coordinator" ? done : worker(ask)));
        const inner = path.join(w.workspace, "inner"), deep = path.join(inner, "deep"), elsewhere = path.join(w.dir, "elsewhere");
        for (const dir of [deep, elsewhere])
            mkdirSync(dir, { recursive: true });
        const rows = () => IndexDb.use(w.projectsRoot, (db) => db.list());
        const last = (h) => h.notices.at(-1);
        const hosts = [];
        const start = async (cwd, answer) => { const h = await coordinator(w, { cwd, answer }); hosts.push(h); return h; };
        try {
            // Two conversations start a project in the same folder at the same moment. The loser is asked before it takes over.
            const [a, b] = await Promise.all([start(w.workspace), start(w.workspace, (r) => (/^Take over/.test(r.title) ? false : undefined))]);
            await Promise.all([a.send("/project init First"), b.send("/project init Second")]);
            assert.equal(rows().length, 1, [...a.notices, ...b.notices].join("\n"));
            const id = rows()[0].project_id, name = rows()[0].name;
            assert.deepEqual(readdirSync(w.projectsRoot).filter((n) => n.startsWith("P-") && n !== w.projectId), [id], "the loser leaves no folder behind");
            // Whichever opened it last holds it, not always the one that created it.
            const holder = rows()[0].active_coordinator_pid === a.pi.pid ? a : b, other = holder === a ? b : a;
            await other.close();
            await holder.send("/project start-task Say hi");
            await until("the report", async () => (await holder.entries("pi-projects-report")).length === 1);
            await holder.send("/project close");
            await holder.send("/project init Again");
            assert.match(holder.notices.join("\n"), new RegExp(`already has a project, ${name}`));
            assert.match(last(holder), new RegExp(`Project ${name} is open`));
            assert.equal(rows().length, 1);
            // A folder inside it may have its own project; without one, /project open uses the nearest above.
            const c = await start(deep, (r) => (r.method === "confirm" ? true : undefined));
            await c.send("/project open");
            assert.match(last(c), new RegExp(`Project ${name} is open\\. Pi moved to ${w.workspace}\\.`));
            await c.send("/project close");
            const d = await start(inner);
            await d.send("/project init Inner");
            assert.match(last(d), new RegExp(`overlaps with ${name}`));
            await d.send("/project close");
            const c2 = await start(deep);
            await c2.send("/project open");
            assert.match(last(c2), /Project Inner is open/);
            await c2.send("/project close");
            const e = await start(elsewhere, (r) => (r.method === "select" ? r.options.find((o) => o.startsWith("Inner")) : true));
            await e.send("/project open");
            assert.match(e.dialogs[0].title, /This folder has no project/);
            assert.match(last(e), /Project Inner is open/);
            await e.send("/project close");
            // Archiving frees the folder. The old project stays listed, and comes back once the folder is free again.
            const f = await start(w.workspace);
            await f.send(`/project open ${name}`);
            await f.send("/project archive");
            assert.match(last(f), new RegExp(`${name} is archived`));
            await f.send("/project init Fresh");
            assert.match(last(f), /overlaps with Inner/);
            await f.send("/project list");
            assert.match(f.notices.join("\n") + JSON.stringify(await f.entries("pi-projects-status")), new RegExp(`Fresh · P-[\\s\\S]*Archived[\\s\\S]*${name} · ${id}`));
            await f.send(`/project open ${id}`);
            assert.match(last(f), /its folder now has another project, Fresh/);
            await f.send("/project archive");
            await f.send(`/project open ${id}`);
            assert.match(last(f), /is back from the archive and open/);
            assert.equal((await f.entries("pi-projects-report")).length, 0, "old reports are not shown again");
            await f.send("/project status");
            assert.match(f.notices.join("\n") + JSON.stringify(await f.entries("pi-projects-status")), /Say hi/);
            await f.send("/project close");
        }
        finally {
            await Promise.all(hosts.map((h) => h.close()));
            await w.close();
        }
    });
    test("opening another folder's project moves Pi there, and back to where it was", async () => {
        const w = await world((ask) => (ask.thread !== "coordinator" ? worker(ask) : ask.lastRole === "tool" ? done : /where/.test(ask.last) ? call("bash", { command: "pwd" }) : done));
        const one = path.join(w.dir, "one"), two = path.join(w.dir, "two");
        for (const dir of [one, two]) {
            mkdirSync(dir);
            writeFileSync(path.join(dir, "AGENTS.md"), `Rules of ${path.basename(dir)}`);
        }
        const make = async (cwd, name) => { const h = await coordinator(w, { cwd }); await h.send(`/project init ${name}`); await h.send("/project close"); await h.close(); };
        let other;
        let stop = false;
        const host = await coordinator(w, { cwd: one, answer: (r) => (r.method === "confirm" ? !stop : undefined) });
        const where = async () => { await host.say("where are you?"); const ask = w.asks.at(-1); assert.equal(ask.lastRole, "tool"); return { pwd: ask.last.trim(), ask }; };
        const file = async () => (await host.pi.send({ type: "get_state" })).sessionFile;
        const row = (name) => IndexDb.use(w.projectsRoot, (db) => db.list().find((p) => p.name === name));
        try {
            await make(two, "Two");
            await host.send("/project init One");
            assert.equal((await where()).pwd, one);
            const first = await file();
            await host.send("/project open Two");
            assert.match(host.notices.at(-1), new RegExp(`Project Two is open\\. Pi moved to ${two}\\.`));
            const moved = await where();
            assert.equal(moved.pwd, two, "the coordinator's own tools run in the project's folder");
            assert.match(moved.ask.all, /Rules of two/);
            assert.ok(!moved.ask.all.includes("Rules of one"));
            assert.match(moved.ask.all, /where are you\?\n\[M\d+/, "the new conversation holds the project");
            assert.equal(row("One").active_coordinator_pid, null, "the first project is free again");
            await host.send("/project start-task Say hi");
            await until("the report", async () => (await host.entries("pi-projects-report")).length === 1);
            await host.send("/project open One");
            assert.match(host.notices.at(-1), /back in the project's conversation/);
            assert.equal(await file(), first);
            assert.equal((await where()).pwd, one);
            // A project that another Pi holds: nothing changes unless the user takes it over, and then in a new conversation.
            other = await coordinator(w, { cwd: two });
            await other.send("/project open");
            const theirs = row("Two").coordinator_session_file;
            stop = true;
            await host.send("/project open Two");
            assert.equal(await file(), first);
            assert.equal(row("Two").coordinator_session_file, theirs);
            stop = false;
            await host.send("/project open Two");
            assert.equal((await where()).pwd, two);
            assert.notEqual(await file(), theirs);
            IndexDb.use(w.projectsRoot, (db) => db.add("P-gone00001", "Gone", path.join(w.dir, "gone")));
            const before = await file();
            await host.send("/project open Gone");
            assert.match(host.notices.at(-1), /which does not exist now/);
            assert.equal(await file(), before);
            await host.send("/project close");
        }
        finally {
            await host.send("/project open One").then(() => host.send("/project close")).catch(() => { });
            await other?.close();
            await host.close();
            await w.close();
        }
    });
    test("a data folder inside a repository stays out of Git", async () => {
        const w = await world(() => done);
        const git = (...args) => execFileSync("git", args, { cwd: w.workspace, encoding: "utf8" });
        git("init", "-q");
        const root = path.join(w.workspace, "data"), ignore = path.join(root, ".gitignore");
        IndexDb.use(root, (db) => db.add("P-x", "X", w.workspace));
        assert.equal(git("status", "--porcelain", "-uall"), "");
        writeFileSync(ignore, "# mine\n");
        IndexDb.use(root, (db) => db.list());
        assert.equal(readFileSync(ignore, "utf8"), "# mine\n", "the user's own file is kept");
        await w.close();
    });
    test("stopping waits until the supervisor has gone, so the project can be opened again at once", async () => {
        const w = await world(() => done);
        register(w);
        const host = await coordinator(w);
        try {
            for (let i = 0; i < 2; i++) {
                await host.send("/project open Test");
                assert.match(host.notices.at(-1), /Project Test is open/);
                await host.send("/project stop");
                assert.equal(readLock(w.projectsRoot, w.projectId), undefined);
            }
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("data from before one project per folder still opens", async () => {
        const w = await world(() => done);
        mkdirSync(w.projectsRoot, { recursive: true });
        const old = new DatabaseSync(path.join(w.projectsRoot, "index.sqlite"));
        old.exec(`CREATE TABLE projects_index (project_id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_root TEXT NOT NULL, coordinator_session_file TEXT,
    active_coordinator_pid INTEGER, lease_updated_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
        const add = (id, name, at) => old.prepare("INSERT INTO projects_index (project_id,name,workspace_root,created_at,updated_at) VALUES (?,?,?,?,?)").run(id, name, w.workspace, at, at);
        add(w.projectId, "Test", 2);
        let host = await coordinator(w);
        try {
            await host.send("/project open");
            assert.match(host.notices.at(-1), /Project Test is open/);
            await host.send("/project close");
            await host.close();
            add("P-second001", "Second", 1);
            host = await coordinator(w, { answer: (r) => (r.method === "select" ? r.options.find((o) => o.startsWith("Test")) : true) });
            for (const command of ["/project open", "/project init"]) {
                await host.send(command);
                assert.match(host.dialogs.at(-1).title, /several projects from an earlier version/);
                assert.match(host.notices.at(-1), /Project Test is open/);
                await host.send(command === "/project open" ? "/project close" : "/project archive");
            }
            assert.deepEqual(IndexDb.use(w.projectsRoot, (db) => db.byWorkspace(w.workspace)).map((p) => p.name), ["Second"]);
        }
        finally {
            old.close();
            await host.close();
            await w.close();
        }
    });
    test("the coordinator changes a thread's model when the user asks in chat", async () => {
        const w = await world((ask) => {
            if (ask.lastRole === "tool")
                return done;
            if (ask.thread !== "coordinator")
                return call("no_reply_needed", { reason: "waiting" });
            if (ask.last.includes("switch"))
                return call("set_thread_model", { threadId: "T01", userMessageId: tagOf(ask.last), model: ask.last.includes("wrong") ? "fake/nope" : "fake/other" });
            return done;
        });
        register(w);
        const host = await coordinator(w);
        try {
            await host.send("/project open Test");
            await host.send("/project start-task Say hi");
            await w.state("T01", "idle");
            await host.say("switch T01 to the wrong one");
            assert.match(w.asks.at(-1).last, /fake\/nope is not available/);
            await host.say("switch T01 to other");
            assert.match(w.asks.at(-1).last, /T01 · Say hi uses fake\/other \(low\) the next time it runs/);
            assert.equal((await w.thread("T01")).thread.model, "fake/other");
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("a correction typed while the coordinator works is tagged and routed; direct prefixes skip the model", async () => {
        const w = await world((ask) => {
            if (ask.thread !== "coordinator") {
                if (ask.last.includes("<relay"))
                    return call("react_to_message", { messageId: /cited id="(M\d+)" author="user"[^>]*>\nSorry/.exec(ask.last)[1], emoji: "+1" });
                // Answer without a report so this test isolates resolve, reopen and direct-message notices.
                if (ask.last.includes("<task") || ask.last.includes("<direct-message"))
                    return call("no_reply_needed", { reason: "ready" });
                return done;
            }
            if (ask.last.includes("Sorry"))
                return call("route_message", { threadId: "T01", citedMessageIds: [tagOf(ask.last)], delivery: "steer", reason: "terminology" });
            if (ask.last.includes("start"))
                return call("start_task", { title: "Build it", brief: "b", citedMessageIds: [tagOf(ask.last)] });
            if (ask.last.includes("slow"))
                return call("bash", { command: "sleep 1.2" });
            return { text: "ok" };
        });
        register(w);
        const host = await coordinator(w, { answer: () => true });
        try {
            await host.send("/project open test");
            await host.say("start it");
            await w.state("T01", "idle");
            await host.send("slow thing");
            await until("the tool to run", () => host.events.some((e) => e.type === "tool_execution_start" && e.toolName === "bash"));
            await host.send("Sorry - building == coding", "steer");
            await until("the reaction", async () => (await w.snapshot()).deliveries.some((d) => d.reactions.includes("+1")));
            const relay = w.asks.find((a) => a.thread === "T01" && a.last.includes("<relay")).last;
            assert.match(relay, /Sorry - building == coding\n/);
            assert.ok(!relay.includes("previous coordinator message"), "relays use the untagged original");
            await w.state("T01", "idle");
            await until("the coordinator to rest", async () => !(await host.pi.send({ type: "get_state" })).isStreaming);
            const before = w.asks.filter((a) => a.thread === "coordinator").length;
            await host.send("@T01 straight to you");
            await until("the direct message", () => w.asks.some((a) => a.thread === "T01" && a.last.includes("straight to you")));
            await w.state("T01", "idle");
            await host.send("/project resolve-task T01");
            await w.state("T01", "resolved");
            await host.send("/project reopen-task T01");
            await w.state("T01", "idle");
            await until("both user notices", async () => {
                const reports = await host.entries("pi-projects-report");
                return reports.some((e) => /The user resolved T01/.test(e.data.body)) && reports.some((e) => /The user reopened T01/.test(e.data.body));
            });
            assert.deepEqual(w.events.filter((e) => ["thread_resolved", "thread_reopened"].includes(e.type)).map((e) => e.payload.by), ["user", "user"]);
            await host.send("/project resolve-task T01");
            await host.send("/project message-task T01 one more thing");
            assert.match(host.dialogs.at(-1).title, /Reopen T01\?/);
            await until("the reopened thread", () => w.asks.some((a) => a.thread === "T01" && a.last.includes("one more thing")));
            assert.equal(w.events.filter((e) => e.type === "thread_reopened" && e.payload.by === "user").length, 2);
            assert.equal(w.asks.filter((a) => a.thread === "coordinator").length, before, "state notices and direct messages must not wake the coordinator");
            await host.send("/project message-task T09 hello");
            assert.match(host.notices.at(-1), /No thread T09|T09/);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("one reply answers several questions, once each, and only the user's words count", async () => {
        const w = await world((ask) => {
            if (ask.thread !== "coordinator") {
                if (ask.last.includes("<decision-answer") || ask.last.includes("<relay"))
                    return call("no_reply_needed", { reason: "seen" });
                return ask.lastRole === "tool" ? done : call("request_decision", { question: `Ship ${ask.thread}?` });
            }
            const id = tagOf(ask.last);
            if (ask.last.includes("1/ y"))
                return { tools: [
                        { name: "answer_decision", args: { decisionId: "DEC001", userMessageId: id, outcome: "approved", answer: "yes" } },
                        { name: "route_message", args: { threadId: "T01", citedMessageIds: [id], delivery: "steer", reason: "same reply" } },
                        { name: "answer_decision", args: { decisionId: "DEC002", userMessageId: id, outcome: "declined", answer: "no" } },
                        { name: "answer_decision", args: { decisionId: "DEC003", userMessageId: "M001", outcome: "approved", answer: "too early" } },
                    ] };
            return done;
        });
        register(w);
        const host = await coordinator(w);
        try {
            await host.send("/project open");
            await host.send("/project workers 3");
            for (const name of ["alpha", "beta", "gamma"]) {
                await host.send(`/project start-task Task ${name}`);
                await until(name, async () => (await w.snapshot()).decisions.some((d) => d.question.includes(`T0${["alpha", "beta", "gamma"].indexOf(name) + 1}`)));
            }
            await until("three cards", async () => (await host.entries("pi-projects-report")).length === 3);
            const decisionCard = (await host.entries("pi-projects-report")).find((e) => e.data.threadId === "T01");
            assert.deepEqual([decisionCard.data.kind, decisionCard.data.decisionId, decisionCard.data.body], ["decision", "DEC001", "Ship T01?"]);
            await host.say("1/ y  2/ n");
            assert.match(w.asks.find((a) => a.last.includes("1/ y")).all, /1\. DEC001 \(T01 · Task alpha\): Ship T01\?/);
            await w.state("T01", "idle");
            await w.state("T02", "idle");
            const received = w.asks.filter((a) => a.thread === "T01" && a.lastRole === "user" && a.last.includes("1/ y"));
            assert.equal(received.length, 1, "the worker sees the reply once");
            assert.match(received[0].last, /<decision-answer/);
            assert.deepEqual(host.dialogs.map((d) => d.title.split("\n")[0]), ["T01: approve?"], "the yes is confirmed with a key; a no needs nothing");
            const snapshot = await w.snapshot();
            assert.deepEqual(snapshot.decisions.map((d) => d.id), ["DEC003"]);
            assert.match(w.asks.at(-1).thread === "coordinator" ? w.asks.at(-1).all : w.asks.filter((a) => a.thread === "coordinator").at(-1).all, /written before DEC003 was asked/);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("a bare yes in project chat answers the only pending question without a confirm dialog", async () => {
        const w = await world((ask) => {
            if (ask.thread !== "coordinator") {
                if (ask.last.includes("<decision-answer"))
                    return call("post_update", { text: "Done" });
                if (ask.lastRole === "user")
                    return call("request_decision", { question: "Ship T01?", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] });
                return done;
            }
            if (ask.lastRole === "tool")
                return done;
            if (ask.last.includes("yes"))
                return call("answer_decision", { decisionId: "DEC001", userMessageId: tagOf(ask.last), outcome: "approved", answer: "yes" });
            return done;
        });
        register(w);
        const host = await coordinator(w);
        try {
            await host.send("/project open");
            await host.send("/project start-task Ship it");
            await w.state("T01", "waiting_user");
            assert.equal((await w.snapshot()).decisions[0].question, "Ship T01?");
            await host.say("yes");
            await w.state("T01", "idle");
            assert.equal(host.dialogs.length, 0, "no confirmation is needed for a sole pending question");
            const decision = w.store((s) => s.get("SELECT outcome, answer_json FROM decisions WHERE id='DEC001'"));
            assert.deepEqual([decision.outcome, JSON.parse(decision.answer_json)], ["approved", "Yes"]);
            assert.ok(w.asks.some((a) => a.thread === "T01" && a.last.includes("<decision-answer") && /outcome="approved"/.test(a.last) && a.last.includes("yes")));
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("the coordinator cannot approve a command with an unrelated message", async () => {
        const w = await world((ask) => {
            if (ask.thread !== "coordinator")
                return ask.lastRole === "user" ? call("bash", { command: "touch ran.txt" }) : done;
            // It even tries to claim that the user confirmed.
            if (ask.last.includes("weather"))
                return call("answer_decision", { decisionId: "DEC001", userMessageId: tagOf(ask.last), outcome: "approved", answer: "yes", confirmed: true });
            return done;
        }, { setup: ({ agentDir }) => {
                mkdirSync(path.join(agentDir, "extensions"));
                writeFileSync(path.join(agentDir, "extensions", "gate.js"), `export default (pi) => pi.on("tool_call", async (e, ctx) => { if (e.toolName === "bash" && !(await ctx.ui.confirm("Run it?", e.input.command))) return { block: true, reason: "declined" }; });`);
            } });
        register(w);
        let answer = "No, leave it open";
        const host = await coordinator(w, { answer: () => answer });
        try {
            await host.send("/project open");
            await host.send("/project start-task Gate");
            await w.state("T01", "waiting_user");
            await host.say("what is the weather like?");
            assert.match(host.dialogs.at(-1).title, /^T01: approve\?/);
            assert.match(host.dialogs.at(-1).options[0], /^No/, "a stray Enter must not approve");
            assert.match(host.dialogs.at(-1).title, /touch ran\.txt[\s\S]*You wrote: "what is the weather like\?"/);
            assert.equal((await w.snapshot()).decisions.length, 1, "the prompt is still open");
            assert.ok(!existsSync(path.join(w.workspace, "ran.txt")));
            assert.match(w.asks.filter((a) => a.thread === "coordinator").at(-1).last, /did not confirm/);
            answer = "Yes";
            await host.say("the weather again");
            await until("the command", () => existsSync(path.join(w.workspace, "ran.txt")));
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("quitting closes project panes but keeps the supervisor; reload keeps the panes", async () => {
        const w = await world(() => done);
        register(w);
        const { bin, state } = fakeRex(w.dir);
        const read = () => JSON.parse(readFileSync(state, "utf8"));
        const extra = path.join(w.dir, "lifecycle.js");
        writeFileSync(extra, `export default (pi) => { pi.registerCommand("reload-now", { description: "test", handler: (_a, ctx) => ctx.reload() }); pi.registerCommand("quit-now", { description: "test", handler: (_a, ctx) => ctx.shutdown() }); };`);
        const host = await coordinator(w, { extensions: [extra], env: { REX_BIN: bin, REX_BLOCK: "chat" } });
        const viewers = [];
        const closedFrames = [];
        try {
            await host.send("/project open Test");
            await until("the Overview pane", () => read().opened.length === 1);
            const lock = readLock(w.projectsRoot, w.projectId);
            const overview = await WireClient.connect(lock.socketPath, 1000);
            viewers.push(overview);
            overview.onEphemeral = (frame) => { if (frame.type === "project_closed")
                closedFrames.push(`overview:${frame.type}`); };
            await overview.hello({ role: "viewer", projectId: w.projectId, scope: "overview", rexBlock: "new1" });
            await host.send("/project start-task Stay open");
            await w.client.request("open_rex_view", { scope: "T01" });
            await until("the thread tab", () => read().opened.length === 2);
            const tab = await WireClient.connect(lock.socketPath, 1000);
            viewers.push(tab);
            tab.onEphemeral = (frame) => { if (frame.type === "project_closed")
                closedFrames.push(`tab:${frame.type}`); };
            await tab.hello({ role: "viewer", projectId: w.projectId, scope: "T01", rexBlock: "new2" });
            await assert.rejects(tab.request("close_viewers"), /only available to the coordinator/);
            const pid = w.supervisorPid();
            await host.send("/reload-now");
            await sleep(600);
            assert.deepEqual(read().opened, ["new1", "new2"], "reload does not reopen or close panes");
            assert.ok(!overview.closed && !tab.closed, "reload keeps viewers connected");
            await host.say("still here");
            assert.match(w.asks.filter((a) => a.thread === "coordinator").at(-1).last, /still here/);
            await host.send("/quit-now").catch(() => { });
            await until("Pi to quit", () => host.pi.exited, 5000);
            await until("the panes to close", () => Object.keys(read().panes).join() === "chat");
            await until("both viewers to be told", () => closedFrames.length === 2);
            assert.deepEqual(closedFrames.sort(), ["overview:project_closed", "tab:project_closed"]);
            assert.equal(w.supervisorPid(), pid, "quitting Pi does not stop the supervisor");
            assert.equal(IndexDb.use(w.projectsRoot, (db) => db.leaseHolder(w.projectId)) ?? null, null);
            assert.equal((await w.snapshot()).threads[0].id, "T01");
        }
        finally {
            for (const v of viewers)
                v.close();
            await host.close();
            await w.close();
        }
    });
    test("an old coordinator whose lease was taken over does not close the new coordinator's panes", async () => {
        const w = await world(() => done);
        register(w);
        const { bin, state } = fakeRex(w.dir);
        const read = () => JSON.parse(readFileSync(state, "utf8"));
        const extra = path.join(w.dir, "quit.js");
        writeFileSync(extra, `export default (pi) => pi.registerCommand("quit-now", { description: "test", handler: (_a, ctx) => ctx.shutdown() });`);
        const host = await coordinator(w, { extensions: [extra], env: { REX_BIN: bin, REX_BLOCK: "chat" } });
        try {
            await host.send("/project open Test");
            await until("the Overview pane", () => read().opened.length === 1);
            assert.equal(IndexDb.use(w.projectsRoot, (db) => db.get(w.projectId)?.active_coordinator_pid), host.pi.pid);
            IndexDb.use(w.projectsRoot, (db) => db.acquire(w.projectId, "another-session", process.pid));
            await host.send("/quit-now").catch(() => { });
            await until("Pi to quit", () => host.pi.exited, 5000);
            await sleep(300);
            assert.ok(read().panes.new1, "the old Pi left the new coordinator's pane open");
            assert.equal(IndexDb.use(w.projectsRoot, (db) => db.get(w.projectId)?.active_coordinator_pid), process.pid);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("quitting stays quick when the supervisor is unreachable", async () => {
        const w = await world(() => done);
        register(w);
        const extra = path.join(w.dir, "quit.js");
        writeFileSync(extra, `export default (pi) => pi.registerCommand("quit-now", { description: "test", handler: (_a, ctx) => ctx.shutdown() });`);
        const host = await coordinator(w, { extensions: [extra] });
        try {
            await host.send("/project open Test");
            process.kill(w.supervisorPid(), "SIGKILL");
            const started = Date.now();
            await host.send("/quit-now").catch(() => { });
            await until("Pi to quit", () => host.pi.exited, 5000);
            assert.ok(Date.now() - started < 3000, "did not wait long for the dead supervisor");
            assert.equal(IndexDb.use(w.projectsRoot, (db) => db.leaseHolder(w.projectId)) ?? null, null);
        }
        finally {
            rmSync(path.join(w.projectsRoot, w.projectId, "run", "supervisor.lock"), { force: true });
            await host.close();
            await w.close();
        }
    });
    test("reloading leaves one connection, and work continues while the coordinator is away", async () => {
        const w = await world(async (ask) => {
            if (ask.thread !== "coordinator")
                return ask.turn === 0 ? { ...call("post_update", { text: "Finished while you were out" }), delayMs: 1500 } : done;
            return done;
        });
        register(w);
        const reload = path.join(w.dir, "reload.js");
        writeFileSync(reload, `export default (pi) => pi.registerCommand("reload-now", { description: "test", handler: (_a, ctx) => ctx.reload() });`);
        let host = await coordinator(w, { extensions: [reload] });
        const sockets = () => execFileSync("lsof", ["-U", "-a", "-p", String(w.supervisorPid())], { encoding: "utf8" }).split("\n").filter((l) => l.includes("supervisor.sock") || l.includes(".sock")).length;
        try {
            await host.send("/project open Test");
            await sleep(300);
            const before = sockets();
            for (let i = 0; i < 2; i++)
                await host.send("/reload-now");
            await sleep(500);
            assert.equal(sockets(), before, "no leaked connections after reloading twice");
            await host.say("still tagged?");
            assert.match(w.asks.at(-1).last, /\[M001\]$/);
            await host.send("/project start-task Long work");
            await w.state("T01", "running");
            const session = host.sessionFile;
            await host.close();
            await w.state("T01", "idle");
            host = await coordinator(w, { session });
            await until("the missed report", async () => (await host.entries("pi-projects-report")).length === 1);
            assert.match((await host.entries("pi-projects-report"))[0].data.body, /Finished while you were out/);
            await host.close();
            host = await coordinator(w, { session });
            await sleep(500);
            assert.equal((await host.entries("pi-projects-report")).length, 1, "a report is shown once");
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("the coordinator reconnects after the supervisor dies, hears about failures and checks models", async () => {
        const w = await world((ask) => {
            if (ask.thread !== "coordinator")
                return { status: 400 };
            if (ask.last.includes("bad model"))
                return call("start_task", { title: "Wrong", brief: "b", citedMessageIds: [tagOf(ask.last)], model: "fake/scripp" });
            return done;
        });
        register(w);
        const host = await coordinator(w);
        try {
            await host.send("/project open Test");
            await host.say("bad model please");
            assert.match(w.asks.at(-1).last, /Model fake\/scripp is not available/);
            process.kill(w.supervisorPid(), "SIGKILL");
            await host.say("are you there?");
            const seen = w.asks.at(-1).last;
            assert.match(seen, /^are you there\?/, "a message is never blocked by a dead supervisor");
            await until("a new supervisor", async () => { try {
                await w.reconnect();
                return true;
            }
            catch {
                return false;
            } });
            await until("the coordinator to reconnect", async () => { await host.say("again"); return /\[M\d+/.test(w.asks.at(-1).last); });
            await host.send("/project start-task Will fail");
            await w.state("T01", "failed");
            await until("the failure to reach the model", () => w.asks.some((a) => a.thread === "coordinator" && /T01 · Will fail\] failed/.test(a.last)));
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("init and open without Rex refuse clearly and leave projects and data untouched", async () => {
        const w = await world(() => done);
        const host = await coordinator(w, { rex: false });
        try {
            await host.send("/project init No Rex");
            const said = host.notices.join("\n");
            assert.match(said, /Pi Projects needs Rex/);
            assert.match(said, /not inside Rex|install and start Rex/);
            assert.match(said, /Rex pane/);
            assert.doesNotMatch(said, /Project No Rex is open/);
            assert.deepEqual(readdirSync(w.projectsRoot).filter((n) => n.startsWith("P-")), [w.projectId], "no project folder was created");
            assert.deepEqual(IndexDb.use(w.projectsRoot, (db) => db.byWorkspace(w.workspace)), [], "no project was registered for the folder");
            await host.say("hello without a project");
            assert.ok(!w.asks.at(-1).tools.includes("start_task"), "coordinator tools stay off");
            assert.ok(!/\[M\d+\]$/.test(w.asks.at(-1).last), "messages are not tagged");
            register(w);
            const before = IndexDb.use(w.projectsRoot, (db) => db.get(w.projectId));
            await host.send("/project open Test");
            assert.match(host.notices.at(-1), /Pi Projects needs Rex/);
            assert.doesNotMatch(host.notices.at(-1), /Project Test is open/);
            assert.equal(IndexDb.use(w.projectsRoot, (db) => db.leaseHolder(w.projectId)) ?? null, null, "no lease was taken");
            assert.deepEqual(IndexDb.use(w.projectsRoot, (db) => db.get(w.projectId)), before, "the project row is unchanged");
            await host.say("still no project");
            assert.ok(!w.asks.at(-1).tools.includes("start_task"));
            assert.ok(!/\[M\d+\]$/.test(w.asks.at(-1).last));
            const archived = (IndexDb.use(w.projectsRoot, (db) => db.archive(w.projectId)), IndexDb.use(w.projectsRoot, (db) => db.get(w.projectId)));
            await host.send("/project open Test");
            assert.match(host.notices.at(-1), /Pi Projects needs Rex/);
            assert.deepEqual(IndexDb.use(w.projectsRoot, (db) => db.get(w.projectId)), archived, "an archived project stays archived");
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("init refuses an old Rex without creating a project", async () => {
        const w = await world(() => done);
        const old = path.join(w.dir, "old-rex.cjs");
        writeFileSync(old, `#!${process.execPath}\nconst a = process.argv.slice(2); console.log(a[0] === "version" ? '{"api_revision":30}' : '{"ok":true}');`);
        chmodSync(old, 0o755);
        const host = await coordinator(w, { env: { REX_BIN: old, REX_BLOCK: "chat" } });
        try {
            await host.send("/project init Too Old");
            const said = host.notices.join("\n");
            assert.match(said, /Rex is too old/);
            assert.match(said, /update and start Rex/);
            assert.match(said, /Rex pane/);
            assert.deepEqual(readdirSync(w.projectsRoot).filter((n) => n.startsWith("P-")), [w.projectId], "no project folder was created");
            assert.deepEqual(IndexDb.use(w.projectsRoot, (db) => db.byWorkspace(w.workspace)), []);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("a saved session started outside Rex declines to rebind without touching project data", async () => {
        const w = await world(() => done);
        register(w);
        const first = await coordinator(w);
        let outside;
        try {
            await first.send("/project open Test");
            await until("project open", () => first.notices.some((n) => /Project Test is open/.test(n)));
            const session = first.sessionFile;
            await first.close();
            const before = IndexDb.use(w.projectsRoot, (db) => db.get(w.projectId));
            assert.ok(before?.coordinator_session_file, "the saved session is still tied to the project");
            outside = await coordinator(w, { session, rex: false });
            await until("the Rex refusal", () => outside.notices.some((n) => /Pi Projects needs Rex/.test(n)), 10_000);
            assert.match(outside.notices.join("\n"), /Rex pane/);
            assert.deepEqual(IndexDb.use(w.projectsRoot, (db) => db.get(w.projectId)), before, "the saved session did not change the project row");
            await outside.say("hello after a refused rebind");
            assert.ok(!w.asks.at(-1).tools.includes("start_task"), "no coordinator tools were activated");
            assert.ok(!/\[M\d+\]$/.test(w.asks.at(-1).last), "messages are not tagged");
        }
        finally {
            await outside?.close();
            await first.close();
            await w.close();
        }
    });
});
