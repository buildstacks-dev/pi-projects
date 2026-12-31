import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { projectPaths } from "../config/paths.js";
import { readLock } from "../protocol/launch.js";
import { OverviewApp } from "../viewer/overview-app.js";
import { alive, coordinator, register, sleep, until, updatePlugin, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
/** A turn that lasts until the test creates the file "go" in the project folder. */
const WAIT = "while [ ! -f go ]; do sleep 0.05; done; echo went";
let late = false;
const respond = (ask) => {
    if (ask.thread === "coordinator")
        return done;
    if (ask.lastRole === "tool")
        return ask.last.includes("went") ? call("post_update", { text: `Long turn done in ${ask.thread}` }) : done;
    if (ask.last.includes("Long"))
        return call("bash", { command: WAIT });
    if (ask.last.includes("Serve"))
        return call("start_job", { command: "sleep 60", description: "Server" });
    if (ask.last.includes("Short job"))
        return call("start_job", { command: WAIT, description: "Short" });
    if (ask.last.includes("Stubborn job"))
        return call("start_job", { command: "trap 'touch ending; sleep 1; exit' TERM; while :; do sleep 0.05; done", description: "Stubborn" });
    if (ask.last.includes("Late job"))
        return until("the stop", () => late).then(() => call("start_job", { command: "sleep 60", description: "Late" }));
    if (ask.last.includes("Question"))
        return call("request_decision", { question: "Which color?" });
    return call("post_update", { text: `Report from ${ask.thread}` });
};
const go = (w) => writeFileSync(path.join(w.workspace, "go"), "");
const log = (w) => readFileSync(projectPaths(w.projectsRoot, w.projectId).log, "utf8");
const starts = (w) => log(w).match(/supervisor \S+ started/g)?.length ?? 0;
const gone = (pid) => until("the old supervisor to exit", () => !alive(pid));
/** The supervisor that took over. */
const next = (w, old) => until("the next supervisor", () => { const pid = w.supervisorPid(); return pid !== old && alive(pid) ? pid : 0; });
const pending = (w) => until("the pending restart", async () => (await w.snapshot()).restart);
const working = (w, count = 1) => until("the long turn", () => w.asks.filter((a) => a.last.includes("Long")).length >= count);
const state = (w, id) => w.store((s) => s.threadRow(id).state);
/** Watches the ledger without connecting, for when nobody is connected. */
const rests = (w, id, wanted) => until(`${id} to be ${wanted}`, () => state(w, id) === wanted);
const interrupted = (w) => w.store((s) => s.get("SELECT COUNT(*) AS n FROM runs WHERE status IN ('interrupted','aborted')").n);
async function withWorld(options, run) {
    const w = await world(respond, { plugin: true, ...options });
    try {
        await run(w);
    }
    finally {
        go(w);
        await w.close();
    }
}
describe("updates", { concurrency: 4 }, () => {
    test("changed code with the same version restarts the supervisor and keeps jobs; a touched file or an old Pi does not", () => withWorld({}, async (w) => {
        const id = await w.start("Serve");
        await w.state(id, "idle");
        const old = w.supervisorPid(), job = w.store((s) => s.get("SELECT pid FROM jobs").pid);
        const file = path.join(w.plugin, "dist/src/protocol/palette.js"), before = readFileSync(file);
        utimesSync(file, new Date(), new Date());
        for (const said of [{ version: "0.0.1", installed: "0.0.1" }, { installed: "9.9.9" }])
            await w.reconnect(said);
        await sleep(1200);
        assert.equal(w.supervisorPid(), old);
        assert.equal((await w.snapshot()).restart, null);
        updatePlugin(w);
        const pid = await next(w, old);
        await gone(old);
        assert.ok(alive(job), "the job keeps running");
        // The old Pi comes back again and again, and the new supervisor stays.
        for (let i = 0; i < 3; i++) {
            await w.reconnect({ version: "0.0.1", installed: "0.0.1" });
            await sleep(400);
        }
        assert.equal(w.supervisorPid(), pid);
        assert.equal(starts(w), 2);
        assert.equal((await w.snapshot()).jobs.length, 1);
        await w.client.request("stop_job", { jobId: "J001" });
        await until("the job to stop", () => !alive(job));
        // An update that is taken back before the restart needs none.
        const long = await w.start("Long");
        await working(w);
        const now = readFileSync(file);
        writeFileSync(file, Buffer.concat([before, Buffer.from("\n// other")]));
        await pending(w);
        writeFileSync(file, now);
        await until("the restart to be dropped", async () => !(await w.snapshot()).restart);
        go(w);
        await w.state(long, "idle");
        await sleep(600);
        assert.equal(w.supervisorPid(), pid);
    }));
    test("a running turn finishes, and queued messages and threads run after the restart", () => withWorld({}, async (w) => {
        await w.client.request("set_project", { maxConcurrentWorkers: 4 });
        const long = await w.start("Long");
        await working(w);
        const old = w.supervisorPid();
        updatePlugin(w);
        const second = await w.start("Second");
        await w.client.request("reply_thread", { threadId: long, text: "One more thing" });
        assert.deepEqual((await pending(w)).holding, [long]);
        await sleep(1000);
        assert.equal(w.supervisorPid(), old, "it waits for the turn");
        assert.deepEqual([state(w, long), state(w, second)], ["running", "queued"]);
        assert.ok(!w.asks.some((a) => a.thread === second || a.all.includes("One more thing")), "nothing new starts");
        go(w);
        await next(w, old);
        await gone(old);
        await w.reconnect();
        await w.state(second, "idle");
        await until("the held message", () => w.asks.some((a) => a.thread === long && a.last.includes("One more thing")));
        await w.state(long, "idle");
        assert.equal(interrupted(w), 0);
        assert.equal(w.asks.filter((a) => a.lastRole === "user" && a.last.includes("One more thing")).length, 1);
        assert.equal(starts(w), 2);
    }));
    test("queued work brings up the new supervisor when no Pi is connected, and an idle project just ends", () => withWorld({}, async (w) => {
        const long = await w.start("Long");
        await working(w);
        const second = await w.start("Second", { dependsOn: [] });
        const old = w.supervisorPid();
        updatePlugin(w);
        await pending(w);
        await w.client.request("reply_thread", { threadId: long, text: "Then this" });
        w.client.close();
        go(w);
        const pid = await next(w, old);
        await rests(w, second, "idle");
        await rests(w, long, "idle");
        assert.equal(interrupted(w), 0);
        await sleep(1000);
        assert.deepEqual([w.supervisorPid(), starts(w)], [pid, 2], "it restarts once");
        // Nothing is left to do, so the next update needs no successor.
        updatePlugin(w);
        await gone(pid);
        await sleep(1000);
        assert.equal(readLock(w.projectsRoot, w.projectId), undefined);
        assert.equal(starts(w), 2);
    }));
    test("a turn that waits for permission holds the restart until the user answers or interrupts it", () => withWorld({
        setup: ({ agentDir }) => {
            mkdirSync(path.join(agentDir, "extensions"));
            writeFileSync(path.join(agentDir, "extensions", "gate.js"), `export default (pi) => pi.on("tool_call", async (e, ctx) => {
    if (e.toolName === "bash" && !(await ctx.ui.confirm("Run it?", e.input.command))) return { block: true, reason: "no" };
  });`);
        },
    }, async (w) => {
        register(w);
        let agree = false;
        const host = await coordinator(w, { answer: (r) => (/Restart now/.test(r.title) ? agree : undefined) });
        try {
            await host.send("/project open Test");
            await host.send("/project start-task Long");
            await until("the permission question", () => state(w, "T01") === "waiting_user");
            const old = w.supervisorPid();
            updatePlugin(w);
            await until("the notice", () => host.notices.some((n) => /restarts when these turns have ended: T01 \(needs the user\)[\s\S]*\/project restart/.test(n)));
            await host.send("/project start-task Short");
            await host.send("/project status");
            assert.match(host.notices.at(-1), /Update: .*T01/);
            await sleep(800);
            await host.send("/project restart");
            assert.match(host.dialogs.at(-1).message, /Interrupts T01 · Long/);
            assert.deepEqual([w.supervisorPid(), state(w, "T01"), state(w, "T02")], [old, "waiting_user", "queued"], "a no changes nothing");
            agree = true;
            await host.send("/project restart");
            await next(w, old);
            await rests(w, "T02", "idle");
            assert.equal(state(w, "T01"), "interrupted");
            await until("the report from after the restart", async () => (await host.entries("pi-projects-report")).some((e) => e.data.threadId === "T02"));
            assert.equal((await host.entries("pi-projects-report")).filter((e) => e.data.kind === "interrupted").length, 1);
        }
        finally {
            await host.close();
        }
    }));
    test("an update that does not start is reported, keeps queued work, and is replaced by one that does", () => withWorld({}, async (w) => {
        const old = w.supervisorPid();
        const file = path.join(w.plugin, "dist/src/supervisor/router.js"), good = readFileSync(file, "utf8");
        writeFileSync(file, `${good}\nthis is not JavaScript`);
        await pending(w);
        const id = await w.start("Kept");
        const { problem } = await until("the problem", async () => { const { restart } = await w.snapshot(); return restart?.problem ? restart : undefined; });
        assert.match(problem, /The updated plugin does not start: SyntaxError/);
        assert.deepEqual([w.supervisorPid(), state(w, id)], [old, "queued"]);
        // This one loads, but cannot run.
        writeFileSync(file, `${good}\n// fixed`);
        const daemon = path.join(w.plugin, "dist/src/supervisor/daemon.js"), runs = readFileSync(daemon, "utf8");
        writeFileSync(daemon, runs.replace("async start() {", "async start() { throw new Error('no luck today');"));
        assert.notEqual(readFileSync(daemon, "utf8"), runs);
        await until("the clear message", () => /The updated supervisor did not start \(no luck today\)\. Queued work is kept/.test(log(w)), 30_000);
        assert.equal(state(w, id), "queued");
        writeFileSync(daemon, runs);
        await w.reconnect();
        await w.state(id, "idle");
    }));
    test("many supervisors started at once leave one, also after a crash", () => withWorld({}, async (w) => {
        const crashed = w.supervisorPid();
        process.kill(crashed, "SIGKILL");
        await gone(crashed);
        assert.equal(readLock(w.projectsRoot, w.projectId)?.pid, crashed, "a stale lock is left");
        const script = path.join(w.plugin, "dist/bin/pi-project-supervisor.js");
        const children = Array.from({ length: 8 }, () => spawn(process.execPath, [script, "--project", w.projectId, "--projects-root", w.projectsRoot, "--agent-dir", w.agentDir], { stdio: "ignore", env: { ...process.env, ...w.launch.env, PI_BIN: w.launch.piBin, PI_HOST_NODE_MODULES: w.launch.hostModules } }));
        await until("all but one to give up", () => children.filter((c) => c.exitCode === null).length === 1);
        await sleep(500);
        const left = children.filter((c) => c.exitCode === null);
        assert.equal(left.length, 1);
        assert.equal(w.supervisorPid(), left[0].pid);
        await w.reconnect();
        assert.equal((await w.snapshot()).project.name, "Test");
    }));
    test("a job that ends just before the restart is still reported to its thread", () => withWorld({ timings: { jobBatchMs: 4500 } }, async (w) => {
        const id = await w.start("Short job");
        await w.state(id, "idle");
        const old = w.supervisorPid();
        w.client.close();
        go(w);
        await until("the job to end", () => w.store((s) => s.get("SELECT status FROM jobs").status) === "exited");
        updatePlugin(w);
        await gone(old);
        await until("the thread to hear of it", () => w.asks.some((a) => a.thread === id && a.last.includes("<job-finished")));
        assert.notEqual(w.supervisorPid(), old);
    }));
    test("a message that arrives while a held turn is still starting waits for the new supervisor", () => withWorld({
        setup: ({ agentDir }) => {
            mkdirSync(path.join(agentDir, "extensions"));
            writeFileSync(path.join(agentDir, "extensions", "gate.js"), `export default (pi) => pi.on("session_start", async (_, ctx) => { if (process.env.PI_PROJECT_ROLE === "worker") await ctx.ui.confirm("Allow access?", "startup"); });`);
        },
    }, async (w) => {
        const id = await w.start("First");
        await w.state(id, "waiting_user");
        const old = w.supervisorPid();
        updatePlugin(w);
        await pending(w);
        await w.client.request("reply_thread", { threadId: id, text: "Later correction" });
        const yes = async (decisionId) => w.client.request("answer_decision", { decisionId, userMessageId: await w.ask("yes"), outcome: "approved", answer: "yes", confirmed: true });
        await yes("DEC001");
        await next(w, old);
        assert.ok(w.asks.some((a) => a.thread === id && a.last.includes("Brief for First")), "the turn that was starting got its task");
        assert.ok(!w.asks.some((a) => a.all.includes("Later correction")));
        await w.reconnect();
        await until("the second start", async () => (await w.snapshot()).decisions.length === 1);
        await yes("DEC002");
        await until("the correction", () => w.asks.some((a) => a.thread === id && a.last.includes("Later correction")));
        assert.equal(interrupted(w), 0);
    }));
    test("a request sent while the supervisor is ending is carried out once by the next one", () => withWorld({
        setup: ({ agentDir }) => {
            mkdirSync(path.join(agentDir, "extensions"));
            writeFileSync(path.join(agentDir, "extensions", "slow.js"), `export default () => { if (process.env.PI_PROJECT_ROLE === "worker") process.prependListener("SIGTERM", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200)); };`);
        },
    }, async (w) => {
        register(w);
        const host = await coordinator(w);
        try {
            await host.send("/project open Test");
            await host.send("/project start-task One");
            await rests(w, "T01", "idle");
            const old = w.supervisorPid();
            updatePlugin(w);
            await until("the supervisor to end", () => log(w).includes("supervisor stopping"));
            await host.send("/project start-task Two");
            await next(w, old);
            await rests(w, "T02", "idle");
            assert.equal(w.store((s) => s.threads().length), 2);
            // The same moment for a stop: it either happens or says that it did not, and the project stays connected.
            const second = w.supervisorPid();
            updatePlugin(w, "\n// once more");
            await until("the supervisor to end again", () => (log(w).match(/supervisor stopping/g)?.length ?? 0) === 2);
            await host.send("/project stop");
            assert.match(host.notices.at(-1), /not stopped|Nothing was stopped|nothing was stopped/);
            await next(w, second);
            await host.send("/project start-task Three");
            await rests(w, "T03", "idle");
        }
        finally {
            await host.close();
        }
    }));
    test("missing plugin files are reported to a Pi that is open", () => withWorld({}, async (w) => {
        register(w);
        const host = await coordinator(w), file = path.join(w.plugin, "dist/extensions/worker-bridge.js");
        try {
            await host.send("/project open Test");
            renameSync(file, `${file}.away`);
            await until("the notice", () => host.notices.some((n) => /Some of the plugin's files are missing/.test(n)));
            renameSync(`${file}.away`, file);
            await host.send("/project start-task Short");
            await rests(w, "T01", "idle");
        }
        finally {
            await host.close();
        }
    }));
    test("closing while the supervisor restarts, or right after it crashed, still closes the panes", () => withWorld({
        timings: { idleExitMs: 1500 },
        setup: ({ agentDir }) => {
            mkdirSync(path.join(agentDir, "extensions"));
            writeFileSync(path.join(agentDir, "extensions", "slow.js"), `export default () => { if (process.env.PI_PROJECT_ROLE === "worker") process.prependListener("SIGTERM", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200)); };`);
        },
    }, async (w) => {
        register(w);
        // A supervisor that this Pi starts after the crash gets the same times.
        const host = await coordinator(w, { env: { PI_PROJECTS_TIMINGS: w.launch.env.PI_PROJECTS_TIMINGS } }), panes = [];
        const pane = async () => {
            let open = true;
            const terminal = new Proxy({ columns: 80, rows: 40, kittyProtocolActive: false, drainInput: async () => { } }, { get: (t, k) => (k in t ? t[k] : () => { }) });
            const app = new OverviewApp({ projectId: w.projectId, projectsRoot: w.projectsRoot, terminal, onExit: () => { open = false; } });
            panes.push(app);
            app.start();
            await until("the pane to connect", () => app.client);
            return () => open;
        };
        try {
            let opened = 0;
            for (const how of ["restart", "crash"]) {
                await host.send("/project open Test");
                if (how === "restart") {
                    await host.send("/project start-task One");
                    await rests(w, "T01", "idle");
                }
                opened++;
                await until("the Overview", () => (log(w).match(/rex: opened overview/g)?.length ?? 0) === opened);
                const open = await pane(), old = w.supervisorPid();
                w.client.close();
                if (how === "restart") {
                    updatePlugin(w);
                    await until("the supervisor to end", () => log(w).includes("supervisor stopping"));
                }
                else
                    process.kill(old, "SIGKILL");
                await host.send("/project close");
                assert.match(host.notices.at(-1), /Test is closed here\. /, how);
                assert.doesNotMatch(host.notices.at(-1), /could not be reached/, how);
                await until(`the pane to close after a ${how}`, () => !open(), 6000);
                await until("the supervisor to end by itself", () => !readLock(w.projectsRoot, w.projectId));
            }
        }
        finally {
            for (const app of panes)
                app.quit();
            await host.close();
        }
    }));
    /** The last version without update detection. CI has no history, so this runs only where the commit is present. */
    const LEGACY = "48b75a09e50c094a62cf3f0467fc029b33e4551a";
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const hasLegacy = (() => { try {
        execFileSync("git", ["cat-file", "-e", `${LEGACY}^{commit}`], { cwd: root, stdio: "ignore" });
        return true;
    }
    catch {
        return false;
    } })();
    test("a supervisor from before this feature is replaced between turns, and its project opens", { skip: !hasLegacy && "needs the repository's history" }, async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-legacy-"));
        let host, w;
        try {
            execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["archive", LEGACY, "dist"], { cwd: root, maxBuffer: 1 << 28 }) });
            w = await world(respond, { plugin: path.join(dir, "dist") });
            register(w);
            await w.start("Long");
            await working(w);
            const old = w.supervisorPid();
            w.client.close();
            rmSync(path.join(w.plugin, "dist"), { recursive: true });
            cpSync(path.join(root, "dist"), path.join(w.plugin, "dist"), { recursive: true });
            host = await coordinator(w);
            await host.send("/project open Test");
            await sleep(1000);
            assert.deepEqual([w.supervisorPid(), state(w, "T01")], [old, "running"], "it is not interrupted");
            for (const command of ["/project stop", "/project archive"]) {
                await host.send(command);
                assert.match(host.notices.at(-1), /nothing was stopped[\s\S]*\/project restart/);
            }
            assert.deepEqual([w.supervisorPid(), state(w, "T01"), host.dialogs.length], [old, "running", 0]);
            go(w);
            await next(w, old);
            await host.send("/project start-task Short");
            await rests(w, "T02", "idle");
            assert.equal(interrupted(w), 0);
            await until("both reports", async () => (await host.entries("pi-projects-report")).length === 2);
            const pid = w.supervisorPid();
            await sleep(1000);
            assert.equal(w.supervisorPid(), pid);
        }
        finally {
            if (w)
                go(w);
            await host?.close();
            await w?.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
describe("close and stop", { concurrency: 4 }, () => {
    const withHost = async (run) => {
        const w = await world(respond), hosts = [];
        register(w);
        try {
            await run(w, async () => { const h = await coordinator(w); hosts.push(h); return h; });
        }
        finally {
            go(w);
            for (const h of hosts)
                await h.close();
            await w.close();
        }
    };
    test("closing leaves the work running, and opening shows each result once", () => withHost(async (w, start) => {
        const host = await start();
        await host.send("/project open Test");
        await host.say("Remember the blue door");
        await w.client.request("set_project", { maxConcurrentWorkers: 1 });
        await host.send("/project start-task Short");
        await until("the first report", async () => (await host.entries("pi-projects-report")).length === 1);
        await host.send("/project start-task Serve");
        await rests(w, "T02", "idle");
        await host.send("/project start-task Long");
        await working(w);
        await host.send("/project start-task Another");
        await host.send("/project start-task Question");
        const pid = w.supervisorPid(), dialogs = host.dialogs.length;
        await host.send("/project close");
        assert.equal(host.dialogs.length, dialogs, "closing interrupts nothing, so it does not ask");
        assert.match(host.notices.at(-1), /Test is closed here\. 1 running thread, 2 queued threads, 1 background job go on/);
        w.client.close();
        // The turn about T02 may still be running.
        await until("the coordinator to rest", async () => !(await host.pi.send({ type: "get_state" })).isStreaming);
        await host.say("something else");
        go(w);
        await rests(w, "T04", "idle");
        await rests(w, "T05", "waiting_user");
        await sleep(500);
        assert.equal(w.supervisorPid(), pid);
        assert.deepEqual([interrupted(w), state(w, "T05")], [0, "waiting_user"], "the question waits");
        assert.equal((await host.entries("pi-projects-report")).filter((e) => ["T03", "T04", "T05"].includes(e.data.threadId)).length, 0);
        const cards = async (h) => (await h.entries("pi-projects-report")).map((e) => `${e.data.threadId} ${e.data.kind}`).sort();
        const all = ["T01 update", "T02 update", "T03 update", "T04 update", "T05 decision"];
        await host.send("/project open Test");
        await until("what happened meanwhile", async () => (await cards(host)).length >= all.length);
        for (let i = 0; i < 2; i++) {
            await host.send("/project close");
            await host.send("/project open Test");
        }
        await sleep(500);
        assert.deepEqual(await cards(host), all);
    }));
    test("stop names what it ends and asks; nothing starts again by itself", () => withHost(async (w, start) => {
        const host = await start();
        await host.send("/project open Test");
        await w.client.request("set_project", { maxConcurrentWorkers: 1 });
        await host.send("/project start-task Serve");
        await rests(w, "T01", "idle");
        await host.send("/project start-task Long");
        await working(w);
        await host.send("/project start-task Another");
        await host.send("/project close");
        await host.send("/project open Test");
        const pid = w.supervisorPid(), job = w.store((s) => s.get("SELECT pid FROM jobs").pid);
        await host.send("/project stop");
        assert.match(host.dialogs.at(-1).message, /Interrupts T02 · Long\nTakes T03 · Another out of the queue\nStops job J001 · Server \(T01\)/);
        await gone(pid);
        assert.ok(!alive(job));
        assert.deepEqual([state(w, "T02"), state(w, "T03")], ["interrupted", "stopped"]);
        await host.send("/project open Test");
        await sleep(600);
        assert.equal(state(w, "T03"), "stopped");
        assert.equal((await host.entries("pi-projects-report")).filter((e) => e.data.kind === "interrupted").length, 1);
        await host.send("/project retry-task T03");
        await rests(w, "T03", "idle");
        assert.ok(w.asks.some((a) => a.thread === "T03" && a.last.includes("Another")), "the thread still has its task");
    }));
    test("stop covers only what the user saw, and nothing can start while it ends", () => withHost(async (w, start) => {
        const host = await start();
        let asked = 0;
        // Work appears while the question is open, so it is asked again.
        const slow = await coordinator(w, { ignore: (r) => /^Stop /.test(r.title) && ++asked === 1 });
        try {
            await host.close();
            await slow.send("/project open Test");
            const stopping = slow.send("/project stop");
            const first = await until("the question", () => slow.dialogs.at(-1));
            assert.match(first.message, /Nothing is running/);
            await w.start("Stubborn job");
            await w.state("T01", "idle");
            await w.start("Late job");
            await until("T02 to be asked", () => w.asks.some((a) => a.thread === "T02"));
            const old = w.supervisorPid();
            slow.pi.write({ type: "extension_ui_response", id: first.id, confirmed: true });
            await until("J001 to be ending", () => existsSync(path.join(w.workspace, "ending")));
            late = true;
            await stopping;
            assert.match(slow.dialogs.at(-1).message, /Interrupts T02 · Late job[\s\S]*Stops job J001/);
            assert.equal(asked, 2);
            await gone(old);
            // T02 asked for its job while J001 was still ending.
            assert.deepEqual(w.store((s) => s.all("SELECT id, status FROM jobs").map((j) => `${j.id} ${j.status}`)), ["J001 stopped"]);
            assert.match(w.asks.filter((a) => a.thread === "T02").at(-1).all, /The user is stopping the project/);
        }
        finally {
            late = true;
            await slow.close();
        }
    }));
    test("a closed project's supervisor ends by itself when nothing is left to do", async () => {
        const w = await world(respond, { timings: { idleExitMs: 400 } });
        try {
            const id = await w.start("Long");
            await working(w);
            const pid = w.supervisorPid();
            w.client.close();
            await sleep(1200);
            assert.ok(alive(pid), "a running turn keeps it");
            go(w);
            await rests(w, id, "idle");
            await gone(pid);
            assert.ok(!existsSync(projectPaths(w.projectsRoot, w.projectId).lock));
        }
        finally {
            go(w);
            await w.close();
        }
    });
});
