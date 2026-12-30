import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { checkRuntime, hostModulesDir } from "../config/preflight.js";
import { RexAdapter, rexCandidates, safeLabel } from "../rex/adapter.js";
import { connectSupervisor } from "../protocol/launch.js";
import { VERSION } from "../protocol/wire.js";
import { until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };
describe("supervisor", { concurrency: 5 }, () => {
    test("restart repairs a stale waiting thread without dismissing real questions", async () => {
        const w = await world((ask) => ask.lastRole === "tool" ? done : call("request_decision", { question: "Which file?" }));
        try {
            const stale = await w.start("Old"), waiting = await w.start("Current");
            await w.state(stale, "waiting_user");
            await w.state(waiting, "waiting_user");
            await until("both settled", () => !w.store((s) => s.get("SELECT 1 FROM runs WHERE status IN ('starting','running')")));
            await w.client.request("shutdown", { stopJobs: true });
            await until("shutdown", () => !w.supervisorPid());
            w.store((s) => s.run("UPDATE decisions SET status='answered' WHERE thread_id=?", stale));
            await w.reconnect();
            await w.state(stale, "idle");
            await w.state(waiting, "waiting_user");
            assert.deepEqual((await w.snapshot()).decisions.map((d) => d.threadId), [waiting]);
        }
        finally {
            await w.close();
        }
    });
    test("platform checks", async () => {
        const { checkPlatform } = await import(new URL("../../../scripts/check-platform.mjs", import.meta.url).href);
        assert.match(await checkPlatform({ platform: "win32", version: "22.19.0" }), /macOS and Linux only/);
        assert.match(await checkPlatform({ platform: "darwin", version: "22.18.0" }), /22\.19/);
        for (const platform of ["darwin", "linux"])
            assert.equal(await checkPlatform({ platform, version: "22.19.0" }), undefined);
        assert.equal(checkRuntime().ok, true);
        assert.ok(rexCandidates("darwin").every((f) => f.includes("Helpers/Rex Server.rex")), "never the GUI binary");
        assert.equal(safeLabel("--focus\u001b[31m\nx\u202e"), "focus [31m x");
    });
    test("Rex verification reports actionable problems", async () => {
        assert.match((await RexAdapter.verify("chat", "")).problem, /Rex was not found[\s\S]*install and start Rex[\s\S]*Rex pane/);
        assert.match((await RexAdapter.verify("", "rex")).problem, /not inside Rex[\s\S]*Rex pane/);
        const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-rexcheck-"));
        try {
            const script = (name, body) => {
                const file = path.join(dir, name);
                writeFileSync(file, `#!${process.execPath}\n${body}\n`);
                chmodSync(file, 0o755);
                return file;
            };
            const good = script("good.cjs", `const a = process.argv.slice(2); console.log(a[0] === "version" ? '{"api_revision":31}' : '{"ok":true}');`);
            const old = script("old.cjs", `const a = process.argv.slice(2); console.log(a[0] === "version" ? '{"api_revision":30}' : '{"ok":true}');`);
            const broken = script("broken.cjs", `console.error("Rex is not running"); process.exit(1);`);
            assert.deepEqual(await RexAdapter.verify("chat", good), { available: true, bin: good });
            assert.match((await RexAdapter.verify("chat", old)).problem, /too old[\s\S]*update and start Rex[\s\S]*Rex pane/);
            assert.match((await RexAdapter.verify("chat", broken)).problem, /did not respond[\s\S]*start Rex[\s\S]*Rex pane/);
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    test("Pi's packages are found in both install layouts", () => {
        const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-layout-"));
        try {
            for (const layout of ["flat/node_modules/@earendil-works/pi-tui", "flat/node_modules/@earendil-works/pi-coding-agent", "global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui"])
                mkdirSync(path.join(dir, layout), { recursive: true });
            const agent = (root) => path.join(dir, root, "node_modules/@earendil-works/pi-coding-agent");
            assert.equal(hostModulesDir(agent("flat")), path.join(dir, "flat/node_modules"));
            assert.equal(hostModulesDir(agent("global")), path.join(agent("global"), "node_modules"));
        }
        finally {
            rmSync(dir, { recursive: true });
        }
    });
    test("a repeated request is replayed, and a reused ID with other content is refused", async () => {
        const w = await world(() => done);
        try {
            const body = { author: "user", text: "once" };
            const first = w.client;
            const second = await connectSupervisor(w.launch);
            await second.hello({ role: "viewer", projectId: w.projectId });
            const [a, b] = await Promise.all([first, second].map((c) => c.request("record_chat_message", body, 5000, "same")));
            second.close();
            assert.deepEqual(a, b);
            assert.equal(w.store((s) => s.get("SELECT COUNT(*) AS n FROM chat_messages").n), 1);
            await assert.rejects(w.client.request("record_chat_message", { author: "user", text: "twice" }, 5000, "same"), code("IDEMPOTENCY_CONFLICT"));
        }
        finally {
            await w.close();
        }
    });
    test("artifact versions, pins, secrets and paths outside the project", async () => {
        const w = await world((ask) => (ask.turn < 2 ? call("publish_artifact", { path: "report.md", title: "Report" }) : ask.turn === 2 ? call("no_reply_needed", { reason: "x" }) : done));
        try {
            writeFileSync(path.join(w.workspace, "report.md"), "# First version");
            const id = await w.start("Publish");
            await w.state(id, "idle");
            const [artifact] = (await w.snapshot()).artifacts;
            assert.deepEqual([artifact.id, artifact.version, artifact.producerThreadId, artifact.snippet], ["A001", 2, id, "First version"].map((v, i) => i === 0 ? artifact.id : v));
            assert.equal(w.store((s) => s.get("SELECT COUNT(*) AS n FROM artifacts").n), 2);
            await w.client.request("pin_artifact", { artifactId: artifact.id });
            assert.equal((await w.snapshot()).artifacts[0].pinned, true);
            writeFileSync(path.join(w.workspace, ".env"), "SECRET=1");
            writeFileSync(path.join(w.dir, "outside.txt"), "x");
            symlinkSync(path.join(w.dir, "outside.txt"), path.join(w.workspace, "link.txt"));
            symlinkSync(path.join(w.workspace, ".env"), path.join(w.workspace, "innocent.txt"));
            for (const p of [".env", "../outside.txt", "link.txt", "innocent.txt"])
                await assert.rejects(w.client.request("attach_context", { path: p }), code("PATH_DENIED"));
            await assert.rejects(w.client.request("attach_context", { path: ".env", userInitiated: true }), code("PATH_DENIED"));
            await w.client.request("attach_context", { path: "../outside.txt", userInitiated: true });
            mkdirSync(path.join(w.dir, "extra"));
            await w.client.request("attach_context", { path: path.join(w.dir, "extra"), userInitiated: true });
            assert.deepEqual((await w.snapshot()).project.allowedRoots, [path.join(w.dir, "extra")]);
            assert.equal(await w.start("Elsewhere", { cwd: path.join(w.dir, "extra") }), "T02");
            await assert.rejects(w.start("Outside", { cwd: w.dir }), code("PATH_DENIED"));
        }
        finally {
            await w.close();
        }
    });
    test("peer messages arrive and stop at the loop limit; dependencies wait and cannot form a cycle", async () => {
        const w = await world((ask) => {
            if (ask.thread === "T01")
                return ask.turn < 7 ? call("send_peer_message", { toThreadId: "T02", summary: `note ${ask.turn}`, message: `hello ${ask.turn}`, wakeIfIdle: ask.turn === 0 }) : ask.turn === 7 ? call("post_update", { text: ask.last }) : done;
            if (ask.last.includes("<peer-message"))
                return call("no_reply_needed", { reason: "seen" });
            return ask.lastRole === "tool" ? done : call("post_update", { text: "ready" });
        });
        try {
            await w.client.request("set_project", { maxConcurrentWorkers: 3 });
            const id = await w.ask("three things");
            const start = (title, dependsOn = []) => w.client.request("start_task", { title, brief: "b", citedMessageIds: [id], dependsOn });
            await start("First");
            await start("Second");
            await start("Third", ["T02"]);
            await until("the limit", async () => (await w.thread("T01")).timeline.some((i) => i.kind === "update" && /PEER_LOOP_LIMIT/.test(String(i.text))));
            assert.equal(w.store((s) => s.get("SELECT COUNT(*) AS n FROM peer_messages").n), 6);
            await until("delivery", () => w.asks.some((a) => a.thread === "T02" && a.all.includes("hello 0")));
            assert.equal((await w.thread("T03")).thread.state, "queued");
            await w.state("T02", "idle");
            await w.state("T01", "idle");
            await w.client.request("resolve_task", { threadId: "T02", resolved: true });
            await w.state("T03", "idle");
        }
        finally {
            await w.close();
        }
    });
    test("package contents", () => {
        const root = new URL("../../../", import.meta.url);
        const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
        const lock = JSON.parse(readFileSync(new URL("package-lock.json", root), "utf8"));
        for (const manifest of [pkg, lock, lock.packages[""]])
            assert.equal(manifest.version, VERSION);
        assert.deepEqual(pkg.dependencies, {});
        const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-pack-"));
        try {
            const [pack] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir], { cwd: root, encoding: "utf8" }));
            const files = pack.files.map((f) => f.path);
            for (const file of [...pkg.pi.extensions, ...Object.values(pkg.bin), "./skills/rex/SKILL.md"])
                assert.ok(files.includes(file.replace(/^\.\//, "")), file);
            const runtime = readdirSync(new URL("dist/", root), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".js") && !f.startsWith("src/test/"));
            assert.deepEqual(files.sort(), ["package.json", "README.md", "CHANGELOG.md", "LICENSE", "scripts/check-platform.mjs", "skills/rex/SKILL.md", ...runtime.map((f) => `dist/${f}`)].sort());
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
