import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RexReconciler } from "../rex/reconciler.js";
import { sleep, until } from "./helpers.js";
/** A stand-in for the rex command. Its panes live in a file; a lock keeps parallel calls from overwriting each other. */
const LOCK = `
const fs = require("node:fs");
const file = __dirname + "/state.json", lock = file + ".lock";
const spin = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const acquire = () => { for (;;) { try { fs.mkdirSync(lock); return; } catch (e) { if (e.code !== "EEXIST") throw e; spin(2); } } };
const release = () => { try { fs.rmdirSync(lock); } catch {} };
`;
const REX = `#!${process.execPath}
${LOCK}
const a = process.argv.slice(2), out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v));
if (a[0] === "events") setInterval(() => {}, 1000);
else {
  let code = 0;
  acquire();
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    const pane = s.panes[a.includes("-b") ? a[a.indexOf("-b") + 1] : a[4]];
    let write = false;
    if (a[1] === "focus") {}
    else if (a[0] === "split" || a[0] === "window") { const id = "new" + ++s.n; s.panes[id] = { window: "w1", front: null }; s.opened.push(id); write = true; out({ block_ids: [id], window_id: "w1" }); }
    else if (a[0] === "-C") { if (s.refuse) { console.error("Remote Control is off"); code = 1; } else (s.shown ??= []).push(a.join(" ")); write = true; }
    else if (!pane) code = 1;
    else if (a[0] === "capture") out(pane.screen);
    else if (a[1] === "inspect") out({ session_id: "s1", block: { window_id: pane.window, owner: pane.owner } });
    else if (a[1] === "call") out({ foreground: pane.front });
    else if (a[1] === "close") { delete s.panes[a[4]]; write = true; }
    else code = 1;
    if (write) fs.writeFileSync(file, JSON.stringify(s));
  } finally { release(); }
  process.exit(code);
}
`;
test("panes that Rex restored as empty shells are closed; used ones and live viewers stay", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-rex-"));
    const bin = path.join(dir, "rex.cjs"), state = path.join(dir, "state.json");
    const viewer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "pi-project-view.js"], { stdio: "ignore" });
    const shell = { pid: process.pid, name: "-zsh" };
    const read = () => JSON.parse(readFileSync(state, "utf8"));
    const login = "Last login: Thu Dec 24 23:02:55 on ttys003\n";
    writeFileSync(bin, REX);
    chmodSync(bin, 0o755);
    writeFileSync(state, JSON.stringify({ n: 0, opened: [], panes: {
            chat: { window: "w1", front: { pid: process.pid, name: "node" }, screen: "" },
            overview: { window: "w1", front: shell, screen: `${login}me@mac ~ % ` },
            empty: { window: "w2", front: shell, screen: `${login}\n~/code main\n❯ ` },
            used: { window: "w3", front: shell, screen: `${login}me@mac ~ % ls\na\nb\nme@mac ~ % ` },
            editor: { window: "w4", front: { pid: process.pid, name: "vim" }, screen: "" },
            alive: { window: "w5", front: { pid: viewer.pid, name: "node" }, screen: "" },
        } }));
    let saved = Object.fromEntries(Object.entries({ overview: "overview", T01: "empty", T02: "used", T03: "editor", T04: "alive", T05: "closed-long-ago" }).map(([scope, blockId]) => [scope, { blockId }]));
    const make = () => new RexReconciler({ node: "node", script: "/x/pi-project-view.js", args: [], hostModules: "/m" }, () => { }, { load: () => saved, save: (views) => { saved = JSON.parse(JSON.stringify(views)); } });
    const rex = make();
    try {
        rex.setCoordinator(bin, "chat");
        await rex.open("overview", "Overview", false);
        await until("the sweep", () => Object.keys(saved).length === 2);
        assert.deepEqual(Object.keys(read().panes).sort(), ["alive", "chat", "editor", "new1", "used"]);
        assert.deepEqual(saved, { overview: { blockId: "new1", windowId: "w1" }, T04: { blockId: "alive" } });
        // Pi was started in the old Overview pane itself. That pane must survive.
        rex.dispose();
        const next = make();
        next.setCoordinator(bin, "new1");
        await next.open("overview", "Overview", false);
        await sleep(100);
        assert.ok(read().panes.new1);
        assert.deepEqual(read().opened, ["new1", "new2"]);
        next.dispose();
    }
    finally {
        rex.dispose();
        viewer.kill();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("opening a thread switches the app that owns the pane where the key was pressed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-rex-"));
    const bin = path.join(dir, "rex.cjs"), state = path.join(dir, "state.json");
    const read = () => JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(bin, REX);
    chmodSync(bin, 0o755);
    writeFileSync(state, JSON.stringify({ n: 0, opened: [], panes: { chat: { window: "w0", owner: "client:other", front: null }, overview: { window: "w0", owner: "client:mac", front: null } } }));
    const rex = new RexReconciler({ node: "node", script: "/x/pi-project-view.js", args: [], hostModules: "/m" }, () => { });
    try {
        rex.setCoordinator(bin, "chat");
        assert.equal(await rex.visit("T01", "T01", "overview"), undefined);
        const select = "-C client:mac do session.select session_id=s1 window_id=w1";
        assert.deepEqual(read().shown, [select]);
        rex.attached("T01", "new1");
        await rex.visit("T01", "T01", "overview");
        assert.deepEqual([read().opened, read().shown], [["new1"], [select, select]], "an open tab is shown, not opened again");
        writeFileSync(state, JSON.stringify({ ...read(), refuse: true }));
        assert.match((await rex.visit("T01", "T01", "overview")), /Remote Control is off/);
    }
    finally {
        rex.dispose();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("closeAll closes every remembered pane and reopening opens fresh ones", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-rex-"));
    const bin = path.join(dir, "rex.cjs"), state = path.join(dir, "state.json");
    const read = () => JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(bin, REX);
    chmodSync(bin, 0o755);
    writeFileSync(state, JSON.stringify({ n: 0, opened: [], panes: { chat: { window: "w0", front: null }, overview: { window: "w1", front: null } } }));
    let saved = { overview: { blockId: "overview", windowId: "w1" }, T01: { blockId: "tab1", windowId: "w2" } };
    writeFileSync(state, JSON.stringify({ n: 0, opened: [], panes: { chat: { window: "w0", front: null }, overview: { window: "w1", front: null }, tab1: { window: "w2", front: null } } }));
    const rex = new RexReconciler({ node: "node", script: "/x/pi-project-view.js", args: [], hostModules: "/m" }, () => { }, { load: () => saved, save: (views) => { saved = JSON.parse(JSON.stringify(views)); } });
    try {
        rex.setCoordinator(bin, "chat");
        await rex.closeAll();
        assert.deepEqual(saved, {});
        assert.deepEqual(Object.keys(read().panes), ["chat"]);
        await rex.open("overview", "Overview", false);
        assert.deepEqual(read().opened, ["new1"]);
        assert.deepEqual(Object.keys(saved), ["overview"]);
        assert.deepEqual(Object.keys(read().panes).sort(), ["chat", "new1"]);
    }
    finally {
        rex.dispose();
        rmSync(dir, { recursive: true, force: true });
    }
});
