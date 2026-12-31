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
const writeState = (s) => { const tmp = file + "." + process.pid + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(s)); fs.renameSync(tmp, file); };
`;
const REX = `#!${process.execPath}
${LOCK}
const a = process.argv.slice(2), out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v));
if (a[0] === "events") {
  const parent = process.ppid;
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
  setInterval(() => { if (process.ppid !== parent || process.ppid === 1) process.exit(0); }, 250);
}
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
    if (write) writeState(s);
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
const SLOW_REX = `#!${process.execPath}
${LOCK}
const a = process.argv.slice(2), out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v));
if (a[0] === "events") {
  const parent = process.ppid;
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
  setInterval(() => { if (process.ppid !== parent || process.ppid === 1) process.exit(0); }, 250);
}
else if (a[0] === "split") {
  let id;
  acquire();
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    id = s.nextId || "new" + ++s.n;
    delete s.nextId;
    s.panes[id] = { window: "w0", front: null };
    s.opened.push(id);
    writeState(s);
  } finally { release(); }
  setTimeout(() => out({ block_ids: [id], window_id: "w0" }), 150);
} else {
  acquire();
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    if (a[0] === "block" && a[1] === "close") { delete s.panes[a[4]]; writeState(s); }
  } finally { release(); }
}
`;
test("closeAll closes exited panes and this project's viewers, but leaves shells and other apps alone", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-rex-"));
    const bin = path.join(dir, "rex.cjs"), state = path.join(dir, "state.json");
    const read = () => JSON.parse(readFileSync(state, "utf8"));
    const shell = { pid: process.pid, name: "-zsh" };
    const login = "Last login: Thu Dec 24 23:02:55 on ttys003\n";
    const projectArgs = ["--project", "P-test0001", "--projects-root", "/tmp/projects"];
    const ownViewer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "/x/pi-project-view.js", ...projectArgs, "--thread", "T06"], { stdio: "ignore" });
    const otherViewer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "/x/pi-project-view.js", "--project", "P-other002", "--projects-root", "/tmp/projects"], { stdio: "ignore" });
    writeFileSync(bin, REX);
    chmodSync(bin, 0o755);
    writeFileSync(state, JSON.stringify({ n: 0, opened: [], panes: {
            chat: { window: "w0", front: null },
            overview: { window: "w0", front: null },
            freshShell: { window: "w1", front: shell, screen: `${login}% cd my-project\n% ` },
            used: { window: "w2", front: shell, screen: `${login}me@mac ~ % ls\na\nb\nme@mac ~ % ` },
            editor: { window: "w3", front: { pid: process.pid, name: "vim" }, screen: "" },
            tab1: { window: "w2", front: null },
            own: { window: "w4", front: { pid: ownViewer.pid, name: "node" }, screen: "" },
            other: { window: "w5", front: { pid: otherViewer.pid, name: "node" }, screen: "" },
        } }));
    let saved = Object.fromEntries(Object.entries({ overview: "overview", T01: "freshShell", T02: "used", T03: "editor", T04: "tab1", T06: "own", T07: "other" }).map(([scope, blockId]) => [scope, { blockId }]));
    const rex = new RexReconciler({ node: "node", script: "/x/pi-project-view.js", args: projectArgs, hostModules: "/m" }, () => { }, { load: () => saved, save: (views) => { saved = JSON.parse(JSON.stringify(views)); } });
    try {
        rex.setCoordinator(bin, "chat");
        // A viewer was connected when quit began, but the pane now holds a shell or another app.
        rex.attached("T01", "freshShell");
        rex.attached("T02", "used");
        rex.attached("T03", "editor");
        rex.attached("T05", "chat");
        rex.attached("T07", "other");
        await rex.closeAll();
        assert.deepEqual(saved, {});
        assert.deepEqual(Object.keys(read().panes).sort(), ["chat", "editor", "freshShell", "other", "used"]);
        await rex.open("overview", "Overview", false);
        assert.deepEqual(read().opened, ["new1"]);
        assert.deepEqual(saved, { overview: { blockId: "new1", windowId: "w1" } });
        assert.deepEqual(Object.keys(read().panes).sort(), ["chat", "editor", "freshShell", "new1", "other", "used"]);
    }
    finally {
        rex.dispose();
        ownViewer.kill();
        otherViewer.kill();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("closing while an open is in flight lets an immediate reopen open a fresh pane", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-rex-"));
    const bin = path.join(dir, "rex.cjs"), state = path.join(dir, "state.json");
    const read = () => JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(bin, SLOW_REX);
    chmodSync(bin, 0o755);
    writeFileSync(state, JSON.stringify({ n: 0, opened: [], panes: { chat: { window: "w0", front: null } } }));
    let saved = {};
    const rex = new RexReconciler({ node: "node", script: "/x/pi-project-view.js", args: [], hostModules: "/m" }, () => { }, { load: () => saved, save: (views) => { saved = JSON.parse(JSON.stringify(views)); } });
    try {
        rex.setCoordinator(bin, "chat");
        const first = rex.open("overview", "Overview", false);
        await until("the delayed open to create its pane", () => read().panes.new1);
        const closing = rex.closeAll();
        const second = rex.open("overview", "Overview", false);
        await Promise.all([first, closing, second]);
        assert.deepEqual(read().opened, ["new1", "new2"]);
        assert.deepEqual(saved, { overview: { blockId: "new2", windowId: "w0" } });
        assert.deepEqual(Object.keys(read().panes).sort(), ["chat", "new2"]);
    }
    finally {
        rex.dispose();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a late hello from a closing pane is ignored and cannot displace the new pane", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-rex-"));
    const bin = path.join(dir, "rex.cjs"), state = path.join(dir, "state.json");
    const read = () => JSON.parse(readFileSync(state, "utf8"));
    const projectArgs = ["--project", "P-test0001", "--projects-root", "/tmp/projects"];
    writeFileSync(bin, SLOW_REX);
    chmodSync(bin, 0o755);
    writeFileSync(state, JSON.stringify({ n: 0, nextId: "old", opened: [], panes: { chat: { window: "w0", front: null } } }));
    let saved = {};
    const rex = new RexReconciler({ node: "node", script: "/x/pi-project-view.js", args: projectArgs, hostModules: "/m" }, () => { }, { load: () => saved, save: (views) => { saved = JSON.parse(JSON.stringify(views)); } });
    try {
        rex.setCoordinator(bin, "chat");
        const first = rex.open("overview", "Overview", false);
        await until("the first pane to be created", () => read().panes.old);
        const closing = rex.closeAll();
        // The old pane's viewer says hello after quit began, while the first open is still returning.
        rex.attached("overview", "old");
        const reopened = rex.open("overview", "Overview", false);
        await Promise.all([first, closing, reopened]);
        assert.deepEqual(read().opened, ["old", "new1"]);
        assert.deepEqual(saved, { overview: { blockId: "new1", windowId: "w0" } });
        assert.deepEqual(Object.keys(read().panes).sort(), ["chat", "new1"]);
        rex.attached("overview", "old");
        assert.deepEqual(saved, { overview: { blockId: "new1", windowId: "w0" } }, "a late hello does not replace the new pane");
    }
    finally {
        rex.dispose();
        rmSync(dir, { recursive: true, force: true });
    }
});
