import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { alive, coordinator, fakeRex, register, until, world } from "./helpers.js";
import { pidStartedAt, sameProcess } from "../supervisor/util.js";
const rexEvents = (dir) => {
    let out = "";
    try {
        out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
    }
    catch {
        return [];
    }
    return out.split("\n").flatMap((line) => {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        return match && match[2].includes(path.join(dir, "rex.cjs")) && /\bevents\b/.test(match[2]) ? [Number(match[1])] : [];
    });
};
test("world cleanup does not scan a disappearing Rex lock for supervisors", async (t) => {
    const w = await world(() => ({ text: "ok" }));
    const lock = path.join(w.dir, "rex-state.json.lock");
    const read = fs.readdirSync;
    // Simulate Rex releasing its lock between listing the world and descending into it.
    t.mock.method(fs, "readdirSync", (dir, options) => {
        if (dir === lock || (dir === w.dir && options?.recursive))
            throw Object.assign(new Error(`ENOENT: scandir '${lock}'`), { code: "ENOENT" });
        return read(dir, options);
    });
    syncBuiltinESMExports();
    try {
        await w.close();
    }
    finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        fs.rmSync(w.dir, { recursive: true, force: true });
    }
});
test("the test Rex stand-in exits its events child when its stdin closes", async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "pi-projects-rex-eof-"));
    const { bin } = fakeRex(dir);
    const child = spawn(process.execPath, [bin, "events", "-s", "chat", "--json"], { stdio: ["pipe", "pipe", "ignore"] });
    try {
        await until("the events child to start", () => child.pid);
        child.stdin.end();
        await until("the events child to exit on stdin EOF", () => child.exitCode !== null, 3000);
        assert.equal(child.exitCode, 0);
    }
    finally {
        if (child.exitCode === null)
            child.kill("SIGKILL");
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
test("a killed supervisor's rex events child is reaped on recovery and none are left after close", async () => {
    const w = await world(() => ({ text: "ok" }), { supervisorEnv: { FAKE_REX_STUBBORN_EVENTS: "1" } });
    register(w);
    let host, eventsPid = 0;
    let eventsStartedAt = null;
    try {
        // Stubborn events child ignores stdin EOF and its dead parent, so only recovery can reap it.
        host = await coordinator(w);
        await host.send("/project open Test");
        const tracked = await until("the rex events child to be recorded", () => {
            const raw = w.store((s) => s.state("rex_events_process"));
            return raw ? JSON.parse(raw) : undefined;
        });
        eventsPid = tracked.pid;
        eventsStartedAt = tracked.pid_started_at ?? pidStartedAt(eventsPid);
        assert.ok(alive(eventsPid), "the events child is running");
        const supervisor = w.supervisorPid();
        process.kill(supervisor, "SIGKILL");
        await until("the killed supervisor to exit", () => !alive(supervisor));
        assert.ok(alive(eventsPid), "the stubborn events child outlives the killed supervisor");
        await w.reconnect();
        await until("recovery to reap the previous rex events child", () => !alive(eventsPid), 5000);
        assert.deepEqual(rexEvents(w.dir).filter((pid) => pid === eventsPid), []);
        await host.close();
        host = undefined;
        await w.close();
        await until("all rex events children of the world to exit", () => rexEvents(w.dir).length === 0, 3000);
    }
    finally {
        if (host)
            await host.close().catch(() => { });
        if (eventsPid && sameProcess(eventsPid, eventsStartedAt))
            try {
                process.kill(eventsPid, "SIGKILL");
            }
            catch { }
        await w.close().catch(() => { });
    }
});
test("world.close escalates slow secondary supervisors to SIGKILL on their process group", async () => {
    const w = await world(() => ({ text: "ok" }), { closeWaitMs: 250 });
    let slow = 0, child = 0, startedAt = null;
    const info = path.join(w.dir, "slow-supervisor.json");
    try {
        const projectDir = path.join(w.projectsRoot, "P-slow0001");
        fs.mkdirSync(path.join(projectDir, "run"), { recursive: true });
        const script = `
      const { spawn } = require("node:child_process"), fs = require("node:fs");
      const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(info)}, JSON.stringify({ child: child.pid }));
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    `;
        const proc = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
        proc.unref();
        slow = proc.pid;
        startedAt = pidStartedAt(slow);
        await until("the slow supervisor and its child to start", () => fs.existsSync(info));
        child = JSON.parse(fs.readFileSync(info, "utf8")).child;
        fs.writeFileSync(path.join(projectDir, "run", "supervisor.lock"), JSON.stringify({ pid: slow, pidStartedAt: startedAt, version: "test", protocol: 1, socketPath: "" }));
        await w.close();
        await until("the slow supervisor to be killed", () => !sameProcess(slow, startedAt), 2000);
        await until("the slow supervisor's child to be killed with its group", () => !alive(child), 2000);
    }
    finally {
        if (slow && sameProcess(slow, startedAt)) {
            try {
                process.kill(-slow, "SIGKILL");
            }
            catch {
                try {
                    process.kill(slow, "SIGKILL");
                }
                catch { }
            }
        }
        if (child && alive(child))
            try {
                process.kill(child, "SIGKILL");
            }
            catch { }
        fs.rmSync(w.dir, { recursive: true, force: true });
    }
});
test("a signal to the test process cleans up tracked detached processes", async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "pi-projects-signal-"));
    const info = path.join(dir, "target.json");
    const helpers = fileURLToPath(new URL("./helpers.js", import.meta.url));
    const script = `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const target = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    const mod = await import(pathToFileURL(${JSON.stringify(helpers)}).href);
    mod.trackProcess(target.pid);
    writeFileSync(${JSON.stringify(info)}, JSON.stringify({ target: target.pid }));
    process.kill(process.pid, "SIGTERM");
    setInterval(() => {}, 1000);
  `;
    let child = 0;
    try {
        const proc = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
        await until("the tracked target to start", () => fs.existsSync(info), 5000);
        child = JSON.parse(fs.readFileSync(info, "utf8")).target;
        await until("the helper process to be signalled and exit", () => proc.exitCode !== null || proc.signalCode !== null, 5000);
        await until("the tracked target to be cleaned up", () => !alive(child), 5000);
    }
    finally {
        if (child && alive(child))
            try {
                process.kill(-child, "SIGKILL");
            }
            catch {
                try {
                    process.kill(child, "SIGKILL");
                }
                catch { }
            }
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
